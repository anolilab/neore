//! The `neore-host agent` binary over standard input and output, against a scripted model.
//!
//! `cargo test --no-default-features --features agent --test agent_binary`
#![cfg(feature = "agent")]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/test_tools.rs"]
mod test_tools;

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{ChildStdin, ChildStdout, Command, Stdio};
#[cfg(unix)]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(unix)]
use std::sync::Arc;
use std::time::{Duration, Instant};

use model_mock::{a_text, Mock, Reply, KEY};
use serde_json::{json, Value};

fn spawn_agent(mock_url: &str) -> std::process::Child {
    Command::new(env!("CARGO_BIN_EXE_neore-host"))
        .arg("agent")
        .env_clear()
        // Windows sockets need the system folder; nothing else of this process's environment is passed on.
        .envs(std::env::var_os("SystemRoot").map(|root| ("SystemRoot", root)))
        .env("ANTHROPIC_API_KEY", KEY)
        .env("ANTHROPIC_BASE_URL", mock_url)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

#[test]
fn the_binary_speaks_acp_on_stdout_and_nothing_else() {
    let mock = Mock::start(vec![a_text("Hi from the binary", "end_turn")]);
    let mut child = spawn_agent(&mock.url);
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut send = |mut frame: Value| {
        frame["jsonrpc"] = json!("2.0");
        writeln!(stdin, "{frame}").unwrap();
    };
    let mut next = || {
        let mut line = String::new();

        stdout.read_line(&mut line).unwrap();

        serde_json::from_str::<Value>(&line)
            .unwrap_or_else(|_| panic!("stdout held something that is not a frame: {line:?}"))
    };

    send(
        json!({ "id": 1, "method": "initialize", "params": { "protocolVersion": 1, "clientCapabilities": { "fs": { "readTextFile": false, "writeTextFile": false }, "terminal": false } } }),
    );

    let init = next();

    assert_eq!(
        (
            init["id"].clone(),
            init["result"]["protocolVersion"].clone()
        ),
        (json!(1), json!(1))
    );

    send(
        json!({ "id": 2, "method": "session/new", "params": { "cwd": "/work", "mcpServers": [] } }),
    );

    let session = next()["result"]["sessionId"].as_str().unwrap().to_owned();

    send(
        json!({ "id": 3, "method": "session/prompt", "params": { "sessionId": session, "prompt": [{ "type": "text", "text": "say hi" }] } }),
    );

    let mut frames = Vec::new();

    loop {
        let frame = next();

        frames.push(frame.clone());

        if frame.get("id") == Some(&json!(3)) {
            break;
        }
    }

    assert!(frames.iter().all(|frame| frame["jsonrpc"] == "2.0"));
    assert_eq!(frames.last().unwrap()["result"]["stopReason"], "end_turn");
    assert!(frames
        .iter()
        .any(|frame| frame["params"]["update"]["content"]["text"] == "Hi from the binary"));

    // The input ends: the agent ends.
    drop(stdin);

    assert!(child.wait().unwrap().success());

    let mut rest = String::new();

    stdout.read_to_string(&mut rest).unwrap();

    assert_eq!(rest, "", "nothing follows the last frame");
}

#[test]
fn nothing_may_follow_the_subcommand() {
    let output = Command::new(env!("CARGO_BIN_EXE_neore-host"))
        .args(["agent", "--extra"])
        .output()
        .unwrap();

    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8_lossy(&output.stderr).contains("usage: neore-host agent"));
}

#[test]
fn a_base_url_with_a_login_stops_the_start_without_printing_it() {
    let output = Command::new(env!("CARGO_BIN_EXE_neore-host"))
        .arg("agent")
        .env_clear()
        .env("ANTHROPIC_API_KEY", KEY)
        .env("ANTHROPIC_BASE_URL", "https://user:hunter2@example.com")
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);

    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    assert!(
        stderr.contains("ANTHROPIC_BASE_URL")
            && !stderr.contains("hunter2")
            && !stderr.contains(KEY)
    );
}

