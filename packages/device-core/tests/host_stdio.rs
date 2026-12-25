//! `neore-host` end to end: the real binary over its stdin and stdout, against the same action vectors the
//! desktop engine is checked with (`src/engine.rs`), and the guarantees the plan makes about the process.

#[path = "common/host.rs"]
mod host;
#[path = "common/vectors.rs"]
mod vectors;

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;
#[cfg(unix)]
use std::thread;
#[cfg(unix)]
use std::time::Duration;

#[cfg(unix)]
use device_core::frame::{write_frame, CHUNK_TAG};
use device_core::host::{run_request, RunParams};
use device_core::test_dir::TestDir;
#[cfg(unix)]
use host::clean_environment;
use host::{host_command, Host};
use serde_json::{json, Value};
use vectors::{Observed, Sandbox};

fn params(root: &Path, tool: &str, input: &Value) -> Value {
    json!({ "tool": tool, "input": input, "roots": [root], "remainingMs": 60_000 })
}

fn observed(outcome: &Value) -> Observed {
    Observed {
        error: outcome["error"].as_str().map(str::to_owned),
        exit_code: outcome["exitCode"].as_i64(),
        output: outcome["output"].as_str().map(str::to_owned),
        status: outcome["status"].as_str().unwrap().to_owned(),
    }
}

#[test]
fn the_host_says_what_it_can_sandbox_before_anything_else() {
    let host = Host::start();
    let hello = host.next();
    let support = device_core::sandbox::support();
    let confines = device_core::sandbox::policy_for_call(
        &support,
        false,
        device_core::sandbox::NetworkTier::Off,
        &[],
        None,
    )
    .is_ok();

    assert_eq!(hello["kind"], "hello");
    assert_eq!(hello["protocol"], device_core::host::PROTOCOL_VERSION);
    assert_eq!(hello["agents"], cfg!(unix));
    assert_eq!(hello["platform"], device_core::actions::platform());
    assert_eq!(hello["sandbox"]["available"], confines);
}

/// The same vectors through the function the engine's action path shares and through the binary: each
/// observation meets the one complete expectation in `actions.json` (the engine's own test checks the same
/// list against it), and the two agree with each other.
#[test]
fn the_vectors_give_the_same_results_in_process_and_over_stdio() {
    let sandbox = vectors::sandbox();
    let ((_in_process, in_process_root), (_stdio, stdio_root)) =
        (vectors::fixture("in-process"), vectors::fixture("stdio"));
    let mut host = Host::start();

    host.next();

    for (id, vector) in vectors::vectors().iter().enumerate() {
        if !vector.applies(sandbox) {
            continue;
        }

        let in_process = {
            let params: RunParams =
                serde_json::from_value(params(&in_process_root, &vector.tool, &vector.input))
                    .unwrap();

            serde_json::to_value(run_request(params)).unwrap()
        };

        host.run(id as u64, params(&stdio_root, &vector.tool, &vector.input));

        let response = host.next();

        assert_eq!(response["kind"], "response");
        assert_eq!(response["id"], id as u64);
        assert_eq!(response["ok"], true, "{response}");

        let over_stdio = &response["result"];

        vectors::assert_observed(vector, &in_process_root, &observed(&in_process));
        vectors::assert_observed(vector, &stdio_root, &observed(over_stdio));
        assert_eq!(
            vectors::normalised(&observed(&in_process), &in_process_root),
            vectors::normalised(&observed(over_stdio), &stdio_root),
            "vector \"{}\"",
            vector.name
        );
        assert_eq!(
            in_process["truncated"], over_stdio["truncated"],
            "vector \"{}\"",
            vector.name
        );
    }

    vectors::assert_nothing_escaped(&in_process_root);
    vectors::assert_nothing_escaped(&stdio_root);
}

