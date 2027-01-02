//! The `neore-host agent` binary as a child process: its two pipes, with what a test says to it and reads from it, and
//! what it wrote to standard output and standard error.
#![allow(dead_code)]

use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use device_core::test_dir::TestDir;
use serde_json::{json, Value};

/// A home folder for the agent (`HOME`; on Windows `USERPROFILE` and `LOCALAPPDATA` too, since its folder is in the latter), under
/// the target folder of the tests and not in the system's temp folder: a test may approve the temp folder itself, and a folder that
/// holds the agent's data folder is refused. Removed with the run.
struct OwnHome(std::path::PathBuf);

impl OwnHome {
    fn new(n: u64) -> OwnHome {
        let home = Path::new(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("agent-test-home-{n}-{}", std::process::id()));

        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();

        OwnHome(home)
    }
}

impl Drop for OwnHome {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub struct Run {
    pub child: Child,
    pub stdin: Option<ChildStdin>,
    pub frames: Receiver<String>,
    pub seen: Vec<Value>,
    pub stdout_text: Arc<Mutex<String>>,
    pub stderr_text: Arc<Mutex<String>>,
    pub next: u64,
    /// Where the agent keeps its saved sessions unless the test said otherwise; removed with the run.
    _sessions: TestDir,
    /// The agent's home folder unless the test said otherwise (its scratch folder and its sweep of dead agents' folders are in it, never
    /// in the person's own); removed with the run.
    _home: OwnHome,
    readers: Vec<JoinHandle<()>>,
}

#[derive(Default)]
pub struct Start<'a> {
    /// `--policy <json>`; `None` passes no `--policy` (the agent then refuses to start, unless `start_with` gives it a
    /// launch of its own).
    pub policy: Option<Value>,
    /// The first line of standard input.
    pub first_line: Option<String>,
    /// The variables of the process; nothing else of the test's environment is passed on.
    pub env: Vec<(&'a str, String)>,
}

/// What a Windows program needs to start besides `PATH` (the folders of the system and of the person's profile, never a
/// credential), read from the one list the host keeps: empty elsewhere.
fn windows_environment() -> Vec<(&'static str, std::ffi::OsString)> {
    device_core::shell::WINDOWS_ENV
        .iter()
        .filter_map(|name| std::env::var_os(name).map(|value| (*name, value)))
        .collect()
}

/// Where Windows has a person's folder and, in it, the agent's data folder: the run's own, after the names the process is given above
/// and before the test's (`start.env` wins). Nothing elsewhere, where `HOME` is enough. Not run here: CI runs the Windows suites.
fn windows_home(home: &Path) -> Vec<(&'static str, std::path::PathBuf)> {
    if cfg!(windows) {
        vec![
            ("USERPROFILE", home.to_path_buf()),
            ("LOCALAPPDATA", home.join("AppData").join("Local")),
        ]
    } else {
        Vec::new()
    }
}

/// `--policy <json>` when the start has a policy, else nothing.
fn policy_args(start: &Start) -> Vec<String> {
    start
        .policy
        .iter()
        .flat_map(|policy| ["--policy".to_owned(), policy.to_string()])
        .collect()
}

/// The lines of a pipe. Bytes that are not UTF-8 come out as U+FFFD, so a reader that checks for frames sees the line
/// and fails it, instead of the stream ending quietly at the first such line.
fn lines_of(pipe: impl Read) -> impl Iterator<Item = String> {
    let mut pipe = BufReader::new(pipe);

    std::iter::from_fn(move || {
        let mut raw = Vec::new();

        match pipe.read_until(b'\n', &mut raw) {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(
                String::from_utf8_lossy(&raw)
                    .trim_end_matches(['\r', '\n'])
                    .to_owned(),
            ),
        }
    })
}

impl Run {
    pub fn start(start: Start) -> Run {
        Run::start_with(&policy_args(&start), start, None)
    }

    /// [`Run::start`]; on Windows the agent is the leader of its own process group, so a Ctrl+Break event can be sent to it
    /// alone.
    pub fn start_own_group(start: Start) -> Run {
        Run::launch(&policy_args(&start), start, None, true)
    }

    /// A start from a person's own launch: the arguments after `agent` as given (`start.policy` is not used), in the
    /// directory `dir` (the test's own when `None`).
    pub fn start_with(args: &[String], start: Start, dir: Option<&Path>) -> Run {
        Run::launch(args, start, dir, false)
    }

