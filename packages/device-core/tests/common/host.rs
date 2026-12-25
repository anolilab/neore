//! The real `neore-host --stdio` over its stdin and stdout, for the tests that talk to it: a clean environment, frames read
//! on a thread so a hung host fails the test, not the run.
#![allow(dead_code)]

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use device_core::frame::{read_frame, stream_chunk_of, write_frame, CHUNK_TAG};
use serde_json::{json, Value};

pub const PATIENCE: Duration = Duration::from_secs(60);

/// The binary under test: the one cargo built, or the one `NEORE_HOST_BIN` names (CI points it at the static
/// musl build, so the same tests run against what ships).
pub fn host_binary() -> PathBuf {
    std::env::var_os("NEORE_HOST_BIN")
        .map_or_else(|| env!("CARGO_BIN_EXE_neore-host").into(), PathBuf::from)
}

/// What the plan's launch (`env -i HOME=... PATH=/usr/bin:/bin LANG=C.UTF-8`) leaves a host: nothing is
/// inherited from the process that starts it, so no agent socket, no app variable and no token reaches it.
/// Windows has no `/usr/bin`; a process there needs `SystemRoot` and the home as `USERPROFILE`.
pub fn clean_environment() -> Vec<(&'static str, OsString)> {
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot").expect("SystemRoot");
        let home = std::env::var_os("USERPROFILE").expect("USERPROFILE");
        let mut path = PathBuf::from(&root);

        path.push("System32");

        vec![
            ("LANG", "C.UTF-8".into()),
            ("PATH", path.into_os_string()),
            ("SystemRoot", root),
            ("USERPROFILE", home),
        ]
    }

    #[cfg(not(windows))]
    {
        vec![
            ("HOME", std::env::var_os("HOME").expect("HOME")),
            ("LANG", "C.UTF-8".into()),
            ("PATH", "/usr/bin:/bin".into()),
        ]
    }
}

/// The host binary with the clean environment and nothing inherited.
pub fn host_command() -> Command {
    let mut command = Command::new(host_binary());

    command.env_clear().envs(clean_environment());
    command
}

/// A running `neore-host --stdio`. Frames are read on a thread so a hung host fails the test, not the run.
pub struct Host {
    pub child: Child,
    pub frames: Receiver<Value>,
    /// While set, the reader stops taking frames off stdout, so the pipe fills and the host stalls on its writes.
    pub held: Arc<AtomicBool>,
    pub stdin: Option<ChildStdin>,
}

impl Host {
    pub fn start() -> Host {
        Self::start_with(&[])
    }

    /// A host that also has `extra` in its environment, as a forwarded agent socket would be.
    pub fn start_with(extra: &[(&str, &str)]) -> Host {
        let mut command = host_command();

        command.envs(extra.iter().copied()).arg("--stdio");
        Self::start_from(command)
    }

    /// A host started by `command`, a shell that sets a limit first for example.
    pub fn start_from(mut command: Command) -> Host {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let stdin = child.stdin.take();
        let (sender, frames) = channel();
        let held = Arc::new(AtomicBool::new(false));
        let reader_held = Arc::clone(&held);

        thread::spawn(move || loop {
            while reader_held.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(10));
            }

            let Ok(Some(bytes)) = read_frame(&mut stdout) else {
                break;
            };
            // A chunk is raw bytes; the tests see it as `{ kind: "chunk", id, stream, bytes: [..] }`.
            let frame = stream_chunk_of(&bytes).map_or_else(
                || serde_json::from_slice(&bytes).unwrap(),
                |(tag, id, data)| {
                    json!({
                        "kind": "chunk", "id": id, "bytes": data,
                        "stream": if tag == CHUNK_TAG { "stdout" } else { "stderr" },
                    })
                },
            );

            if sender.send(frame).is_err() {
                break;
            }
        });

        Host {
            child,
            frames,
            held,
            stdin,
        }
    }

    /// Stops (or resumes) reading the host's stdout.
    pub fn hold(&self, held: bool) {
        self.held.store(held, Ordering::SeqCst);
    }

    pub fn next(&self) -> Value {
        self.frames
            .recv_timeout(PATIENCE)
            .expect("the host sent no frame in time")
    }

    pub fn send(&mut self, frame: Value) {
        write_frame(
            self.stdin.as_mut().unwrap(),
            &serde_json::to_vec(&frame).unwrap(),
        )
        .unwrap();
    }

    pub fn request(&mut self, id: u64, op: &str, params: Value) {
        self.send(json!({ "kind": "request", "id": id, "op": op, "params": params }));
    }

    pub fn run(&mut self, id: u64, params: Value) {
        self.request(id, "run", params);
    }

    pub fn close_stdin(&mut self) {
        self.stdin = None;
    }

    pub fn exit_code(&mut self) -> Option<i32> {
        let deadline = std::time::Instant::now() + PATIENCE;

        while std::time::Instant::now() < deadline {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status.code();
            }

            thread::sleep(Duration::from_millis(20));
        }

        panic!("the host did not exit");
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
