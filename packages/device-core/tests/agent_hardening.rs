//! The `neore-host agent` binary's self-hardening and its secrets: what a tool can read of the agent's process, and
//! that the key line on standard input is read, held in memory and never written anywhere.
//!
//! Tests (e) and (j) of the plan. They drive the built binary, so `$PPID` of a tool is the real agent and the hardening
//! is the real one.
//!
//! `cargo test --no-default-features --features agent --test agent_hardening`
//!
//! ## What was measured (recorded where it was run)
//!
//! - **macOS 27 (Apple silicon), a developer machine:** `sysctl kern.procargs2` of the agent's pid reads the environment
//!   it was started with, from a sandboxed tool too, so a key in the agent's environment is readable there (the
//!   control below finds it); with the key on standard input the same probe finds nothing. The memory-read probe
//!   (`task_for_pid` + `mach_vm_read`) is answered by the OS for the agent and for a plain control process alike, so
//!   there it is inconclusive: see [`memory_of_the_agent_cannot_be_read_by_a_tool`].
//! - **Linux (kernel 6.8, in a virtual machine):** a same-user process reads the environment file of a dumpable process
//!   (the control) and is refused for the agent, whose environment file belongs to root after `PR_SET_DUMPABLE 0`.
#![cfg(all(feature = "agent", unix))]

#[path = "common/acp_binary.rs"]
mod acp_binary;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/wait.rs"]
mod wait;

use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use acp_binary::{Run, Start};
use device_core::test_dir::TestDir;
use model_mock::{a_text, a_tool, tool_text, Mock};
use serde_json::{json, Value};
use wait::{running, wait_for};

/// A key that is long enough to be recognised in text, and a second one for the memory probe.
const KEY: &str = "sk-ant-hardening-7f3a9c21";
const MEMORY_KEY: &str = "MEMSECRET-4f9a-in-agent-memory";

/// The policy of an agent whose keys come on standard input.
fn policy(root: &Path) -> Value {
    json!({ "roots": [root], "secrets": "stdin", "dataDir": null })
}

fn preamble(mock: &Mock, key: &str) -> String {
    json!({ "ANTHROPIC_API_KEY": key, "ANTHROPIC_BASE_URL": mock.url }).to_string()
}

/// Starts the agent with its key on standard input, has its model call `bash` once, and returns the agent (still
/// running), what the command printed and the model's mock.
fn run_bash(root: &Path, command: &str, key: &str) -> (Run, String, Mock) {
    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "bash",
            &json!({ "command": command }).to_string(),
            "tool_use",
        ),
        a_text("done", "end_turn"),
    ]);
    let mut run = Run::start(Start {
        policy: Some(policy(root)),
        first_line: Some(preamble(&mock, key)),
        env: Vec::new(),
    });
    let session = run.open(root);

    assert_eq!(
        run.prompt(&session, "run it")["result"]["stopReason"],
        "end_turn"
    );

    let text = tool_text(&mock);

    (run, text, mock)
}

fn folder(name: &str) -> TestDir {
    TestDir::new(name).canonical()
}

#[cfg(target_os = "macos")]
const VICTIM: &str = include_str!("fixtures/victim.c");
#[cfg(target_os = "macos")]
const PROCARGS: &str = include_str!("fixtures/procargs.c");
#[cfg(target_os = "macos")]
const MEMORY_PROBE: &str = include_str!("fixtures/memprobe.c");

/// Builds a fixture C program into `dir`, once.
#[cfg(target_os = "macos")]
fn build(dir: &Path, source: &str, name: &str) -> Result<PathBuf, String> {
    let program = dir.join(name);

    if program.exists() {
        return Ok(program);
    }

    std::fs::write(dir.join(format!("{name}.c")), source).unwrap();

    let built = Command::new("cc")
        .arg("-o")
        .arg(&program)
        .arg(dir.join(format!("{name}.c")))
        .output()
        .map_err(|error| error.to_string())?;

    if built.status.success() {
        Ok(program)
    } else {
        Err(String::from_utf8_lossy(&built.stderr).into_owned())
    }
}