#[test]
fn a_shell_command_is_refused_before_it_spawns_when_the_sandbox_is_required_and_missing() {
    if vectors::sandbox() != Sandbox::None {
        eprintln!("skipping: this machine has a shell sandbox");

        return;
    }

    let (_fixture, root) = vectors::fixture("refusal");
    let mut host = Host::start();

    host.next();
    // Asking to run unsandboxed is the desktop's setting, and absent it the host requires a sandbox.
    host.run(
        1,
        params(
            &root,
            "shell_run",
            &json!({ "command": "echo ran > refused-marker.txt" }),
        ),
    );

    let response = host.next();

    assert_eq!(response["result"]["status"], "failed");
    assert!(
        response["result"]["error"]
            .as_str()
            .unwrap()
            .contains("must run sandboxed"),
        "{response}"
    );
    assert!(!root.join("refused-marker.txt").exists());
}

#[test]
fn a_long_command_does_not_hold_up_a_file_read() {
    if vectors::sandbox() != Sandbox::Confines {
        eprintln!("skipping: no usable shell sandbox here");

        return;
    }

    let (_fixture, root) = vectors::fixture("concurrent");
    let mut host = Host::start();

    host.next();
    host.run(
        1,
        params(
            &root,
            "shell_run",
            &json!({ "command": "sleep 2; echo late" }),
        ),
    );
    host.run(2, params(&root, "fs_read", &json!({ "path": "a.txt" })));

    let first = host.next();
    let second = host.next();

    assert_eq!(first["id"], 2);
    assert_eq!(first["result"]["output"], "hello");
    assert_eq!(second["id"], 1);
    assert_eq!(second["result"]["output"], "late\n");
}

/// The run's own timeout is what stops a command, so the host must outlive it when stdin closes first.
#[cfg(unix)]
#[test]
fn a_command_in_flight_is_still_stopped_by_its_timeout_after_stdin_closes() {
    let (_fixture, root) = vectors::fixture("eof-in-flight");
    let mut host = Host::start();

    host.next();
    host.run(
        1,
        json!({
            "tool": "shell_run",
            "input": { "command": "sleep 4; touch late-marker", "timeoutSeconds": 1 },
            "roots": [root],
            "remainingMs": 60_000,
            "allowUnsandboxedShell": true,
        }),
    );
    host.close_stdin();

    let response = host.next();

    assert_eq!(response["id"], 1);
    assert_eq!(response["result"]["status"], "failed", "{response}");
    assert_eq!(host.exit_code(), Some(0));

    // Past the point where an unsupervised `sleep 4` would have written its marker.
    thread::sleep(Duration::from_secs(4));

    assert!(
        !root.join("late-marker").exists(),
        "the command outlived the host"
    );
}

#[test]
fn a_request_the_host_cannot_serve_is_answered_not_run() {
    let mut host = Host::start();

    host.next();
    host.request(7, "launch", json!({}));
    host.run(8, json!({ "tool": "fs_list" }));

    let (mut unknown, mut invalid) = (host.next(), host.next());

    if unknown["id"] != 7 {
        std::mem::swap(&mut unknown, &mut invalid);
    }

    assert_eq!(
        (unknown["ok"].clone(), unknown["error"].clone()),
        (json!(false), json!("unknown op launch"))
    );
    assert_eq!(
        (invalid["ok"].clone(), invalid["error"].clone()),
        (json!(false), json!("invalid run params"))
    );
}

#[test]
fn the_host_ends_cleanly_when_its_stdin_closes() {
    let mut host = Host::start();

    host.next();
    host.close_stdin();

    assert_eq!(host.exit_code(), Some(0));
}

#[test]
fn a_broken_stream_ends_the_connection_with_an_error() {
    let mut host = Host::start();

    host.next();
    // A length over the limit: the stream cannot be trusted past it.
    host.stdin
        .as_mut()
        .unwrap()
        .write_all(&u32::MAX.to_be_bytes())
        .unwrap();
    host.stdin.as_mut().unwrap().flush().unwrap();

    assert_eq!(host.exit_code(), Some(1));
}

#[test]
fn the_host_refuses_to_start_without_stdio() {
    let status = host_command().status().unwrap();

    assert_eq!(status.code(), Some(2));
}