/// The binary's two pipes, with what a test says to it and reads from it.
struct Wire {
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl Wire {
    fn of(child: &mut std::process::Child) -> Wire {
        Wire {
            stdin: child.stdin.take(),
            stdout: BufReader::new(child.stdout.take().unwrap()),
        }
    }

    fn send(&mut self, mut frame: Value) {
        frame["jsonrpc"] = json!("2.0");
        writeln!(self.stdin.as_mut().unwrap(), "{frame}").unwrap();
    }

    fn next(&mut self) -> Value {
        let mut line = String::new();

        self.stdout.read_line(&mut line).unwrap();

        serde_json::from_str(&line).unwrap_or_else(|_| panic!("not a frame: {line:?}"))
    }

    /// The handshake and a session; returns the session id.
    fn open(&mut self) -> String {
        self.send(json!({ "id": 1, "method": "initialize", "params": { "protocolVersion": 1 } }));
        self.next();
        self.send(json!({ "id": 2, "method": "session/new", "params": { "cwd": "/work", "mcpServers": [] } }));

        self.next()["result"]["sessionId"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn prompt(&mut self, session: &str) {
        self.send(json!({ "id": 3, "method": "session/prompt", "params": { "sessionId": session, "prompt": [{ "type": "text", "text": "hi" }] } }));
    }
}

#[test]
fn the_binary_ends_when_its_input_ends_in_the_middle_of_a_turn() {
    let mock = Mock::start(vec![Reply::Silent]);
    let mut child = spawn_agent(&mock.url);
    let mut wire = Wire::of(&mut child);
    let session = wire.open();

    wire.prompt(&session);
    std::thread::sleep(Duration::from_millis(500));
    wire.stdin = None;

    let until = Instant::now() + Duration::from_secs(10);

    while child.try_wait().unwrap().is_none() {
        if Instant::now() > until {
            child.kill().unwrap();
            panic!("the agent kept running 10 s after its input ended");
        }

        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The resident memory of a process in KiB, as `ps` reports it.
#[cfg(unix)]
fn resident_kib(pid: u32) -> Option<u64> {
    let out = Command::new("ps")
        .args(["-o", "rss=", "-p", &pid.to_string()])
        .output()
        .ok()?;

    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}

#[cfg(unix)]
#[test]
fn the_binary_stays_small_while_a_stream_never_ends_its_line() {
    let sent = Arc::new(AtomicU64::new(0));
    let mock = Mock::start(vec![Reply::Endless(Arc::clone(&sent))]);
    let mut child = spawn_agent(&mock.url);
    let pid = child.id();
    let mut wire = Wire::of(&mut child);
    let session = wire.open();
    let (peak, done) = (
        Arc::new(AtomicU64::new(0)),
        Arc::new(AtomicBool::new(false)),
    );
    let sampler = {
        let (peak, done) = (Arc::clone(&peak), Arc::clone(&done));

        std::thread::spawn(move || {
            while !done.load(Ordering::SeqCst) {
                if let Some(kib) = resident_kib(pid) {
                    peak.fetch_max(kib, Ordering::SeqCst);
                }

                std::thread::sleep(Duration::from_millis(25));
            }
        })
    };

    wire.prompt(&session);

    let answer = loop {
        let frame = wire.next();

        if frame.get("id") == Some(&json!(3)) {
            break frame;
        }
    };

    done.store(true, Ordering::SeqCst);
    sampler.join().unwrap();
    child.kill().unwrap();

    assert!(answer["result"]["_meta"]["neore/turnFailed"].is_object());
    assert!(
        peak.load(Ordering::SeqCst) < 256 * 1024,
        "the agent grew to {} MiB reading a line that never ended",
        peak.load(Ordering::SeqCst) / 1024
    );
}