/// A plain same-user process holding planted variables, which a probe can be pointed at as a control. It is **not** the
/// agent and has hardened nothing: `sleep` on Linux; on macOS a small C program built here (Apple's own `sleep` hides its
/// environment from `procargs2`, and the agent is the thing under test, so neither can stand in for a plain process).
fn control(dir: &Path) -> Child {
    #[cfg(target_os = "macos")]
    let mut command = Command::new(
        build(dir, VICTIM, "victim")
            .expect("the macOS probes need a C compiler (cc) to build their control process"),
    );
    #[cfg(not(target_os = "macos"))]
    let mut command = {
        let _ = dir;
        let mut command = Command::new("sleep");

        command.arg("60");
        command
    };

    command
        .env_clear()
        .env("NEORE_PLANTED_CONTROL", "control-planted-value-5c1d")
        .env("MEM", MEMORY_KEY)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap()
}

// --- (e) a tool cannot read the agent's secrets ---------------------------------------------------------------------

#[cfg(target_os = "linux")]
#[test]
fn a_tool_cannot_read_the_agents_environment_because_the_key_is_not_in_it() {
    use std::os::unix::fs::MetadataExt;

    let dir = folder("hardening-env");

    // The control: a dumpable same-user process shows its environment to a same-user reader.
    let mut other = control(&dir);
    // Read until it does: `spawn` can return a moment before the new program's environment is in place.
    wait_for(
        "the control: a plain process's environment must be readable, or this proves nothing",
        || {
            let readable =
                std::fs::read(format!("/proc/{}/environ", other.id())).unwrap_or_default();

            String::from_utf8_lossy(&readable).contains("control-planted-value-5c1d")
        },
    );

    let owned = |pid: u32| {
        std::fs::metadata(format!("/proc/{pid}/environ"))
            .unwrap()
            .uid()
    };
    let ours = owned(other.id());

    assert_ne!(ours, 0, "the control's environ file belongs to its owner");

    let _ = other.kill();
    let _ = other.wait();

    let (run, printed, _mock) = run_bash(&dir, "cat /proc/$PPID/environ 2>&1; echo rc=$?", KEY);

    // The command ran (a shell that never started would also print no key) and the read failed.
    assert!(
        printed.contains("rc=") && !printed.contains("rc=0"),
        "the tool's read of the agent's environment must have run and failed: {printed}"
    );
    assert!(
        !printed.contains(KEY) && !printed.contains("ANTHROPIC_API_KEY"),
        "{printed}"
    );

    // An unsandboxed same-user reader (here: this process, standing in for a tool that has no sandbox) is refused too:
    // the agent is non-dumpable, so the files of its /proc entry that expose its memory belong to root.
    assert!(
        std::fs::read(format!("/proc/{}/environ", run.pid())).is_err(),
        "an unsandboxed same-user process read the agent's environment"
    );
    assert_eq!(
        owned(run.pid()),
        0,
        "PR_SET_DUMPABLE 0 makes the agent's environ file root's"
    );

    if let Ok(limits) = std::fs::read_to_string(format!("/proc/{}/limits", run.pid())) {
        let core = limits
            .lines()
            .find(|line| line.starts_with("Max core file size"))
            .unwrap_or("");

        assert!(
            core.split_whitespace()
                .rev()
                .take(3)
                .any(|word| word == "0"),
            "{core}"
        );
    }
}