    fn launch(args: &[String], start: Start, dir: Option<&Path>, own_group: bool) -> Run {
        let mut command = Command::new(env!("CARGO_BIN_EXE_neore-host"));
        // Removed with the run.
        static RUNS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let sessions = TestDir::new(&format!(
            "agent-test-sessions-{}",
            RUNS.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));

        let home = OwnHome::new(RUNS.fetch_add(1, std::sync::atomic::Ordering::SeqCst));

        command.arg("agent").args(args);

        if let Some(dir) = dir {
            command.current_dir(dir);
        }

        command
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", &home.0)
            // Windows sockets need the system folder; nothing else of this process's environment is passed on.
            .envs(std::env::var_os("SystemRoot").map(|root| ("SystemRoot", root)))
            .envs(windows_environment())
            .envs(windows_home(&home.0))
            // The agent saves its sessions in the person's folder unless told another: a test never writes there. A test of the
            // saved sessions names its own folder in `start.env`, which comes next and wins.
            .env("NEORE_AGENT_SESSIONS_DIR", sessions.path())
            .envs(
                start
                    .env
                    .iter()
                    .map(|(name, value)| (*name, value.as_str())),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(not(windows))]
        let _ = own_group;
        #[cfg(windows)]
        if own_group {
            use std::os::windows::process::CommandExt;

            // CREATE_NEW_PROCESS_GROUP
            command.creation_flags(0x0000_0200);
        }

        let mut child = command.spawn().unwrap();
        let mut stdin = child.stdin.take().unwrap();

        if let Some(line) = &start.first_line {
            writeln!(stdin, "{line}").unwrap();
        }

        let (tx, frames) = mpsc::channel();
        let stdout = child.stdout.take().unwrap();
        let stdout_text = Arc::new(Mutex::new(String::new()));
        let kept = Arc::clone(&stdout_text);

        let out_reader = std::thread::spawn(move || {
            for line in lines_of(stdout) {
                kept.lock().unwrap().push_str(&format!("{line}\n"));

                if tx.send(line).is_err() {
                    break;
                }
            }
        });

        let stderr_text = Arc::new(Mutex::new(String::new()));
        let (stderr, kept) = (child.stderr.take().unwrap(), Arc::clone(&stderr_text));

        let err_reader = std::thread::spawn(move || {
            for line in lines_of(stderr) {
                kept.lock().unwrap().push_str(&format!("{line}\n"));
            }
        });

        Run {
            child,
            stdin: Some(stdin),
            frames,
            seen: Vec::new(),
            stdout_text,
            stderr_text,
            next: 0,
            _sessions: sessions,
            _home: home,
            readers: vec![out_reader, err_reader],
        }
    }

    pub fn send(&mut self, mut frame: Value) {
        frame["jsonrpc"] = json!("2.0");
        writeln!(self.stdin.as_mut().unwrap(), "{frame}").unwrap();
    }

    pub fn request(&mut self, method: &str, params: Value) -> u64 {
        self.next += 1;

        let id = self.next;

        self.send(json!({ "id": id, "method": method, "params": params }));

        id
    }

    /// The next frame the agent wrote, within `within`.
    pub fn frame(&mut self, within: Duration) -> Option<Value> {
        let line = self.frames.recv_timeout(within).ok()?;
        let frame: Value = serde_json::from_str(&line)
            .unwrap_or_else(|_| panic!("stdout held something that is not a frame: {line:?}"));

        self.seen.push(frame.clone());

        Some(frame)
    }

    /// Frames until the answer to `id`; permission requests on the way are allowed.
    pub fn answer(&mut self, id: u64) -> Value {
        let until = Instant::now() + Duration::from_secs(30);

        while Instant::now() < until {
            let Some(frame) = self.frame(Duration::from_millis(200)) else {
                continue;
            };

            if frame["method"] == "session/request_permission" {
                self.send(json!({
                    "id": frame["id"],
                    "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
                }));
            }

            if frame["id"] == json!(id) && frame.get("method").is_none() {
                return frame;
            }
        }

        panic!("no answer to {id}; frames: {:#?}", self.seen);
    }

    pub fn open(&mut self, cwd: &Path) -> String {
        let init = self.request(
            "initialize",
            json!({ "protocolVersion": 1, "clientCapabilities": {} }),
        );

        assert_eq!(self.answer(init)["result"]["protocolVersion"], 1);

        let new = self.request("session/new", json!({ "cwd": cwd, "mcpServers": [] }));
        let answer = self.answer(new);

        answer["result"]["sessionId"]
            .as_str()
            .unwrap_or_else(|| panic!("no session: {answer}"))
            .to_owned()
    }

    pub fn prompt(&mut self, session: &str, text: &str) -> Value {
        let id = self.request(
            "session/prompt",
            json!({ "sessionId": session, "prompt": [{ "type": "text", "text": text }] }),
        );

        self.answer(id)
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    /// Ends the agent's input and waits up to `within` for it to go; `None` when it did not.
    pub fn close_and_wait(&mut self, within: Duration) -> Option<std::process::ExitStatus> {
        self.stdin = None;

        let until = Instant::now() + within;

        while Instant::now() < until {
            if let Some(status) = self.child.try_wait().unwrap() {
                return Some(status);
            }

            std::thread::sleep(Duration::from_millis(20));
        }

        None
    }

    /// Ends the agent and returns what it wrote to standard output and standard error.
    pub fn finish(mut self) -> (String, String) {
        if self.close_and_wait(Duration::from_secs(10)).is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }

        // The reader threads end with the pipes, and have read to the end when they have.
        for reader in std::mem::take(&mut self.readers) {
            reader.join().unwrap();
        }

        let out = self.stdout_text.lock().unwrap().clone();
        let err = self.stderr_text.lock().unwrap().clone();

        (out, err)
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