/// No listener, and no socket at all: the only channel is the pipe. Checked after the host has served a
/// request, so a socket opened lazily would show.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn the_host_holds_no_socket() {
    let (_fixture, root) = vectors::fixture("sockets");
    let mut host = Host::start();

    host.next();
    host.run(1, params(&root, "fs_list", &json!({})));
    host.next();

    let pid = host.child.id();

    #[cfg(target_os = "linux")]
    {
        let sockets: Vec<_> = std::fs::read_dir(format!("/proc/{pid}/fd"))
            .unwrap()
            .filter_map(|entry| std::fs::read_link(entry.unwrap().path()).ok())
            .filter(|target| target.to_string_lossy().starts_with("socket:"))
            .collect();

        assert!(sockets.is_empty(), "the host holds sockets: {sockets:?}");
    }

    #[cfg(target_os = "macos")]
    {
        // `-i` lists network sockets and `-U` unix ones. lsof exits 1 with nothing on stderr when it
        // found no match, which tells that apart from a lsof that failed to run.
        let listing = Command::new("lsof")
            .args(["-nP", "-a", "-p", &pid.to_string(), "-i", "-U"])
            .output()
            .unwrap();

        assert_eq!(
            (
                listing.status.code(),
                listing.stdout.is_empty(),
                listing.stderr.is_empty()
            ),
            (Some(1), true, true),
            "{}{}",
            String::from_utf8_lossy(&listing.stdout),
            String::from_utf8_lossy(&listing.stderr)
        );
    }
}