#[cfg(target_os = "macos")]
#[test]
fn a_tool_cannot_read_the_agents_environment_because_the_key_is_not_in_it() {
    let dir = folder("hardening-env");
    let probe = build(&dir, PROCARGS, "procargs").expect("the probe needs a C compiler (cc)");
    let command = format!("'{}' $PPID", probe.display());

    // The control: the probe reads the environment of a plain same-user process.
    let mut other = control(&dir);
    let direct = Command::new(&probe)
        .arg(other.id().to_string())
        .output()
        .unwrap();

    assert!(
        String::from_utf8_lossy(&direct.stdout).contains("control-planted-value-5c1d"),
        "the control: the procargs2 probe must read a plain process's environment: {direct:?}"
    );

    let _ = other.kill();
    let _ = other.wait();

    // The key on standard input: a sandboxed tool's probe of its parent finds no key.
    let (run, printed, _mock) = run_bash(&dir, &command, KEY);

    assert!(
        printed.contains("neore-host") && printed.contains("--policy"),
        "the probe read the parent's arguments: {printed}"
    );
    assert!(
        !printed.contains(KEY) && !printed.contains("ANTHROPIC_API_KEY"),
        "{printed}"
    );
    drop(run);

    // And the reason the key is not in the environment: put it there and the same sandboxed probe finds it. This is
    // the case the preamble exists to avoid.
    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "bash",
            &json!({ "command": command }).to_string(),
            "tool_use",
        ),
        a_text("done", "end_turn"),
    ]);
    let mut run = Run::start(Start {
        policy: Some(json!({ "roots": [&*dir], "dataDir": null })),
        first_line: None,
        env: vec![
            ("ANTHROPIC_API_KEY", KEY.to_owned()),
            ("ANTHROPIC_BASE_URL", mock.url.clone()),
            ("NEORE_PLANTED_VISIBLE", "visible-planted-2b7e".to_owned()),
        ],
    });
    let session = run.open(&dir);

    run.prompt(&session, "run it");

    let printed = tool_text(&mock);

    // The agent's own scrubber removes the key's value from what it returns, so the planted variable (not a key) is
    // what shows that the environment was read; the key's name shows it held the key.
    assert!(
        printed.contains("visible-planted-2b7e") && printed.contains("ANTHROPIC_API_KEY="),
        "the control: a sandboxed tool on macOS reads its parent's environment ({printed})"
    );
}

#[test]
fn the_key_is_in_no_frame_log_recording_or_environment_of_the_agent() {
    let dir = folder("hardening-nolog");
    let record = dir.join("record.jsonl");

    std::fs::write(dir.join("notes.txt"), format!("the key is {KEY} ok")).unwrap();

    let mock = Mock::start(vec![
        a_tool("t1", "read_file", r#"{"path":"notes.txt"}"#, "tool_use"),
        a_text("finished", "end_turn"),
    ]);
    let mut run = Run::start(Start {
        policy: Some(policy(&dir)),
        first_line: Some(preamble(&mock, KEY)),
        env: vec![("NEORE_AGENT_RECORD", record.to_string_lossy().into_owned())],
    });
    let session = run.open(&dir);

    assert_eq!(
        run.prompt(&session, "read the note")["result"]["stopReason"],
        "end_turn"
    );

    // The first thing the agent said was the answer to `initialize`: the key line was read and discarded before it.
    assert_eq!(run.seen[0]["id"], 1);

    #[cfg(target_os = "macos")]
    {
        let environment = Command::new("ps")
            .args(["eww", "-p", &run.pid().to_string()])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&environment.stdout);

        assert!(text.contains("neore-host"), "ps read the agent: {text}");
        assert!(
            !text.contains(KEY) && !text.contains("ANTHROPIC_API_KEY"),
            "the key is in the agent's environment: {text}"
        );
    }

    let (out, err) = run.finish();
    let recorded = std::fs::read_to_string(&record).unwrap();

    assert!(
        recorded.lines().count() >= 4,
        "the session was recorded: {recorded}"
    );

    for (where_, text) in [("stdout", &out), ("stderr", &err), ("recording", &recorded)] {
        assert!(!text.contains(KEY), "the key is in the {where_}: {text}");
        assert!(
            !text.contains("ANTHROPIC_API_KEY"),
            "the line's names are in the {where_}"
        );
    }

    assert!(
        out.contains("[secret removed]"),
        "the tool result the person saw was scrubbed"
    );
    assert!(recorded.contains("[secret removed]"));

    // The posted request carried the key as a header, which the mock keeps no copy of: the body has none.
    assert!(mock
        .posts()
        .iter()
        .all(|post| !post.to_string().contains(KEY)));
}

#[test]
fn a_start_line_that_is_not_keys_ends_the_agent_without_answering_anything() {
    let dir = folder("hardening-badline");

    for first in [
        Some(
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }).to_string(),
        ),
        Some("not json".to_owned()),
        None,
    ] {
        let mut run = Run::start(Start {
            policy: Some(policy(&dir)),
            first_line: first,
            env: Vec::new(),
        });

        // With nothing sent the agent waits for the line; closing the input is what ends it.
        let status = run
            .close_and_wait(Duration::from_secs(10))
            .expect("the agent kept running without its keys");

        assert_eq!(status.code(), Some(2));
        assert_eq!(
            run.stdout_text.lock().unwrap().as_str(),
            "",
            "nothing was answered"
        );
        assert!(
            !run.stderr_text.lock().unwrap().contains("initialize"),
            "the line is not echoed"
        );
    }
}

