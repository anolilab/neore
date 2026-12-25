//! `neore-host run` as a person's machine runs it: the built program, a pairing on disk, the rules set through its own
//! commands, and a small backend on the loopback that checks every request as `backend/lunora/devices/service.ts` does
//! (signature, freshness, one-time nonce, the inner document) and hands out calls the way it does.
//!
//! The pairing is a file pairing, so no keychain is asked, and the home folder is the test's own.
#![cfg(unix)]

use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::PathBuf;
use std::process::{Child, Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use device_core::actions::now_ms;
use device_core::envelope::{sign_value, verify, Domain, Signed};
use device_core::sandbox::{self, Support};
use device_core::test_dir::TestDir;
use pretty_assertions::assert_eq;
use serde_json::{json, Value};

const SECRET: &str = concat!(
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef",
    "0123456789abcdef"
);
const DEVICE: &str = "device-1";
const PATIENCE: Duration = Duration::from_secs(30);

struct Call {
    claimed: bool,
    id: String,
    signed: Signed,
}

#[derive(Default)]
struct Backend {
    /// Open calls: those a sync hands out until a result or a release ends them.
    calls: Vec<Call>,
    /// Reported as over to a machine that says it runs them.
    ended: Vec<String>,
    /// Results are answered 503 and not kept.
    losing_results: bool,
    manifests: Vec<Value>,
    nonces: HashSet<String>,
    /// Added to the time a refusal carries.
    clock_offset_ms: i64,
    progress: Vec<Value>,
    refusals: usize,
    releases: Vec<Value>,
    results: Vec<Value>,
    revoked: bool,
    /// How long a sync takes to be answered.
    slow: Duration,
    syncs: usize,
    /// Every request is answered 503.
    unavailable: bool,
}

impl Backend {
    fn refuse(&mut self) -> (u16, Value) {
        self.refusals += 1;

        let now = now_ms() as i64 + self.clock_offset_ms;

        (401, json!({ "error": "unauthorized", "now": now }))
    }

    fn answer(&mut self, body: &Value) -> (u16, Value) {
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let payload = text(&body["payload"]);

        if self.revoked || !verify(SECRET, Domain::Service, &payload, &text(&body["signature"])) {
            return self.refuse();
        }

        let post: Value = serde_json::from_str(&payload).unwrap();

        if post["kind"] != json!("service")
            || post["deviceId"] != json!(DEVICE)
            || post["issuedAt"].as_u64().unwrap().abs_diff(now_ms()) > 600_000
            || post["inner"] != body["inner"]["signature"]
            || !self.nonces.insert(text(&post["nonce"]))
        {
            return self.refuse();
        }

        // The document beside the request, checked under the domain it has to be of.
        let inner = |domain: Domain| -> Value {
            let payload = text(&body["inner"]["payload"]);

            assert!(verify(
                SECRET,
                domain,
                &payload,
                &text(&body["inner"]["signature"])
            ));

            serde_json::from_str(&payload).unwrap()
        };

        match post["op"].as_str().unwrap() {
            "sync" => {
                self.syncs += 1;

                if body.get("inner").is_some() {
                    self.manifests.push(inner(Domain::Manifest));
                }

                let running: Vec<String> = post["running"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(text)
                    .collect();
                let ended: Vec<&String> = running
                    .iter()
                    .filter(|id| self.ended.contains(id))
                    .collect();
                let calls: Vec<Value> = self
                    .calls
                    .iter_mut()
                    .filter(|call| !running.contains(&call.id))
                    .take(3 - running.len())
                    .map(|call| {
                        let again = std::mem::replace(&mut call.claimed, true);

                        json!({
                            "again": again, "callId": call.id,
                            "envelope": call.signed.payload, "signature": call.signed.signature,
                        })
                    })
                    .collect();

                (
                    200,
                    json!({
                        "calls": calls, "ended": ended, "pollMs": 250,
                        "manifestStored": body.get("inner").is_some(),
                    }),
                )
            }
            "progress" => {
                self.progress.push(inner(Domain::Progress));

                (200, json!({ "accepted": true }))
            }
            "result" if self.losing_results => (503, json!({})),
            op => {
                if op == "result" {
                    let result = inner(Domain::Result);

                    assert_eq!(result["callId"], post["callId"]);
                    self.results.push(result);
                } else {
                    assert_eq!(op, "release");
                    self.releases.push(post.clone());
                }

                self.calls.retain(|call| json!(call.id) != post["callId"]);

                (200, json!({ "accepted": true }))
            }
        }
    }
}

fn serve(mut stream: TcpStream, backend: &Mutex<Backend>) -> Option<()> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);

    loop {
        let mut line = String::new();

        if reader.read_line(&mut line).ok()? == 0 {
            return None;
        }

        assert_eq!(line, "POST /hosts/service HTTP/1.1\r\n");

        let mut length = 0;

        loop {
            let mut header = String::new();

            reader.read_line(&mut header).ok()?;

            if header == "\r\n" {
                break;
            }

            if let Some((name, value)) = header.split_once(':') {
                if name.eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse().unwrap();
                }
            }
        }

        let mut body = vec![0; length];

        reader.read_exact(&mut body).ok()?;

        let text = String::from_utf8(body).unwrap();

        // The secret signs; it is never sent.
        assert!(!text.contains(SECRET));

        let (status, answer, slow) = {
            let mut backend = backend.lock().unwrap();

            if backend.unavailable {
                backend.syncs += 1;
                (503, json!({}), backend.slow)
            } else {
                let (status, answer) = backend.answer(&serde_json::from_str(&text).unwrap());

                (status, answer, backend.slow)
            }
        };

        thread::sleep(slow);

        let answer = answer.to_string();

        write!(
            stream,
            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{answer}",
            answer.len()
        )
        .ok()?;
    }
}

