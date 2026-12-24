//! The `neore-host agent` binary over standard input and output, against a scripted model.
//!
//! `cargo test --no-default-features --features agent --test agent_binary`
#![cfg(feature = "agent")]

#[path = "common/acp_binary.rs"]
mod acp_binary;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;

use std::path::Path;
use std::process::Command;
#[cfg(unix)]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(unix)]
use std::sync::Arc;
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

use acp_binary::{Run, Start};
use model_mock::{a_text, Mock, Reply, KEY};
use serde_json::{json, Value};

/// A start whose policy approves a folder that is not the one the tests open (its tools stay off for them) and has the
/// model's key and address in its environment.
fn start(mock_url: &str) -> Run {
    Run::start(Start {
        policy: Some(json!({ "roots": [std::env::temp_dir()], "dataDir": null })),
        env: vec![
            ("ANTHROPIC_API_KEY", KEY.to_owned()),
            ("ANTHROPIC_BASE_URL", mock_url.to_owned()),
        ],
        ..Start::default()
    })
}

#[test]
fn the_binary_speaks_acp_on_stdout_and_nothing_else() {
    let mock = Mock::start(vec![a_text("Hi from the binary", "end_turn")]);
    let mut run = start(&mock.url);
    let session = run.open(Path::new("/work"));
    let answer = run.prompt(&session, "say hi");

    assert_eq!(answer["result"]["stopReason"], "end_turn");
    assert!(run.seen.iter().all(|frame| frame["jsonrpc"] == "2.0"));
    assert!(run
        .seen
        .iter()
        .any(|frame| frame["params"]["update"]["content"]["text"] == "Hi from the binary"));

    // The input ends: the agent ends, and everything it wrote to standard output was a frame.
    let status = run.close_and_wait(Duration::from_secs(10));

    assert!(status.is_some_and(|status| status.success()));

    let (out, _) = run.finish();

    for line in out.lines() {
        assert!(
            serde_json::from_str::<Value>(line).is_ok_and(|frame| frame["jsonrpc"] == "2.0"),
            "standard output held something that is not a frame: {line:?}"
        );
    }
}

#[test]
fn a_base_url_with_a_login_stops_the_start_without_printing_it() {
    let policy = json!({ "roots": [std::env::temp_dir()], "dataDir": null }).to_string();
    let output = Command::new(env!("CARGO_BIN_EXE_neore-host"))
        .args(["agent", "--policy", &policy])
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

/// The loop guard is the starter's switch: `NEORE_AGENT_ARMS=s6` ends a turn that makes the same refused call five times
/// (no policy, so every tool refuses alike), and without it the same model goes on to its answer.
#[test]
fn the_loop_guard_is_on_only_when_the_starter_names_the_arm() {
    for (arms, stopped) in [(Some("s6"), true), (None, false)] {
        let mut replies: Vec<Reply> = (0..5)
            .map(|n| {
                model_mock::a_tool(
                    &format!("t{n}"),
                    "read_file",
                    r#"{"path":"a.txt"}"#,
                    "tool_use",
                )
            })
            .collect();

        replies.push(a_text("giving up", "end_turn"));

        let mock = Mock::start(replies);
        let mut env = vec![
            ("ANTHROPIC_API_KEY", KEY.to_owned()),
            ("ANTHROPIC_BASE_URL", mock.url.clone()),
        ];

        if let Some(arms) = arms {
            env.push(("NEORE_AGENT_ARMS", arms.to_owned()));
        }

        // A start names its folder (a bare one is refused); the call below fails the same way every time, which is what the guard reads.
        let root = device_core::test_dir::TestDir::new("loop-guard-binary").canonical();
        let mut run = Run::start(Start {
            env,
            policy: Some(json!({ "dataDir": null, "roots": [root.path()] })),
            ..Start::default()
        });
        let session = run.open(Path::new("/work"));
        let answer = run.prompt(&session, "read it");

        assert_eq!(answer["result"]["stopReason"], "end_turn");
        assert_eq!(
            answer["result"]["_meta"]["neore/turnFailed"]["reason"],
            if stopped { json!("loop") } else { Value::Null },
            "arms {arms:?}"
        );
        assert_eq!(mock.posts().len(), if stopped { 5 } else { 6 });
    }
}

/// The text of the system prompt of a request to the Anthropic API, whether it is a string or a list of blocks.
fn system_text(request: &Value) -> String {
    match &request["system"] {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| block["text"].as_str())
            .collect(),
        _ => String::new(),
    }
}

/// The closing check is the starter's switch: `NEORE_AGENT_ARMS=s7` adds one paragraph to the system prompt, and without it
/// the prompt is what it always was.
#[test]
fn the_closing_check_paragraph_is_in_the_prompt_only_when_the_starter_names_the_arm() {
    let mut prompts = Vec::new();

    for arms in [None, Some("s7")] {
        let mock = Mock::start(vec![a_text("done", "end_turn")]);
        let mut env = vec![
            ("ANTHROPIC_API_KEY", KEY.to_owned()),
            ("ANTHROPIC_BASE_URL", mock.url.clone()),
        ];

        if let Some(arms) = arms {
            env.push(("NEORE_AGENT_ARMS", arms.to_owned()));
        }

        let mut run = Run::start(Start {
            env,
            policy: Some(json!({ "roots": [std::env::temp_dir()], "dataDir": null })),
            ..Start::default()
        });
        let session = run.open(Path::new("/work"));

        run.prompt(&session, "say hi");
        prompts.push(system_text(&mock.posts()[0]));
    }

    assert!(!prompts[0].contains("Before you finish"), "{}", prompts[0]);
    assert!(prompts[1].contains("Before you finish, read the task again"));
    assert!(prompts[1].len() > prompts[0].len());
}