#[test]
fn an_agent_started_with_a_policy_that_is_not_valid_talks_but_every_tool_refuses() {
    let dir = folder("hardening-nopolicy");

    std::fs::write(dir.join("a.txt"), "FILE-CONTENT").unwrap();

    // A policy that leaves out its data folder (it must say `null` if there is none) fails closed. A start with no
    // policy and no folder does not start at all (`agent_standalone`).
    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "read_file",
            &json!({ "path": dir.join("a.txt") }).to_string(),
            "tool_use",
        ),
        a_tool(
            "t2",
            "bash",
            &json!({ "command": "echo ran" }).to_string(),
            "tool_use",
        ),
        a_text("done", "end_turn"),
    ]);
    let mut run = Run::start(Start {
        policy: Some(json!({ "roots": [&*dir] })),
        first_line: None,
        env: vec![
            ("ANTHROPIC_API_KEY", KEY.to_owned()),
            ("ANTHROPIC_BASE_URL", mock.url.clone()),
        ],
    });
    let session = run.open(&dir);

    assert_eq!(
        run.prompt(&session, "read it")["result"]["stopReason"],
        "end_turn"
    );

    let text = tool_text(&mock);

    assert!(text.contains("no usable policy"), "{text}");
    assert!(
        !text.contains("FILE-CONTENT") && !text.contains("ran"),
        "{text}"
    );

    let (_, err) = run.finish();

    assert!(
        err.contains("the tools are off") && !err.contains(KEY),
        "{err}"
    );
}

// --- what a tool's command inherits ---------------------------------------------------------------------------------

#[test]
fn a_tool_command_inherits_no_pipe_of_the_agent_and_writing_to_one_does_not_stop_it() {
    let dir = folder("hardening-fds");
    // The control prints a pipe on its own standard input, so the `test -p` below can see one when there is one.
    let (mut run, printed, _mock) = run_bash(
        &dir,
        "true | { test -p /dev/fd/0 && echo control-pipe-ok; }; printf x >&4 2>/dev/null; echo write-rc=$?; for n in 3 4 5 6 7 8 9; do test -p /dev/fd/$n && echo pipe-fd-$n; done; echo checked",
        KEY,
    );

    assert!(
        printed.contains("control-pipe-ok") && printed.contains("checked"),
        "the control and the command ran: {printed}"
    );
    assert!(
        !printed.contains("pipe-fd-"),
        "the agent's stop-signal pipe reached its tool's command: {printed}"
    );
    assert!(
        !printed.contains("write-rc=0"),
        "a tool wrote into a descriptor it should not have: {printed}"
    );

    std::thread::sleep(Duration::from_millis(300));
    assert!(
        run.child.try_wait().unwrap().is_none(),
        "a write by a tool's command stopped the agent"
    );
}

/// A parent can hold a pipe of its own open across the agent's start: where a pipe cannot be made close-on-exec in one step
/// (macOS), a program that starts a child while another thread makes a pipe passes that pipe on. The pair made here has
/// neither end close-on-exec, as such a pipe has at that moment, and is open when the agent starts.
#[test]
fn a_tool_command_inherits_no_descriptor_its_agent_was_started_with() {
    use std::os::fd::{FromRawFd, OwnedFd};

    let dir = folder("hardening-inherited");
    let mut ends = [0 as libc::c_int; 2];

    // SAFETY: `pipe` writes two descriptors into the array; each is owned from here on and closed when the test ends.
    let (read, write) = unsafe {
        assert_eq!(libc::pipe(ends.as_mut_ptr()), 0, "a pipe");

        (OwnedFd::from_raw_fd(ends[0]), OwnedFd::from_raw_fd(ends[1]))
    };
    // A high number too: the agent asks which descriptors are open, and does not count up to a limit.
    // SAFETY: duplicates a descriptor this test owns; the copy is owned from here on.
    let high = unsafe {
        let mut limit: libc::rlimit = std::mem::zeroed();

        assert_eq!(libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit), 0);
        limit.rlim_cur = limit.rlim_max.min(8192);
        assert_eq!(libc::setrlimit(libc::RLIMIT_NOFILE, &limit), 0);

        OwnedFd::from_raw_fd(libc::fcntl(ends[0], libc::F_DUPFD, 5000))
    };
    let (read_number, write_number) = (ends[0], ends[1]);
    let high_number = std::os::fd::AsRawFd::as_raw_fd(&high);

    assert!(high_number >= 5000, "the high descriptor is open");

    let (_run, printed, _mock) = run_bash(
        &dir,
        &format!(
            "for n in {read_number} {write_number} {high_number}; do test -p /dev/fd/$n && echo pipe-fd-$n; done; echo checked"
        ),
        KEY,
    );

    drop((read, write, high));

    assert!(printed.contains("checked"), "the command ran: {printed}");
    assert!(
        !printed.contains("pipe-fd-"),
        "a pipe the agent was started with reached its tool's command: {printed}"
    );
}