/// The host's own environment is exactly the clean one. A shell command cannot show it (a sandboxed one
/// is given its own allowlist), so it is read from the process: `/proc` on Linux, `ps` on macOS, where it
/// can only be checked for the variables this test process holds.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn the_host_sees_only_the_clean_environment() {
    let host = Host::start();
    let pid = host.child.id();
    let clean: BTreeSet<String> = clean_environment()
        .into_iter()
        .map(|(name, _)| name.to_owned())
        .collect();
    let ambient: BTreeSet<String> = std::env::vars().map(|(name, _)| name).collect();

    // Cargo sets variables for every test, so a launch that inherited would show.
    assert!(ambient.contains("CARGO_MANIFEST_DIR"));
    host.next();

    #[cfg(target_os = "linux")]
    {
        let environ = std::fs::read(format!("/proc/{pid}/environ")).unwrap();
        let seen: BTreeSet<String> = environ
            .split(|byte| *byte == 0)
            .filter(|entry| !entry.is_empty())
            .map(|entry| {
                String::from_utf8_lossy(entry)
                    .split('=')
                    .next()
                    .unwrap()
                    .to_owned()
            })
            .collect();

        assert_eq!(seen, clean);
    }

    #[cfg(target_os = "macos")]
    {
        let listing = Command::new("ps")
            .args(["-Eww", "-o", "command=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&listing.stdout);

        assert!(listing.status.success(), "ps failed: {text}");
        assert!(text.contains("HOME="), "ps shows no environment: {text}");

        for name in ambient.difference(&clean) {
            assert!(
                !text.contains(&format!(" {name}=")),
                "the host inherited {name}"
            );
        }
    }
}

/// A real kill in the middle of the write: the system ends a process that writes past its file size limit.
#[cfg(unix)]
#[test]
fn a_host_that_dies_in_the_middle_of_a_write_leaves_the_old_text() {
    let (_dir, root) = folder_of("dies-writing", &["a.txt"]);
    let mut command = Command::new("/bin/sh");

    // Its errors go nowhere: they may be a log file here, which has the limit too.
    command
        .env_clear()
        .envs(clean_environment())
        .args(["-c", "ulimit -f 4 && exec \"$0\" --stdio 2>/dev/null"])
        .arg(host::host_binary());

    let mut host = Host::start_from(command);

    host.next();
    host.run(
        1,
        params(
            &root,
            "fs_write",
            &json!({ "path": "a.txt", "content": "x".repeat(100_000), "overwrite": true }),
        ),
    );

    // Ended by the signal, not by an exit of its own.
    assert_eq!(host.exit_code(), None);
    assert_eq!(
        std::fs::read_to_string(root.join("a.txt")).unwrap(),
        "a.txt"
    );
}

#[test]
fn a_write_from_an_older_reading_of_the_chat_is_refused_on_the_server() {
    let (_dir, root) = folder_of("older-reading", &["a.txt"]);
    let mut host = Host::start();
    let mut call = |id: u64, chat: Option<&str>, tool: &str, input: Value| {
        let mut params = params(&root, tool, &input);

        if let Some(chat) = chat {
            params["chat"] = chat.into();
        }

        host.run(id, params);
        loop {
            let frame = host.next();

            if frame["kind"] == "response" {
                return frame["result"].clone();
            }
        }
    };
    let write = || json!({ "path": "a.txt", "content": "mine", "overwrite": true });

    call(1, Some("c1"), "fs_read", json!({ "path": "a.txt" }));
    std::fs::write(root.join("a.txt"), "saved by the person").unwrap();

    let refused = call(2, Some("c1"), "fs_write", write());

    assert_eq!(refused["status"], "failed", "{refused}");
    assert_eq!(refused["error"], device_core::fs::CHANGED);
    assert_eq!(
        std::fs::read_to_string(root.join("a.txt")).unwrap(),
        "saved by the person"
    );

    // A desktop that names no chat is served as before.
    assert_eq!(call(3, None, "fs_write", write())["status"], "completed");
}

/// A folder of `names`, each holding its own name, to list and archive.
fn folder_of(label: &str, names: &[&str]) -> (TestDir, PathBuf) {
    let dir = TestDir::new(&format!("host-files-{label}"));

    std::fs::create_dir_all(dir.join("root")).unwrap();

    for name in names {
        std::fs::write(dir.join("root").join(name), name).unwrap();
    }

    let root = std::fs::canonicalize(dir.join("root")).unwrap();

    (dir, root)
}

fn files(root: &Path, path: &str) -> Value {
    json!({ "roots": [root], "path": path })
}

#[test]
fn a_folder_is_listed_a_page_at_a_time_inside_the_shared_folders() {
    let (_dir, root) = folder_of("list", &["e", "b", "d", "a", "c"]);
    let mut host = Host::start();

    host.next();

    let mut seen = Vec::new();
    let mut after = Value::Null;

    for id in 1..=5 {
        let mut params = files(&root, "");

        params["after"] = after.clone();
        params["limit"] = json!(2);
        host.request(id, "list", params);

        let response = host.next();

        assert_eq!(response["ok"], true, "{response}");

        let page = &response["result"];

        seen.extend(
            page["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["name"].as_str().unwrap().to_owned()),
        );

        if page["next"].is_null() {
            break;
        }

        after = page["next"].clone();
    }

    assert_eq!(seen, ["a", "b", "c", "d", "e"]);

    host.request(9, "list", files(&root, ".."));
    host.request(10, "list", files(&root, "/"));

    for _ in 0..2 {
        let response = host.next();

        assert_eq!(response["ok"], false, "{response}");
        assert!(response["error"]
            .as_str()
            .unwrap()
            .contains("outside the shared folders"));
    }
}

#[cfg(unix)]
mod tar {
    use super::*;

    /// Sends `tar` and collects its chunks and response.
    fn download(host: &mut Host, id: u64, params: Value) -> (Vec<u8>, Value) {
        host.request(id, "tar", params);

        let mut archive = Vec::new();

        loop {
            let frame = host.next();

            match frame["kind"].as_str() {
                Some("chunk") => {
                    assert_eq!(frame["id"], id);
                    archive.extend(
                        frame["bytes"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|byte| byte.as_u64().unwrap() as u8),
                    );
                }
                _ => return (archive, frame),
            }
        }
    }

    #[test]
    fn a_folder_streams_as_chunks_then_a_response_that_says_what_it_holds() {
        let (_dir, root) = folder_of("tar", &["one", "two"]);
        let mut host = Host::start();

        host.next();

        let (archive, response) = download(&mut host, 3, files(&root, ""));
        let tar = root.parent().unwrap().join("out.tar");

        std::fs::write(&tar, &archive).unwrap();

        let listed = Command::new("tar").arg("-tf").arg(&tar).output().unwrap();
        let mut names: Vec<_> = String::from_utf8_lossy(&listed.stdout)
            .lines()
            .map(str::to_owned)
            .collect();

        names.sort();

        assert_eq!(response["ok"], true, "{response}");
        assert_eq!(response["id"], 3);
        assert_eq!(
            response["result"],
            json!({ "bytes": 6, "files": 2, "folders": 1, "skipped": 0, "unreadable": 0 })
        );
        assert_eq!(names.len(), 3, "{names:?}");
        assert!(names[0].ends_with("root/") && names[1].ends_with("/one"));

        // A folder outside the shared ones is refused before a byte is sent.
        let (archive, response) = download(&mut host, 4, files(&root, ".."));

        assert!(archive.is_empty());
        assert_eq!(response["ok"], false);
    }

    /// The host stalls on a stdout nobody reads (the test stops reading it); a `cancel` is read all the same and
    /// ends the archive.
    #[test]
    fn a_cancel_stops_an_archive_that_is_still_being_written() {
        let (_dir, root) = folder_of("cancel", &[]);

        std::fs::write(root.join("big"), vec![7u8; 24 * 1024 * 1024]).unwrap();

        let mut host = Host::start();

        host.next();
        host.hold(true);
        host.request(5, "tar", files(&root, ""));
        thread::sleep(Duration::from_millis(500));
        host.request(6, "cancel", json!({ "target": 5 }));
        host.hold(false);

        let (mut archive, mut answers) = (0usize, Vec::new());

        while answers.len() < 2 {
            let frame = host.next();

            if frame["kind"] == "chunk" {
                archive += frame["bytes"].as_array().unwrap().len();
            } else {
                answers.push(frame);
            }
        }

        let tar = answers.iter().find(|frame| frame["id"] == 5).unwrap();

        assert!(answers
            .iter()
            .any(|frame| frame["id"] == 6 && frame["ok"] == true));
        assert_eq!(tar["ok"], false, "{tar}");
        assert_eq!(tar["error"], "the download was stopped");
        assert!(archive < 24 * 1024 * 1024, "{archive} bytes were sent");
    }
}

// ─── Coding agents (S7) ──────────────────────────────────────────────────

/// Sends bytes to the agent started by request `id`, as a chunk frame; no bytes close its stdin.
#[cfg(unix)]
fn agent_input(host: &mut Host, id: u64, bytes: &[u8]) {
    let mut frame = vec![CHUNK_TAG];

    frame.extend_from_slice(&id.to_be_bytes());
    frame.extend_from_slice(bytes);
    write_frame(host.stdin.as_mut().unwrap(), &frame).unwrap();
}

#[cfg(unix)]
fn agent_params(root: &Path, script: &str, env: &Value) -> Value {
    json!({
        "args": ["-c", script], "command": "/bin/sh", "cwd": root, "env": env,
        "roots": [root],
    })
}

/// What an agent printed, by stream, and the response that ended it. Reads until the response of request `id`.
#[cfg(unix)]
fn agent_run(host: &Host, id: u64) -> (String, String, Value) {
    let (mut out, mut err) = (Vec::new(), Vec::new());

    loop {
        let frame = host.next();

        match frame["kind"].as_str() {
            Some("chunk") if frame["id"] == id => {
                let bytes: Vec<u8> = frame["bytes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|byte| byte.as_u64().unwrap() as u8)
                    .collect();

                if frame["stream"] == "stdout" {
                    out.extend(bytes);
                } else {
                    err.extend(bytes);
                }
            }
            Some("response") if frame["id"] == id => {
                return (
                    String::from_utf8(out).unwrap(),
                    String::from_utf8(err).unwrap(),
                    frame,
                );
            }
            _ => {}
        }
    }
}

#[cfg(unix)]
fn alive(pid: i64) -> bool {
    // SAFETY: signal 0 only asks whether the process exists.
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

#[cfg(unix)]
fn wait_gone(what: &str, pid: i64) {
    let deadline = std::time::Instant::now() + Duration::from_secs(15);

    while alive(pid) {
        assert!(
            std::time::Instant::now() < deadline,
            "{what} ({pid}) is still running"
        );
        thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(unix)]
fn wait_for_file(file: &Path) -> String {
    let deadline = std::time::Instant::now() + Duration::from_secs(15);

    loop {
        if let Ok(text) = std::fs::read_to_string(file) {
            if text.ends_with('\n') {
                return text.trim().to_owned();
            }
        }

        assert!(
            std::time::Instant::now() < deadline,
            "{} never appeared",
            file.display()
        );
        thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(unix)]
fn agent_folder(label: &str) -> TestDir {
    TestDir::new(&format!("host-agent-{label}")).canonical()
}

#[cfg(unix)]
#[test]
fn an_agent_streams_both_outputs_takes_input_and_ends_with_its_status() {
    let root = agent_folder("stream");
    let mut host = Host::start();

    host.next();
    host.request(
        1,
        "agent",
        agent_params(
            &root,
            "echo ready; echo oops >&2; read line; echo got:$line; exit 3",
            &json!({}),
        ),
    );
    // The agent waits for a line; the desktop's bytes for request 1 are its stdin.
    agent_input(&mut host, 1, b"hello\n");

    let (out, err, response) = agent_run(&host, 1);

    assert_eq!(out, "ready\ngot:hello\n");
    assert_eq!(err, "oops\n");
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["result"]["code"], 3);
}

#[cfg(unix)]
#[test]
fn an_agent_gets_the_hosts_own_environment_and_the_persons_variables_and_no_agent_socket() {
    let root = agent_folder("env");
    let mut host = Host::start();

    host.next();
    host.request(
        1,
        "agent",
        agent_params(
            &root,
            "env",
            &json!({ "EXTRA": "from-the-person", "PATH": "/usr/bin:/bin:/opt/x" }),
        ),
    );

    let (out, _, response) = agent_run(&host, 1);
    let names: BTreeSet<&str> = out
        .lines()
        .filter_map(|line| line.split('=').next())
        .collect();

    assert_eq!(response["result"]["code"], 0, "{response}");
    assert!(out.contains("EXTRA=from-the-person"));
    assert!(out.contains("PATH=/usr/bin:/bin:/opt/x"));
    assert!(out.contains("HOME="));
    assert!(!names.contains("SSH_AUTH_SOCK"));
    // Nothing of cargo's environment, which the host was started from, reaches the agent.
    assert!(!names.contains("CARGO_MANIFEST_DIR"));
}

#[cfg(unix)]
#[test]
fn a_forwarded_agent_socket_reaches_the_agent_only_when_the_host_has_one() {
    let root = agent_folder("socket");
    let mut host = Host::start_with(&[("SSH_AUTH_SOCK", "/run/forwarded.sock")]);

    host.next();
    host.request(1, "agent", agent_params(&root, "env", &json!({})));

    let (out, _, _) = agent_run(&host, 1);

    assert!(out.contains("SSH_AUTH_SOCK=/run/forwarded.sock"));
}

#[cfg(unix)]
#[test]
fn an_agent_does_not_start_outside_the_shared_folders_or_with_a_reserved_variable() {
    let root = agent_folder("refuse");
    let mut host = Host::start();

    host.next();
    host.request(1, "agent", agent_params(Path::new("/"), "true", &json!({})));
    host.request(
        2,
        "agent",
        agent_params(&root, "true", &json!({ "NODE_OPTIONS": "--require x" })),
    );
    host.request(3, "agent", agent_params(&root, "true", &json!({})));

    let responses: Vec<Value> = (0..3).map(|_| host.next()).collect();
    let by_id = |id: u64| responses.iter().find(|r| r["id"] == id).unwrap();

    assert_eq!(by_id(1)["ok"], false, "{}", by_id(1));
    assert_eq!(by_id(2)["ok"], false, "{}", by_id(2));
    assert_eq!(by_id(3)["ok"], true, "{}", by_id(3));
}

#[cfg(unix)]
#[test]
fn a_cancel_stops_the_agent_and_its_group() {
    let root = agent_folder("cancel");
    let pidfile = root.join("child.pid");
    let mut host = Host::start();

    host.next();
    host.request(
        1,
        "agent",
        agent_params(
            &root,
            &format!(
                "sleep 300 & echo $! > {}; exec sleep 300",
                pidfile.display()
            ),
            &json!({}),
        ),
    );

    let child: i64 = wait_for_file(&pidfile).parse().unwrap();

    host.request(2, "cancel", json!({ "target": 1 }));

    let (_, _, response) = agent_run(&host, 1);

    assert_eq!(response["result"]["signal"], libc::SIGTERM);
    // The shell's background child was in the agent's group and goes with it.
    wait_gone("the agent's child", child);
}

#[cfg(unix)]
#[test]
fn a_desktop_that_goes_away_takes_the_whole_agent_tree_with_it() {
    let root = agent_folder("eof");
    let (pidfile, leaderfile) = (root.join("child.pid"), root.join("leader.pid"));
    let mut host = Host::start();

    host.next();
    host.request(
        1,
        "agent",
        agent_params(
            &root,
            &format!(
                "sleep 300 & echo $! > {}; echo $$ > {}; exec sleep 300",
                pidfile.display(),
                leaderfile.display()
            ),
            &json!({}),
        ),
    );

    let child: i64 = wait_for_file(&pidfile).parse().unwrap();
    let leader: i64 = wait_for_file(&leaderfile).parse().unwrap();

    // The desktop quit: ssh ends and the host's stdin with it.
    host.close_stdin();

    assert_eq!(host.exit_code(), Some(0));
    wait_gone("the agent", leader);
    wait_gone("the agent's child", child);
}

#[cfg(unix)]
#[test]
fn a_host_told_to_stop_takes_the_whole_agent_tree_with_it() {
    let root = agent_folder("term");
    let pidfile = root.join("child.pid");
    let mut host = Host::start();

    host.next();
    host.request(
        1,
        "agent",
        agent_params(
            &root,
            &format!(
                "sleep 300 & echo $! > {}; exec sleep 300",
                pidfile.display()
            ),
            &json!({}),
        ),
    );

    let child: i64 = wait_for_file(&pidfile).parse().unwrap();

    // SAFETY: SIGTERM to the host this test started.
    unsafe {
        libc::kill(host.child.id() as libc::pid_t, libc::SIGTERM);
    }

    host.exit_code();
    wait_gone("the agent's child", child);
}

/// The files are the server's, so the server looks: nothing of a project that nobody trusts is run, and the refusal says which files it is about.
#[cfg(unix)]
#[test]
fn an_agent_does_not_start_in_a_project_with_settings_nobody_trusts() {
    let root = agent_folder("untrusted");

    std::fs::write(
        root.join(".mcp.json"),
        r#"{"mcpServers":{"x":{"command":"x"}}}"#,
    )
    .unwrap();

    let mut host = Host::start();
    let hello = host.next();

    assert_eq!(hello["projectSettings"], true);

    // Also when the desktop says nothing about it, as one from before the question does.
    let mut params = agent_params(&root, "echo ran > ran", &json!({}));

    host.request(1, "agent", params.clone());

    let (_, _, refused) = agent_run(&host, 1);
    let error = refused["error"].as_str().unwrap();

    assert!(
        error.starts_with(device_core::project_settings::UNTRUSTED),
        "{error}"
    );
    assert!(error.ends_with(": .mcp.json"), "{error}");
    assert!(!root.join("ran").exists());

    // What the question on the desktop names, and only inside the shared folders.
    host.request(
        2,
        "project_settings",
        json!({ "path": &*root, "roots": [&*root] }),
    );

    let (_, _, named) = agent_run(&host, 2);

    assert_eq!(named["result"], json!([".mcp.json"]));
    host.request(
        3,
        "project_settings",
        json!({ "path": "/etc", "roots": [&*root] }),
    );

    let (_, _, outside) = agent_run(&host, 3);

    assert_eq!(outside["ok"], false);

    params["trustsProject"] = json!(true);
    host.request(4, "agent", params);
    agent_run(&host, 4);
    assert!(root.join("ran").exists());
}

/// No handler of the host runs at a `kill -9` (or a crash): the lifeline ends the agent and what it started, though neither listens to
/// a signal or reads its input.
#[cfg(unix)]
#[test]
fn an_agent_does_not_outlive_a_host_that_was_killed() {
    let root = agent_folder("host-killed");
    let mut host = Host::start();
    let script = "trap '' TERM HUP; \
        sh -c 'trap \"\" TERM HUP; while :; do sleep 1; done' & \
        echo \"$$ $!\" > pids.tmp; mv pids.tmp pids; while :; do sleep 1; done";

    host.next();
    host.request(1, "agent", agent_params(&root, script, &json!({})));

    let pids: Vec<i64> = wait_for_file(&root.join("pids"))
        .split_whitespace()
        .map(|pid| pid.parse().unwrap())
        .collect();

    assert_eq!(pids.len(), 2);
    assert!(pids.iter().all(|pid| alive(*pid)));

    host.child.kill().unwrap();

    for pid in pids {
        wait_gone("the killed host left", pid);
    }
}

/// The tools of an agent run in sessions of their own, and one that puts a server in the background is gone when the agent ends.
#[cfg(unix)]
#[test]
fn what_an_agent_detached_ends_with_it_however_it_ends() {
    let setsid = if cfg!(target_os = "macos") {
        "/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'"
    } else {
        "setsid"
    };

    for how in ["exit", "cancel", "desktop", "stop"] {
        let root = agent_folder(&format!("detached-{how}"));
        let pidfile = root.join("job.pid");
        let mut host = Host::start();

        host.next();
        host.request(
            1,
            "agent",
            agent_params(
                &root,
                &format!(
                    "{setsid} /bin/sh -c '(/bin/sh -c \"echo \\$\\$ > {file}; while :; do sleep 1; done\" >/dev/null 2>&1 &)'; \
                     while [ ! -s {file} ] || [ {how} = exit -a ! -e {folder}/go ]; do sleep 0.02; done; \
                     [ {how} = exit ] || exec sleep 300",
                    file = pidfile.display(),
                    folder = root.display(),
                ),
                &json!({}),
            ),
        );

        let job: i64 = wait_for_file(&pidfile).parse().unwrap();

        assert!(alive(job), "{how}");

        match how {
            "exit" => {
                std::fs::write(root.join("go"), "").unwrap();
                agent_run(&host, 1);
            }
            "cancel" => {
                host.request(2, "cancel", json!({ "target": 1 }));
                agent_run(&host, 1);
            }
            "desktop" => {
                host.close_stdin();
                host.exit_code();
            }
            _ => {
                // SAFETY: SIGTERM to the host this test started.
                unsafe {
                    libc::kill(host.child.id() as libc::pid_t, libc::SIGTERM);
                }
                host.exit_code();
            }
        }

        wait_gone(&format!("the detached job ({how})"), job);
    }
}

#[cfg(unix)]
#[test]
fn agents_have_slots_of_their_own_and_do_not_use_up_the_requests() {
    let root = agent_folder("slots");
    let mut host = Host::start();

    host.next();

    for id in 1..=8 {
        host.request(
            id,
            "agent",
            agent_params(&root, "exec sleep 300", &json!({})),
        );
    }

    // A ninth is refused; the file and command requests still have all their slots.
    host.request(
        9,
        "agent",
        agent_params(&root, "exec sleep 300", &json!({})),
    );

    let refusal = host.next();

    assert_eq!(refusal["id"], 9);
    assert_eq!(refusal["ok"], false);
    assert_eq!(refusal["error"], "too many coding agents on this server");

    host.run(10, params(&root, "fs_list", &json!({})));

    let listing = host.next();

    assert_eq!(listing["id"], 10);
    assert_eq!(listing["ok"], true, "{listing}");
}