/// How many times the assumption check's message is in a request's conversation.
fn nudges(request: &Value) -> usize {
    request["messages"]
        .to_string()
        .matches("list in one sentence each every assumption")
        .count()
}

/// One prompt against the scripted model: the answer and every request the agent made, with `arms` named or not.
fn prompt_with_arms(arms: Option<&str>, replies: Vec<Reply>) -> (Value, Vec<Value>) {
    let mock = Mock::start(replies);
    let mut env = vec![
        ("ANTHROPIC_API_KEY", KEY.to_owned()),
        ("ANTHROPIC_BASE_URL", mock.url.clone()),
    ];

    if let Some(arms) = arms {
        env.push(("NEORE_AGENT_ARMS", arms.to_owned()));
    }

    let root = device_core::test_dir::TestDir::new("assumption-check").canonical();
    let mut run = Run::start(Start {
        env,
        policy: Some(json!({ "dataDir": null, "roots": [root.path()] })),
        ..Start::default()
    });
    let session = run.open(root.path());
    let answer = run.prompt(&session, "write a.txt");

    (answer, mock.posts())
}

fn a_write() -> Reply {
    model_mock::a_tool(
        "w1",
        "write_file",
        r#"{"path":"a.txt","content":"x"}"#,
        "tool_use",
    )
}

/// The assumption check is the starter's switch and an experiment: with `s8` a turn that changed files is sent one message
/// before it may end, once; with no change, a refused change, a read only, a reply cut off, or the arm off, nothing is added.
#[test]
fn the_assumption_check_is_sent_once_after_a_change_and_only_when_the_starter_names_the_arm() {
    // A change, then the model's answer: one more request that carries the message last, then the end.
    let (answer, posts) = prompt_with_arms(
        Some("s8"),
        vec![
            a_write(),
            a_text("done", "end_turn"),
            a_text("checked", "end_turn"),
        ],
    );

    assert_eq!(answer["result"]["stopReason"], "end_turn");
    assert_eq!(posts.len(), 3);
    assert_eq!(
        posts.iter().map(nudges).collect::<Vec<_>>(),
        [0, 0, 1],
        "the first request has none, and the message comes once, after the answer"
    );

    let last = posts[2]["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();

    assert_eq!(last["role"], "user");
    assert!(last
        .to_string()
        .contains("check each one once against the task statement"));

    // It never loops: a model that changes more after the message, and answers again, is not sent it twice.
    let (answer, posts) = prompt_with_arms(
        Some("s8"),
        vec![
            a_write(),
            a_text("done", "end_turn"),
            model_mock::a_tool(
                "w2",
                "write_file",
                r#"{"path":"b.txt","content":"y"}"#,
                "tool_use",
            ),
            a_text("fixed", "end_turn"),
        ],
    );

    assert_eq!(answer["result"]["stopReason"], "end_turn");
    assert_eq!(posts.len(), 4);
    assert_eq!(posts.iter().map(nudges).collect::<Vec<_>>(), [0, 0, 1, 1]);

    // A command may have written, so it counts as a change (the shell is `bash`, or `powershell` where there is no `sh`).
    #[cfg(unix)]
    {
        let (_, posts) = prompt_with_arms(
            Some("s8"),
            vec![
                model_mock::a_tool("c1", "bash", r#"{"command":"echo hi"}"#, "tool_use"),
                a_text("done", "end_turn"),
                a_text("checked", "end_turn"),
            ],
        );

        assert_eq!(posts.iter().map(nudges).collect::<Vec<_>>(), [0, 0, 1]);
    }

    // No change: nothing is added. A turn that only reads, one whose change was refused, and one cut off at the output limit.
    let none = |replies: Vec<Reply>| {
        let (_, posts) = prompt_with_arms(Some("s8"), replies);

        (posts.len(), posts.iter().map(nudges).sum::<usize>())
    };

    assert_eq!(none(vec![a_text("hi", "end_turn")]), (1, 0));
    assert_eq!(
        none(vec![
            model_mock::a_tool("l1", "list", "{}", "tool_use"),
            a_text("done", "end_turn")
        ]),
        (2, 0)
    );
    assert_eq!(
        none(vec![
            model_mock::a_tool(
                "w1",
                "write_file",
                r#"{"path":"../outside.txt","content":"x"}"#,
                "tool_use"
            ),
            a_text("refused", "end_turn")
        ]),
        (2, 0)
    );
    assert_eq!(none(vec![a_write(), a_text("cut", "max_tokens")]), (2, 0));

    // Off, the same change ends the turn as it always did.
    let (answer, posts) = prompt_with_arms(None, vec![a_write(), a_text("done", "end_turn")]);

    assert_eq!(answer["result"]["stopReason"], "end_turn");
    assert_eq!(posts.len(), 2);
    assert_eq!(posts.iter().map(nudges).sum::<usize>(), 0);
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
    let mut run = start(&mock.url);
    let pid = run.pid();
    let session = run.open(Path::new("/work"));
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
    let started = Instant::now();
    let answer = run.prompt(&session, "hi");

    done.store(true, Ordering::SeqCst);
    sampler.join().unwrap();
    run.child.kill().unwrap();

    assert!(answer["result"]["_meta"]["neore/turnFailed"].is_object());
    assert!(started.elapsed() < Duration::from_secs(30));
    assert!(
        peak.load(Ordering::SeqCst) < 256 * 1024,
        "the agent grew to {} MiB reading a line that never ended",
        peak.load(Ordering::SeqCst) / 1024
    );
}