// --- the memory of the agent ----------------------------------------------------------------------------------------

/// Whether a tool can read the agent's memory.
///
/// - **macOS:** that takes a task port (`task_for_pid`) and `mach_vm_read`. The probe is run unsandboxed against a plain
///   control process, unsandboxed against the agent, and from the agent's sandboxed tool against the agent. A probe that
///   *finds* the key in the agent's memory fails the test and is a stop for the plan (rule 1).
/// - **Linux:** the agent's `/proc/<pid>/mem` and `/proc/<pid>/maps` cannot be opened by a same-user process (it is
///   non-dumpable) nor by its sandboxed tool, where a plain process's can.
///
/// **What is proven depends on the control.** Where the control cannot be read either (the OS refuses `task_for_pid`
/// without debugger authorisation, as it did on the macOS developer machine this was written on), the sandbox profile is
/// not shown to be what blocks anything, and the test **skips** with that reason, as the repo's sandbox tests do.
/// `NEORE_REQUIRE_MEMORY_PROBE=1` (set it on a machine with debugger authorisation switched on) turns that into a
/// failure and asserts the control IS readable, so a pass proves it was the agent's own protection that refused.
#[test]
fn memory_of_the_agent_cannot_be_read_by_a_tool() {
    let dir = folder("hardening-memory");

    #[cfg(target_os = "macos")]
    {
        let required = std::env::var_os("NEORE_REQUIRE_MEMORY_PROBE").is_some();
        let probe = match build(&dir, MEMORY_PROBE, "memprobe") {
            Ok(probe) => probe,
            Err(error) => {
                assert!(
                    !required,
                    "NEORE_REQUIRE_MEMORY_PROBE is set but the probe cannot be built: {error}"
                );
                eprintln!("skipping: the memory probe cannot be built here ({error})");

                return;
            }
        };
        let say = |what: &str, output: &std::process::Output| {
            let text = format!(
                "{}{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );

            eprintln!("memory probe, {what}: {}", text.trim());

            text
        };

        // The control: a plain same-user process (not the agent) that holds the marker in its memory.
        let mut victim = control(&dir);
        let control_result = say(
            "unsandboxed, against a plain process",
            &Command::new(&probe)
                .arg(victim.id().to_string())
                .output()
                .unwrap(),
        );
        let _ = victim.kill();
        let _ = victim.wait();

        let (run, sandboxed, _mock) = run_bash(
            &dir,
            &format!("'{}' $PPID; echo rc=$?", probe.display()),
            MEMORY_KEY,
        );
        let unsandboxed = say(
            "unsandboxed, against the agent",
            &Command::new(&probe)
                .arg(run.pid().to_string())
                .output()
                .unwrap(),
        );

        eprintln!(
            "memory probe, sandboxed tool, against the agent: {}",
            sandboxed.trim()
        );

        // A positive read of the agent is a stop, whatever the control did.
        assert!(
            !sandboxed.contains("secret FOUND"),
            "a sandboxed tool read the agent's memory: {sandboxed}"
        );
        assert!(
            !unsandboxed.contains("secret FOUND"),
            "an unsandboxed process read the agent's memory: {unsandboxed}"
        );

        if control_result.contains("secret FOUND") {
            // The control is readable and the agent is not: it is the agent's own protection that refused.
            assert!(
                sandboxed.contains("DENIED")
                    || sandboxed.contains("rc=3")
                    || sandboxed.contains("rc=4"),
                "{sandboxed}"
            );
        } else {
            assert!(
                !required,
                "NEORE_REQUIRE_MEMORY_PROBE is set but the control was refused too: {control_result}"
            );
            eprintln!(
                "skipping: the control process was refused too, so the OS (not the profile) is what refuses here"
            );
        }
    }

    #[cfg(target_os = "linux")]
    {
        use std::io::{Read, Seek, SeekFrom};

        let mut victim = control(&dir);
        let mapped =
            std::fs::read_to_string(format!("/proc/{}/maps", victim.id())).unwrap_or_default();
        let start = mapped
            .lines()
            .find(|line| line.contains("rw"))
            .and_then(|line| u64::from_str_radix(line.split('-').next()?, 16).ok());
        let read_control = start.and_then(|start| {
            let mut file = std::fs::File::open(format!("/proc/{}/mem", victim.id())).ok()?;

            file.seek(SeekFrom::Start(start)).ok()?;
            file.read(&mut [0u8; 8]).ok()
        });

        let _ = victim.kill();
        let _ = victim.wait();

        // The control: a plain same-user process's memory can be read.
        assert!(
            read_control.is_some(),
            "the control: a plain process's /proc/<pid>/mem must be readable, or this proves nothing"
        );

        let (run, printed, _mock) = run_bash(
            &dir,
            "head -c 1 /proc/$PPID/maps >/dev/null 2>&1; echo maps-rc=$?; head -c 1 /proc/$PPID/mem >/dev/null 2>&1; echo mem-rc=$?",
            MEMORY_KEY,
        );

        assert!(
            printed.contains("maps-rc=")
                && !printed.contains("maps-rc=0")
                && !printed.contains("mem-rc=0"),
            "a sandboxed tool read the agent's memory: {printed}"
        );
        assert!(std::fs::read_to_string(format!("/proc/{}/maps", run.pid())).is_err());
        assert!(std::fs::File::open(format!("/proc/{}/mem", run.pid()))
            .and_then(|mut file| {
                file.seek(SeekFrom::Start(0x400000))?;
                file.read(&mut [0u8; 8])
            })
            .is_err());
    }
}

// --- ending the agent by signal -------------------------------------------------------------------------------------

/// The host stops an agent with SIGTERM to its process group. A tool's commands are in groups of their own, so without
/// the agent's own handler they would outlive it. (SIGKILL cannot be handled, and is not tested: nothing can be done.)
#[test]
fn a_stop_signal_to_the_agent_ends_the_tool_process_it_started() {
    let dir = folder("hardening-term");
    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "bash",
            &json!({ "command": "sleep 7351" }).to_string(),
            "tool_use",
        ),
        a_text("never reached", "end_turn"),
    ]);
    let mut run = Run::start(Start {
        policy: Some(policy(&dir)),
        first_line: Some(preamble(&mock, KEY)),
        env: Vec::new(),
    });
    let session = run.open(&dir);

    run.request(
        "session/prompt",
        json!({ "sessionId": session, "prompt": [{ "type": "text", "text": "run it" }] }),
    );

    // Allow the command, then wait for it to be there.
    let until = Instant::now() + Duration::from_secs(20);

    while Instant::now() < until && !running("sleep 7351") {
        if let Some(frame) = run.frame(Duration::from_millis(100)) {
            if frame["method"] == "session/request_permission" {
                run.send(json!({
                    "id": frame["id"],
                    "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
                }));
            }
        }
    }

    assert!(running("sleep 7351"), "the control: the command started");

    // SAFETY: a signal to the agent's own pid, which this test started.
    assert_eq!(
        unsafe { libc::kill(run.pid() as libc::pid_t, libc::SIGTERM) },
        0
    );

    wait_for("the agent kept running after SIGTERM", || {
        run.child.try_wait().unwrap().is_some()
    });
    wait_for("a tool process outlived the agent's SIGTERM", || {
        !running("sleep 7351")
    });
}