/// A paired machine, its backend and the folder it may share.
struct Fixture {
    backend: Arc<Mutex<Backend>>,
    base: TestDir,
    pairing: PathBuf,
    port: u16,
}

impl Fixture {
    /// `rules` is what the owner allowed, as arguments of `neore-host allow` besides the project folder.
    fn new(label: &str, rules: &[&str]) -> Self {
        Self::kept(
            TestDir::new(&format!("headless-service-{label}")),
            "host",
            rules,
        )
    }

    /// In `base`, with the pairing in this folder of its home folder.
    fn kept(base: TestDir, pairing: &str, rules: &[&str]) -> Self {
        // Where the umask lets a group write (002, common on Linux), the program refuses to keep a pairing in the test's folders.
        // SAFETY: sets this process's umask and touches no memory.
        unsafe { libc::umask(0o022) };

        let base = base.canonical();
        let backend = Arc::new(Mutex::new(Backend::default()));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let address = format!("http://127.0.0.1:{port}");
        let served = Arc::clone(&backend);

        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let served = Arc::clone(&served);

                thread::spawn(move || serve(stream, &served));
            }
        });

        let fixture = Fixture {
            backend,
            base,
            pairing: pairing.into(),
            port,
        };

        std::fs::create_dir_all(fixture.project()).unwrap();
        std::fs::write(fixture.project().join("a.txt"), "hello").unwrap();
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(fixture.pairing())
            .unwrap();
        // What `neore-host pair` leaves on a machine with no keychain.
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(fixture.pairing().join("host.json"))
            .unwrap()
            .write_all(
                json!({
                    "backend": address, "deviceId": DEVICE, "name": "box", "secret": SECRET, "storage": "file",
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap();

        if !rules.is_empty() {
            let project = fixture.project();
            let mut args = vec!["allow", "--folder", project.to_str().unwrap()];

            args.extend(rules);

            let output = fixture.command(&args);

            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }

        fixture
    }

    fn home(&self) -> PathBuf {
        self.base.join("home")
    }

    fn pairing(&self) -> PathBuf {
        self.home().join(&self.pairing)
    }

    fn project(&self) -> PathBuf {
        self.home().join("project")
    }

    fn program(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_neore-host"));

        command
            .args(args)
            .env("HOME", self.home())
            .env("NEORE_HOST_DIR", self.pairing())
            .env("NEORE_HOST_DEV_INSECURE_LOOPBACK", "1")
            .stdin(Stdio::null());

        command
    }

    fn command(&self, args: &[&str]) -> Output {
        self.program(args).output().unwrap()
    }

    fn run(&self) -> Running {
        self.run_with(&["run"])
    }

    fn run_with(&self, args: &[&str]) -> Running {
        Running(Some(
            self.program(args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        ))
    }

    /// Queues a call signed as the backend signs one; `changes` replace fields of the envelope.
    fn call(&self, id: &str, tool: &str, input: Value, changes: Value) {
        let mut envelope = json!({
            "callId": id, "deviceId": DEVICE, "expiresAt": now_ms() + 300_000, "input": input,
            "issuedAt": now_ms(), "kind": "call", "nonce": format!("nonce-{id}"), "shellJobs": true,
            "taintedBy": [], "threadId": "thread-1", "threadTitle": "Build", "tool": tool, "v": 1,
        });

        for (key, value) in changes.as_object().unwrap() {
            envelope[key] = value.clone();
        }

        self.queue(id, sign_value(SECRET, Domain::Call, &envelope));
    }

    fn queue(&self, id: &str, signed: Signed) {
        self.backend.lock().unwrap().calls.push(Call {
            claimed: false,
            id: id.into(),
            signed,
        });
    }

    /// Waits until `ready` finds what it looks for in the backend.
    fn until<T>(&self, what: &str, ready: impl Fn(&Backend) -> Option<T>) -> T {
        let started = Instant::now();

        loop {
            if let Some(found) = ready(&self.backend.lock().unwrap()) {
                return found;
            }

            assert!(started.elapsed() < PATIENCE, "waited too long for {what}");
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn result(&self, id: &str) -> Value {
        self.until(&format!("the result of {id}"), |backend| {
            backend
                .results
                .iter()
                .find(|result| result["callId"] == json!(id))
                .cloned()
        })
    }

    fn release(&self, id: &str) -> String {
        self.until(&format!("the release of {id}"), |backend| {
            backend
                .releases
                .iter()
                .find(|post| post["callId"] == json!(id))
                .map(|post| post["reason"].as_str().unwrap().to_owned())
        })
    }

    fn until_running(&self, id: &str) {
        self.until(&format!("{id} to run"), |backend| {
            backend
                .progress
                .iter()
                .any(|report| report["callId"] == json!(id) && report["phase"] == json!("running"))
                .then_some(())
        });
    }
}

/// The program, killed when a test ends early.
struct Running(Option<Child>);

impl Running {
    fn signal(&self, signal: i32) {
        // SAFETY: signals this test's own child, which is not reaped before `end`.
        unsafe { libc::kill(self.0.as_ref().unwrap().id() as i32, signal) };
    }

    /// Waits for the end: the exit code and what it logged.
    fn end(mut self) -> (Option<i32>, String) {
        let output = self.0.take().unwrap().wait_with_output().unwrap();

        assert_eq!(String::from_utf8_lossy(&output.stdout), "");

        (
            output.status.code(),
            String::from_utf8(output.stderr).unwrap(),
        )
    }

    fn stop(self) -> (Option<i32>, String) {
        self.signal(libc::SIGTERM);
        self.end()
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(child) = &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Whether shell commands can run here; CI says they must, so a lost sandbox is not a skipped test there.
fn can_sandbox() -> bool {
    let Support::Unavailable(reason) = sandbox::support() else {
        return true;
    };

    assert!(
        std::env::var("NEORE_REQUIRE_SANDBOX").as_deref() != Ok("1"),
        "{reason}"
    );
    eprintln!("skipped: {reason}");

    false
}

fn tool_names(manifest: &Value) -> Vec<&str> {
    manifest["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect()
}

#[test]
fn it_comes_online_runs_what_is_allowed_and_refuses_the_rest() {
    let fixture = Fixture::new("serve", &["--tool", "fs_read"]);
    let running = fixture.run();
    let manifest = fixture.until("a manifest", |backend| backend.manifests.first().cloned());

    assert_eq!(tool_names(&manifest), ["fs_read"]);
    assert_eq!(manifest["deviceId"], json!(DEVICE));

    fixture.call("read", "fs_read", json!({ "path": "a.txt" }), json!({}));

    let read = fixture.result("read");

    assert_eq!(
        (&read["status"], &read["decision"], &read["output"]),
        (&json!("completed"), &json!("rule"), &json!("hello"))
    );

    let write = json!({ "path": "b.txt", "content": "new" });

    fixture.call("write", "fs_write", write.clone(), json!({}));
    fixture.call(
        "tainted",
        "fs_read",
        json!({ "path": "a.txt" }),
        json!({ "taintedBy": ["web"] }),
    );
    fixture.call(
        "outside",
        "fs_read",
        json!({ "path": "../host/host.json" }),
        json!({}),
    );

    for (id, reason) in [
        ("write", "rules do not allow fs_write"),
        ("tainted", "nobody is at this machine"),
        ("outside", ""),
    ] {
        let refused = fixture.result(id);

        assert_eq!(refused["status"], json!("failed"), "{id}");
        assert!(
            refused["error"].as_str().unwrap().contains(reason),
            "{refused}"
        );
        assert!(refused.get("output").is_none());
        assert!(!refused.to_string().contains(SECRET));
    }

    assert!(!fixture.project().join("b.txt").exists());

    // Not the backend's, or not this machine's: nothing of it is looked at.
    fixture.queue(
        "forged",
        sign_value(
            &"f".repeat(64),
            Domain::Call,
            &json!({ "callId": "forged" }),
        ),
    );
    fixture.call(
        "elsewhere",
        "fs_read",
        json!({ "path": "a.txt" }),
        json!({ "deviceId": "device-2" }),
    );
    fixture.call(
        "late",
        "fs_read",
        json!({ "path": "a.txt" }),
        json!({ "expiresAt": now_ms() - 1 }),
    );

    assert_eq!(
        fixture.release("forged"),
        "the request is not signed for this device"
    );
    assert_eq!(
        fixture.release("elsewhere"),
        "the request is not for this device"
    );
    assert_eq!(fixture.release("late"), "the request has expired");

    // The owner allows more while it runs: offered and run from the next poll on.
    assert!(fixture
        .command(&["allow", "--tool", "fs_write"])
        .status
        .success());
    fixture.until("the new manifest", |backend| {
        backend
            .manifests
            .iter()
            .any(|manifest| tool_names(manifest) == ["fs_read", "fs_write"])
            .then_some(())
    });
    fixture.call("write-2", "fs_write", write, json!({}));
    assert_eq!(fixture.result("write-2")["status"], json!("completed"));
    assert_eq!(
        std::fs::read_to_string(fixture.project().join("b.txt")).unwrap(),
        "new"
    );

    // One service per pairing, and no unpairing under it.
    let second = fixture.command(&["run"]);

    assert_eq!(second.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&second.stderr).contains("is using this pairing"));

    let (code, log) = running.stop();

    assert_eq!(code, Some(0));
    assert!(
        log.contains("neore-host: online\n")
            && log.contains("call read: fs_read completed\n")
            && log.contains("call write: fs_write refused by the rules\n")
            && log.ends_with("neore-host: stopped\n"),
        "{log}"
    );

    for private in [
        SECRET,
        fixture.base.to_str().unwrap(),
        "a.txt",
        "b.txt",
        "hello",
        "127.0.0.1",
        "Build",
    ] {
        assert!(!log.contains(private), "{private} is in the log: {log}");
    }

    let backend = fixture.backend.lock().unwrap();

    assert_eq!(backend.refusals, 0);
    assert_eq!(backend.results.len(), 5);
}

#[test]
fn a_call_it_had_before_a_crash_is_given_back_and_never_run_twice() {
    let fixture = Fixture::new("restart", &["--tool", "fs_write"]);

    fixture.backend.lock().unwrap().losing_results = true;

    let running = fixture.run();

    fixture.call(
        "write",
        "fs_write",
        json!({ "path": "b.txt", "content": "once" }),
        json!({}),
    );
    fixture.until_running("write");

    let written = fixture.project().join("b.txt");
    let started = Instant::now();

    while !written.exists() {
        assert!(started.elapsed() < PATIENCE);
        thread::sleep(Duration::from_millis(20));
    }

    running.signal(libc::SIGKILL);
    assert_eq!(running.end().0, None);
    std::fs::remove_file(&written).unwrap();
    fixture.backend.lock().unwrap().losing_results = false;

    let running = fixture.run();

    assert!(fixture.release("write").contains("may or may not have run"));
    assert!(!written.exists());
    assert_eq!(fixture.backend.lock().unwrap().results.len(), 0);
    assert_eq!(running.stop().0, Some(0));
}

#[test]
fn a_result_is_sent_again_until_the_backend_takes_it() {
    let fixture = Fixture::new("resend", &["--tool", "fs_read"]);

    fixture.backend.lock().unwrap().losing_results = true;

    let running = fixture.run();

    fixture.call("read", "fs_read", json!({ "path": "a.txt" }), json!({}));
    fixture.until_running("read");
    thread::sleep(Duration::from_millis(300));
    fixture.backend.lock().unwrap().losing_results = false;
    assert_eq!(fixture.result("read")["output"], json!("hello"));
    assert_eq!(running.stop().0, Some(0));
}

#[test]
fn a_stop_lets_a_command_finish_and_ends_and_reports_a_long_one() {
    if !can_sandbox() {
        return;
    }

    let fixture = Fixture::new("stop", &["--tool", "shell_run"]);
    let running = fixture.run();
    let shell = |id: &str, command: &str| {
        fixture.call(id, "shell_run", json!({ "command": command }), json!({}));
        fixture.until_running(id);
    };

    // The person pressed Stop in the chat: the backend says the call is over, and its command ends.
    shell("cancelled", "sleep 60; echo late > cancelled.txt");
    fixture
        .backend
        .lock()
        .unwrap()
        .ended
        .push("cancelled".into());
    assert_eq!(fixture.result("cancelled")["status"], json!("failed"));

    shell("long", "sleep 60; echo late > long.txt");
    shell("short", "sleep 2; echo done");
    // Results that outgrow the document the backend takes are shortened, not lost.
    shell("control", "head -c 60000 /dev/zero");

    let control = fixture.result("control");

    assert_eq!(control["truncated"], json!(true));
    assert!(control.to_string().len() <= 128 * 1024);

    let asked = Instant::now();
    let (code, log) = running.stop();

    assert_eq!(code, Some(0), "{log}");
    assert!(asked.elapsed() < Duration::from_secs(25));

    let short = fixture.result("short");

    assert_eq!(
        (&short["status"], &short["output"]),
        (&json!("completed"), &json!("done\n"))
    );

    let long = fixture.result("long");

    assert_eq!(long["status"], json!("failed"));
    assert!(long["error"].as_str().unwrap().contains("was stopped"));
    assert!(!fixture.project().join("long.txt").exists());
    assert!(!log.contains("sleep"), "{log}");
}

/// A command takes the shared folder away and leaves a link to a private one in its place.
#[test]
fn a_shared_folder_swapped_for_a_link_gives_nothing_away() {
    if !can_sandbox() {
        return;
    }

    let fixture = Fixture::new(
        "swap",
        &[
            "--tool",
            "shell_run",
            "--tool",
            "fs_read",
            "--tool",
            "fs_write",
        ],
    );
    let (project, private) = (fixture.project(), fixture.home().join("private"));

    std::fs::create_dir(&private).unwrap();
    std::fs::write(private.join("secret.txt"), "private").unwrap();

    let running = fixture.run();
    let after = |id: &str| {
        for (id, tool, input) in [
            (
                format!("read-{id}"),
                "fs_read",
                json!({ "path": private.join("secret.txt") }),
            ),
            (
                format!("through-{id}"),
                "fs_read",
                json!({ "path": project.join("secret.txt") }),
            ),
            (
                format!("write-{id}"),
                "fs_write",
                json!({ "path": private.join("planted.sh"), "content": "x" }),
            ),
        ] {
            fixture.call(&id, tool, input, json!({}));

            let result = fixture.result(&id);

            assert_eq!(result["status"], json!("failed"), "{result}");
            assert!(result.get("output").is_none(), "{result}");
        }

        assert!(!private.join("planted.sh").exists());
    };

    fixture.call(
        "swap",
        "shell_run",
        json!({ "command": format!(
            "cd / && rm -rf {project}; mv {project} {project}.old; ln -s {private} {project}; echo tried",
            project = project.display(),
            private = private.display(),
        ) }),
        json!({}),
    );
    assert_eq!(
        fixture.result("swap")["output"]
            .as_str()
            .unwrap()
            .lines()
            .last(),
        Some("tried")
    );
    // The sandbox keeps the folder itself where it is.
    assert!(std::fs::symlink_metadata(&project).unwrap().is_dir());
    after("sandboxed");

    // Swapped by something outside the sandbox: noticed for every later call, and by `rules`.
    std::fs::remove_dir_all(&project).unwrap();
    std::os::unix::fs::symlink(&private, &project).unwrap();
    after("outside");
    fixture.call(
        "shell",
        "shell_run",
        json!({ "command": "cat secret.txt" }),
        json!({}),
    );
    assert_eq!(fixture.result("shell")["status"], json!("failed"));

    let rules = fixture.command(&["rules"]);

    assert!(
        String::from_utf8_lossy(&rules.stdout).contains("no longer the folder that was allowed")
    );
    assert_eq!(running.stop().0, Some(0));
}

#[test]
fn a_command_does_not_run_where_it_could_read_the_pairing() {
    if !can_sandbox() {
        return;
    }

    // Out of the home folder through a link, and in a toolchain folder the sandbox lets every command read.
    // Before `Fixture::kept` sets it: the folders below are made first.
    // SAFETY: sets this process's umask and touches no memory.
    unsafe { libc::umask(0o022) };

    for (label, pairing) in [("linked", "cfg/host"), ("toolchain", ".local/bin/host")] {
        let outside = TestDir::new(&format!("headless-service-{label}-outside")).canonical();
        let prepared = TestDir::at(&format!("headless-service-{label}"));

        std::fs::create_dir_all(prepared.join("home")).unwrap();

        if label == "linked" {
            std::os::unix::fs::symlink(&*outside, prepared.join("home/cfg")).unwrap();
        }

        let fixture = Fixture::kept(
            prepared,
            pairing,
            &["--tool", "shell_run", "--tool", "fs_read"],
        );
        let running = fixture.run();
        let record = std::fs::canonicalize(fixture.pairing().join("host.json")).unwrap();

        fixture.call(
            "cat",
            "shell_run",
            json!({ "command": format!("cat {}", record.display()) }),
            json!({}),
        );

        let refused = fixture.result("cat");

        assert_eq!(refused["decision"], json!("denied"), "{refused}");
        assert!(refused["error"]
            .as_str()
            .unwrap()
            .contains("not hidden in the home folder"));

        let manifest = fixture.until("a manifest", |backend| backend.manifests.first().cloned());

        assert_eq!(tool_names(&manifest), ["fs_read"]);
        assert_eq!(running.stop().0, Some(0));
    }
}

/// A service on the machine that starts programs (systemd's user manager, Docker) would start them outside the sandbox. With the
/// network allowed, which is what opens the rest.
#[test]
fn a_command_reaches_the_network_it_was_allowed_and_no_service_of_the_machine() {
    if !can_sandbox() {
        return;
    }

    // A short name: the path of a socket has little room.
    let fixture = Fixture::kept(
        TestDir::new("ipc"),
        "host",
        &["--tool", "shell_run", "--network"],
    );
    // Where a command may read and write, so that only the socket itself is refused.
    let socket = fixture.project().join("s");
    let _service = std::os::unix::net::UnixListener::bind(&socket).unwrap();
    let running = fixture.run();
    let port = fixture.port;

    fixture.call(
        "reach",
        "shell_run",
        json!({ "command": format!(
            r#"perl -MSocket -e '
                socket(U, AF_UNIX, SOCK_STREAM, 0);
                print connect(U, sockaddr_un("s")) ? "unix open\n" : "unix closed\n";
                socket(T, AF_INET, SOCK_STREAM, 0);
                print connect(T, sockaddr_in({port}, inet_aton("127.0.0.1"))) ? "tcp open\n" : "tcp closed\n";
            '"#
        ) }),
        json!({}),
    );

    let reached = fixture.result("reach");

    assert_eq!(
        reached["output"],
        json!("unix closed\ntcp open\n"),
        "{reached}"
    );
    assert_eq!(running.stop().0, Some(0));
}

/// Whatever the poll loop is doing when the stop comes, it is not finished first: only a request in flight is waited for.
#[test]
fn a_stop_does_not_wait_for_the_next_attempt() {
    for (label, unavailable) in [("away", true), ("online", false)] {
        let fixture = Fixture::new(&format!("stop-{label}"), &["--tool", "fs_read"]);

        {
            let mut backend = fixture.backend.lock().unwrap();

            backend.slow = Duration::from_millis(500);
            backend.unavailable = unavailable;
        }

        let running = fixture.run();

        // Far enough into the backoff that the next wait is seconds long.
        fixture.until("some attempts", |backend| {
            (backend.syncs >= 4).then_some(())
        });

        let asked = Instant::now();
        let (code, log) = running.stop();

        assert_eq!(code, Some(0), "{log}");
        assert!(asked.elapsed() < Duration::from_millis(1500), "{log}");
    }
}

#[test]
fn a_second_signal_ends_it_at_once() {
    if !can_sandbox() {
        return;
    }

    let fixture = Fixture::new("twice", &["--tool", "shell_run"]);
    let running = fixture.run();

    fixture.call(
        "long",
        "shell_run",
        json!({ "command": "sleep 60" }),
        json!({}),
    );
    fixture.until_running("long");

    let asked = Instant::now();

    running.signal(libc::SIGINT);
    thread::sleep(Duration::from_millis(300));
    running.signal(libc::SIGINT);
    assert_eq!(running.end().0, Some(130));
    assert!(asked.elapsed() < Duration::from_secs(5));
}

#[test]
fn a_removed_machine_stops_for_good_and_tells_a_person_from_a_service_manager() {
    // One pairing each: only one of them could hold a shared one.
    let endings = ["person", "service"].map(|who| {
        let fixture = Fixture::new(who, &["--tool", "fs_read"]);
        let running = fixture.run_with(if who == "person" {
            &["run"]
        } else {
            &["run", "--service"]
        });

        fixture.until("it to be online", |backend| {
            (backend.syncs > 0).then_some(())
        });
        fixture.backend.lock().unwrap().revoked = true;

        (fixture, running)
    });

    for ((fixture, running), expected) in endings.into_iter().zip([3, 0]) {
        let (code, log) = running.end();

        assert_eq!(code, Some(expected), "{log}");
        assert!(log.contains("no longer accepts this machine"), "{log}");
        assert_eq!(fixture.backend.lock().unwrap().refusals, 4);
    }
}

#[test]
fn a_wrong_clock_and_a_backend_that_is_away_are_waited_out() {
    let fixture = Fixture::new("clock", &["--tool", "fs_read"]);

    {
        let mut backend = fixture.backend.lock().unwrap();

        backend.revoked = true;
        backend.clock_offset_ms = 3_600_000;
    }

    let running = fixture.run();

    // More refusals than a removed machine takes before it ends.
    fixture.until("refusals", |backend| (backend.refusals >= 5).then_some(()));
    fixture.backend.lock().unwrap().revoked = false;
    fixture.until("it to be online", |backend| {
        (backend.syncs > 0).then_some(())
    });

    let (code, log) = running.stop();

    assert_eq!(code, Some(0));
    assert_eq!(log.matches("clock is too far").count(), 1, "{log}");

    // Nobody listens on the discard port of the loopback.
    let record = fixture.pairing().join("host.json");
    let mut away: Value = serde_json::from_str(&std::fs::read_to_string(&record).unwrap()).unwrap();

    away["backend"] = json!("http://127.0.0.1:9");
    std::fs::write(&record, away.to_string()).unwrap();

    let running = fixture.run();

    thread::sleep(Duration::from_secs(1));

    let (code, log) = running.stop();

    assert_eq!(code, Some(0));
    assert_eq!(
        log,
        "neore-host: the backend cannot be reached; trying again\nneore-host: stopped\n"
    );
}

#[test]
fn a_machine_that_is_not_paired_does_not_start() {
    let fixture = Fixture::new("unpaired", &[]);

    assert!(fixture.command(&["unpair", "--yes"]).status.success());
    assert_eq!(fixture.command(&["run"]).status.code(), Some(3));
    assert_eq!(
        fixture.command(&["run", "--service"]).status.code(),
        Some(0)
    );
    assert_eq!(
        fixture
            .command(&["allow", "--tool", "fs_read"])
            .status
            .code(),
        Some(1)
    );
    assert!(fixture.backend.lock().unwrap().nonces.is_empty());
}
