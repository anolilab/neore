//! `process`, the first-party agent's background commands (`NEORE_AGENT_ARMS=s4b`): off unless switched on, confined exactly as
//! `bash` is, read in parts with nothing read twice or lost, owned by one session, bounded, and ended with the turn's cancel and
//! with the agent.
//!
//! These run real commands through `sh`, so they are Unix tests; Windows is type-checked only (`docs/agents/device-core.md`).
//! `cargo test --no-default-features --features agent --test agent_process`
#![cfg(all(feature = "agent", unix))]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;
#[path = "common/wait.rs"]
mod wait;

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};

use acp_client::{error_text, stop_reason, Client};
use device_core::agent::{Arms, Ctx, Scrubber, Toolkit};
use model_mock::{a_text, a_tool, Mock, Reply};
use serde_json::{json, Value};
use toolkit::{agent, ctx, folder, ok, policy, refused, tool};
use wait::wait_for;

fn armed(root: &Path) -> Arc<Toolkit> {
    with_scrubber(root, Scrubber::default())
}

fn with_scrubber(root: &Path, scrubber: Scrubber) -> Arc<Toolkit> {
    Toolkit::with_arms(
        policy(root).resolve(),
        scrubber,
        Arms {
            s4b: true,
            ..Arms::default()
        },
    )
}

fn process(kit: &Arc<Toolkit>, ctx: &Ctx, input: Value) -> Result<String, String> {
    tool(kit, "process").run(ctx, input, &AtomicBool::new(false))
}

fn start(kit: &Arc<Toolkit>, dir: &Path, command: &str) -> String {
    let started = ok(process(
        kit,
        &ctx(dir),
        json!({ "action": "start", "command": command }),
    ));

    started
        .split_whitespace()
        .find(|word| {
            word.starts_with('p') && word[1..].chars().all(|c| c.is_ascii_digit()) && word.len() > 1
        })
        .unwrap_or_else(|| panic!("no id in {started}"))
        .to_owned()
}

fn read(kit: &Arc<Toolkit>, dir: &Path, id: &str, extra: Value) -> String {
    let mut input = json!({ "action": "read", "id": id });

    for (key, value) in extra.as_object().into_iter().flatten() {
        input[key] = value.clone();
    }

    ok(process(kit, &ctx(dir), input))
}

/// The text of a read, without its first line (the status) and its last (what to do next).
fn body(read: &str) -> String {
    let lines: Vec<&str> = read.lines().collect();

    lines[1..lines.len() - 1]
        .iter()
        .map(|line| format!("{line}\n"))
        .collect()
}

/// How many bytes the process has written that no read has returned yet (`list` reads nothing and moves nothing).
fn unread(kit: &Arc<Toolkit>, dir: &Path, id: &str) -> u64 {
    let listed = ok(process(kit, &ctx(dir), json!({ "action": "list" })));

    listed
        .lines()
        .find(|line| line.starts_with(&format!("{id}:")))
        .and_then(|line| line.split("; ").nth(1))
        .and_then(|part| part.strip_suffix(" bytes unread"))
        .and_then(|count| count.parse().ok())
        .unwrap_or_else(|| panic!("no count in {listed}"))
}

fn alive(pid: &str) -> bool {
    std::process::Command::new("kill")
        .args(["-0", pid])
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// The number the process printed first (`sleep 300 & echo $!; wait`), once it has printed it.
fn child_pid(kit: &Arc<Toolkit>, dir: &Path, id: &str) -> String {
    let mut pid = String::new();

    wait_for("the child's pid", || {
        pid = body(&read(kit, dir, id, json!({ "offset": 0 })))
            .trim()
            .to_owned();

        !pid.is_empty()
    });

    pid
}

/// A session other than the one `ctx` names.
fn session_of(dir: &Path, name: &str) -> Ctx {
    Ctx {
        session: name.into(),
        ..ctx(dir)
    }
}

// --- the arm ----------------------------------------------------------------------------------------------------------

#[test]
fn without_the_arm_there_is_no_process_tool_and_the_default_list_is_the_five() {
    let dir = folder("process-off");
    let kit = Toolkit::new(policy(&dir).resolve(), Scrubber::default());
    let names: Vec<String> = kit.tools().iter().map(|tool| tool.spec().name).collect();

    assert_eq!(names.len(), 5, "{names:?}");
    assert!(!names.iter().any(|name| name == "process"));
}

// --- start, read, stop -------------------------------------------------------------------------------------------------

#[test]
fn a_started_process_is_read_in_parts_and_nothing_is_read_twice_or_missed() {
    let dir = folder("process-parts");
    let kit = armed(&dir);
    let id = start(
        &kit,
        &dir,
        "i=1; while [ $i -le 2000 ]; do echo line-$i; i=$((i+1)); done; sleep 30",
    );

    wait_for("the output", || unread(&kit, &dir, &id) >= 18_893);

    let mut seen = String::new();

    // Small reads with no offset: each starts where the one before ended.
    for _ in 0..200 {
        let part = read(&kit, &dir, &id, json!({ "max_bytes": 500 }));

        assert!(part.len() < 900, "a read is bounded: {} bytes", part.len());

        seen.push_str(&body(&part));

        if part.contains("[no more output yet") {
            break;
        }
    }

    let expected: String = (1..=2000).map(|n| format!("line-{n}\n")).collect();

    assert_eq!(seen, expected, "every line once, in order");

    // A named offset reads the same bytes again.
    let again = read(&kit, &dir, &id, json!({ "offset": 0, "max_bytes": 20 }));

    assert!(body(&again).starts_with("line-1\nline-2\n"), "{again}");
    assert!(again.contains("read again with offset"), "{again}");

    kit.shutdown();
}

#[test]
fn an_offset_that_fell_off_the_kept_tail_says_how_much_was_lost() {
    let dir = folder("process-lost");
    let kit = armed(&dir);
    // About 2.6 MB: more than the 1 MiB the process keeps.
    let id = start(&kit, &dir, "seq 1 400000; sleep 30");

    wait_for("the output", || unread(&kit, &dir, &id) == 2_688_895);

    let read = read(&kit, &dir, &id, json!({ "offset": 0, "max_bytes": 100 }));

    assert!(
        read.contains("bytes before offset 0 were dropped"),
        "{read}"
    );
    assert!(
        !read.starts_with("process p1 is running: bytes 0.."),
        "{read}"
    );

    kit.shutdown();
}

#[test]
fn a_process_that_ends_is_reported_on_the_next_result_once_and_stop_says_how_it_ended() {
    let dir = folder("process-ends");
    let kit = armed(&dir);
    let id = start(&kit, &dir, "echo done; exit 3");

    wait_for("the end", || {
        ok(process(&kit, &ctx(&dir), json!({ "action": "list" }))).contains("exited with code 3")
    });

    // The list above already carried the note; the next call does not repeat it.
    let next = ok(tool(&kit, "list").run(&ctx(&dir), json!({}), &AtomicBool::new(false)));

    assert!(!next.contains("process p1"), "{next}");

    let finished = read(&kit, &dir, &id, json!({}));

    assert!(
        finished.contains("exited with code 3") && finished.contains("done"),
        "{finished}"
    );
    assert!(
        finished.contains("all of its output was read"),
        "{finished}"
    );

    let stopped = ok(process(
        &kit,
        &ctx(&dir),
        json!({ "action": "stop", "id": id }),
    ));

    assert!(stopped.contains("exited with code 3"), "{stopped}");

    kit.shutdown();
}

#[test]
fn the_end_of_a_process_is_told_on_the_result_of_any_other_call_once() {
    let dir = folder("process-note");
    let kit = armed(&dir);

    start(&kit, &dir, "echo hi");
    wait_for("the end", || {
        let result = ok(tool(&kit, "list").run(&ctx(&dir), json!({}), &AtomicBool::new(false)));

        result.contains("[process p1 exited with code 0; 3 bytes of its output are unread]")
    });

    let again = ok(tool(&kit, "list").run(&ctx(&dir), json!({}), &AtomicBool::new(false)));

    assert!(!again.contains("process p1"), "{again}");

    kit.shutdown();
}

#[test]
fn stop_ends_the_process_and_what_it_started() {
    let dir = folder("process-stop");
    let kit = armed(&dir);
    let id = start(&kit, &dir, "sleep 300 & echo $!; wait");
    let pid = child_pid(&kit, &dir, &id);

    assert!(alive(&pid));

    let stopped = ok(process(
        &kit,
        &ctx(&dir),
        json!({ "action": "stop", "id": id }),
    ));

    assert!(
        stopped.starts_with("stopped p1") && stopped.contains("ended by SIG"),
        "{stopped}"
    );
    wait_for("the child to end", || !alive(&pid));

    kit.shutdown();
}

// --- ownership and bounds ----------------------------------------------------------------------------------------------

#[test]
fn a_process_belongs_to_the_session_that_started_it() {
    let dir = folder("process-session");
    let kit = armed(&dir);
    let id = start(&kit, &dir, "sleep 300");
    let other = Ctx {
        session: "s2".into(),
        ..ctx(&dir)
    };

    for action in ["read", "stop"] {
        let error = refused(process(&kit, &other, json!({ "action": action, "id": id })));

        assert!(error.contains("no process p1 in this session"), "{error}");
    }

    assert_eq!(
        ok(process(&kit, &other, json!({ "action": "list" }))),
        "no processes"
    );
    assert!(ok(process(&kit, &ctx(&dir), json!({ "action": "list" }))).contains("p1"));

    kit.shutdown();
}

#[test]
fn a_session_keeps_eight_processes_and_a_stopped_one_makes_room_once_it_was_told() {
    let dir = folder("process-bound");
    let kit = armed(&dir);

    for _ in 0..8 {
        start(&kit, &dir, "sleep 300");
    }

    let error = refused(process(
        &kit,
        &ctx(&dir),
        json!({ "action": "start", "command": "sleep 300" }),
    ));

    assert!(
        error.contains("this session already keeps 8 processes"),
        "{error}"
    );

    // Another session has its own eight.
    ok(process(
        &kit,
        &session_of(&dir, "s2"),
        json!({ "action": "start", "command": "sleep 300" }),
    ));

    // A failed start lets nothing go: stop one, and it is told, but a start that is refused for the plan leaves it in place.
    ok(process(
        &kit,
        &ctx(&dir),
        json!({ "action": "stop", "id": "p3" }),
    ));
    refused(process(&kit, &ctx(&dir), json!({ "action": "start" })));
    assert!(ok(process(&kit, &ctx(&dir), json!({ "action": "list" }))).contains("p3:"));

    // The next start that fits lets it go.
    assert!(ok(process(
        &kit,
        &ctx(&dir),
        json!({ "action": "start", "command": "sleep 300" })
    ))
    .contains("p10"));
    assert!(!ok(process(&kit, &ctx(&dir), json!({ "action": "list" }))).contains("p3:"));

    kit.shutdown();
}

#[test]
fn the_agent_keeps_sixteen_in_all_and_says_other_sessions_hold_the_slots() {
    let dir = folder("process-ceiling");
    let kit = armed(&dir);
    let start_in = |name: &str| {
        process(
            &kit,
            &session_of(&dir, name),
            json!({ "action": "start", "command": "sleep 300" }),
        )
    };

    for _ in 0..8 {
        ok(start_in("s1"));
        ok(start_in("s2"));
    }

    let error = refused(start_in("s3"));

    assert!(error.contains("other sessions hold the slots"), "{error}");

    kit.shutdown();
}

#[test]
fn a_process_ends_at_its_lifetime() {
    let dir = folder("process-lifetime");
    let kit = armed(&dir);
    let started = ok(process(
        &kit,
        &ctx(&dir),
        json!({ "action": "start", "command": "sleep 300", "timeout": 1 }),
    ));

    assert!(started.contains("after 1 s"), "{started}");

    wait_for("the lifetime", || {
        ok(process(&kit, &ctx(&dir), json!({ "action": "list" })))
            .contains("reached its lifetime of 1 s and was ended")
    });

    kit.shutdown();
}

// --- cancel and the end of the agent ------------------------------------------------------------------------------------

#[test]
fn a_cancel_ends_every_process_and_what_it_started_and_a_start_whose_turn_is_already_cancelled_runs_nothing(
) {
    let dir = folder("process-cancel");
    let kit = armed(&dir);
    let id = start(&kit, &dir, "sleep 300 & echo $!; wait");
    let pid = child_pid(&kit, &dir, &id);

    assert!(alive(&pid));

    tool(&kit, "process").cancel_session(&ctx(&dir).session);
    wait_for("the child to end", || !alive(&pid));

    assert_eq!(
        ok(process(&kit, &ctx(&dir), json!({ "action": "list" }))),
        "no processes"
    );

    // A start whose turn is already cancelled runs nothing.
    let flagged = AtomicBool::new(true);
    let error = refused(tool(&kit, "process").run(
        &ctx(&dir),
        json!({ "action": "start", "command": "sleep 300" }),
        &flagged,
    ));

    assert_eq!(error, "cancelled");

    kit.shutdown();
}

#[test]
fn a_cancel_of_one_session_ends_its_processes_and_leaves_every_other_sessions_running() {
    let dir = folder("process-cancel-scope");
    let kit = armed(&dir);
    let (mine, other) = (
        ctx(&dir),
        Ctx {
            session: "s2".into(),
            ..ctx(&dir)
        },
    );
    // The length of the sleep tells the two apart in the process list.
    let started = |ctx: &Ctx, seconds: u32| {
        ok(process(
            &kit,
            ctx,
            json!({ "action": "start", "command": format!("sleep {seconds}") }),
        ))
    };

    started(&mine, 7361);
    started(&other, 7362);
    wait_for("both to run", || {
        wait::running("sleep 7361") && wait::running("sleep 7362")
    });

    tool(&kit, "process").cancel_session("s2");

    wait_for("the cancelled session's process to end", || {
        !wait::running("sleep 7362")
    });
    assert!(
        wait::running("sleep 7361"),
        "another session's process was ended"
    );
    assert_eq!(
        ok(process(&kit, &other, json!({ "action": "list" }))),
        "no processes"
    );
    assert!(ok(process(&kit, &mine, json!({ "action": "list" }))).contains("p1"));

    tool(&kit, "process").cancel_session("s1");
    wait_for("the first session's process to end", || {
        !wait::running("sleep 7361")
    });

    kit.shutdown();
}

#[test]
fn the_end_of_the_agent_ends_every_process_before_it_returns() {
    let dir = folder("process-shutdown");
    let kit = armed(&dir);
    // The shell's own number: it is the process the end of the agent has to wait for.
    let id = start(&kit, &dir, "echo $$; sleep 300");
    let pid = child_pid(&kit, &dir, &id);

    assert!(alive(&pid));

    kit.shutdown();

    assert!(
        !alive(&pid),
        "the agent's end returned with the shell still there"
    );
}

// --- confinement ---------------------------------------------------------------------------------------------------------

/// The tools on a computer that has no sandbox, as the person left "Require sandbox" or turned it off.
fn without_a_sandbox(root: &Path, allow_unsandboxed: bool) -> Arc<Toolkit> {
    let mut policy = policy(root);

    policy.shell.allow_unsandboxed = allow_unsandboxed;

    let mut resolved = policy.resolve().unwrap();

    resolved.confinement.pretend_no_sandbox = true;

    Toolkit::with_arms(
        Ok(resolved),
        Scrubber::default(),
        Arms {
            s4b: true,
            ..Arms::default()
        },
    )
}

#[test]
fn with_no_sandbox_a_process_refuses_unless_the_person_allowed_it_and_then_runs_cleared() {
    let dir = folder("process-nosandbox");
    let refuses = without_a_sandbox(&dir, false);
    let error = refused(process(
        &refuses,
        &ctx(&dir),
        json!({ "action": "start", "command": "echo hi" }),
    ));

    assert!(error.contains("must run sandboxed"), "{error}");

    std::env::set_var("NEORE_PROCESS_TEST_VALUE", "visible");

    let runs = without_a_sandbox(&dir, true);
    let id = start(&runs, &dir, "echo [${NEORE_PROCESS_TEST_VALUE-unset}]");

    wait_for("the output", || {
        read(&runs, &dir, &id, json!({ "offset": 0 })).contains("[unset]")
    });

    runs.shutdown();
}

#[test]
fn a_process_is_asked_about_as_a_command_is_and_reading_it_is_not() {
    let dir = folder("process-permission");
    let kit = armed(&dir);
    let process = tool(&kit, "process");

    assert!(process.needs_permission(&ctx(&dir), &json!({ "action": "start", "command": "ls" })));

    for action in ["read", "stop", "list"] {
        assert!(!process.needs_permission(&ctx(&dir), &json!({ "action": action, "id": "p1" })));
    }

    assert_eq!(process.kind(), "execute");
    assert!(process
        .title(&json!({ "action": "start", "command": "npm run dev\nnot shown" }))
        .contains("npm run dev"));

    // Plan mode starts nothing.
    let planning = Ctx {
        read_only: true,
        ..ctx(&dir)
    };
    let error = refused(process.run(
        &planning,
        json!({ "action": "start", "command": "ls" }),
        &AtomicBool::new(false),
    ));

    assert!(error.contains("plan mode"), "{error}");
}

// --- secrets ----------------------------------------------------------------------------------------------------------------

const SECRET: &str = "SECRETVALUE-abcdefghij";

#[test]
fn a_key_is_never_shown_in_part_whichever_way_the_output_is_cut() {
    let dir = folder("process-scrub");
    let kit = with_scrubber(&dir, Scrubber::new([SECRET.to_owned()]));

    // Cut by size: 40 characters, a space, then the key, and a window that ends inside the key.
    let id = start(
        &kit,
        &dir,
        &format!("printf '{} {SECRET} end\\n'; sleep 30", "A".repeat(40)),
    );

    wait_for("the output", || unread(&kit, &dir, &id) == 68);

    let first = read(&kit, &dir, &id, json!({ "offset": 0, "max_bytes": 50 }));
    let second = read(&kit, &dir, &id, json!({}));

    for part in [&first, &second] {
        assert!(
            !part.contains("SECRETVALUE") && !part.contains("abcdefghij"),
            "{part}"
        );
    }

    assert!(
        first.contains("bytes 0..41 "),
        "the cut moved before the key: {first}"
    );
    assert!(second.contains("[secret removed]"), "{second}");

    kit.shutdown();

    // Cut by time: a key written in two parts is not shown until its line is complete.
    let kit = with_scrubber(&dir, Scrubber::new([SECRET.to_owned()]));
    let id = start(
        &kit,
        &dir,
        "printf 'x SECRETVALUE-abc'; while [ ! -e go ]; do sleep 0.05; done; printf 'defghij y\\n'; sleep 30",
    );

    wait_for("the first write", || unread(&kit, &dir, &id) == 17);

    let early = read(&kit, &dir, &id, json!({ "offset": 0 }));

    assert!(
        !early.contains("SECRETVALUE") && !early.contains("x S"),
        "an unfinished line is held: {early}"
    );

    std::fs::write(dir.join("go"), "").unwrap();
    wait_for("the line", || unread(&kit, &dir, &id) == 25);

    let late = read(&kit, &dir, &id, json!({ "offset": 0 }));

    assert!(
        late.contains("x [secret removed] y") && !late.contains("abcdef"),
        "{late}"
    );

    kit.shutdown();
}

#[test]
fn a_read_that_starts_inside_a_key_or_at_the_front_of_a_dropped_tail_shows_none_of_it() {
    let dir = folder("process-scrub-start");
    let kit = with_scrubber(&dir, Scrubber::new([SECRET.to_owned()]));
    let id = start(
        &kit,
        &dir,
        &format!("printf 'before {SECRET} after\\n'; sleep 30"),
    );

    wait_for("the output", || unread(&kit, &dir, &id) == 36);

    // The key starts at byte 7; offsets inside it, from the first byte after its start to its last.
    for offset in 8..29 {
        let part = read(&kit, &dir, &id, json!({ "offset": offset }));

        assert!(
            !part.contains("abcdefghij") && !part.contains("ALUE-") && !part.contains("-abc"),
            "offset {offset}: {part}"
        );
    }

    // After the key, the text goes on as it was.
    assert!(read(&kit, &dir, &id, json!({ "offset": 29 })).contains("after"));
    kit.shutdown();

    // The kept tail starts inside the key: 100 bytes, the key, then padding so that exactly 106 bytes are dropped.
    let kit = with_scrubber(&dir, Scrubber::new([SECRET.to_owned()]));
    let id = start(
        &kit,
        &dir,
        &format!(
            "head -c 100 /dev/zero | tr '\\0' A; printf '{SECRET}'; head -c 1048560 /dev/zero | tr '\\0' B; sleep 30"
        ),
    );

    wait_for("the output", || unread(&kit, &dir, &id) == 1_048_682);

    let tail = read(&kit, &dir, &id, json!({ "offset": 0, "max_bytes": 40 }));

    assert!(
        tail.contains("106 bytes before offset 0 were dropped"),
        "{tail}"
    );
    assert!(
        !tail.contains("abcdefghij") && !tail.contains("ALUE"),
        "{tail}"
    );
    assert!(tail.contains("[secret removed]"), "{tail}");

    kit.shutdown();
}

#[test]
fn the_start_of_a_key_at_the_end_of_a_long_unfinished_line_waits_for_the_rest() {
    let dir = folder("process-scrub-long");
    let kit = with_scrubber(&dir, Scrubber::new([SECRET.to_owned()]));
    let id = start(
        &kit,
        &dir,
        "head -c 200 /dev/zero | tr '\\0' A; printf ' SECRETVALUE-ab'; while [ ! -e go2 ]; do sleep 0.05; done; printf 'cdefghij\\n'; sleep 30",
    );

    wait_for("the first write", || unread(&kit, &dir, &id) == 215);

    // The line is longer than a key and not finished: all of it is shown but the start of the key.
    let early = read(&kit, &dir, &id, json!({ "offset": 0, "max_bytes": 1000 }));

    assert!(early.contains("bytes 0..201 of 215"), "{early}");
    assert!(
        !early.contains("SECRETVALUE") && !early.contains("-ab"),
        "{early}"
    );

    std::fs::write(dir.join("go2"), "").unwrap();
    wait_for("the end of the line", || unread(&kit, &dir, &id) == 23);

    let late = read(&kit, &dir, &id, json!({}));

    assert!(
        late.contains("[secret removed]") && !late.contains("abcdefghij"),
        "{late}"
    );

    kit.shutdown();
}

#[test]
fn a_cut_by_size_inside_an_unfinished_line_does_not_show_the_start_of_a_key() {
    let dir = folder("process-scrub-size");
    let kit = with_scrubber(&dir, Scrubber::new([SECRET.to_owned()]));
    // 40 characters, a space, and 14 bytes of the key: a window of 45 bytes would end inside them.
    let id = start(
        &kit,
        &dir,
        &format!("printf '{} SECRETVALUE-ab'; sleep 30", "A".repeat(40)),
    );

    wait_for("the output", || unread(&kit, &dir, &id) == 55);

    let part = read(&kit, &dir, &id, json!({ "offset": 0, "max_bytes": 45 }));

    assert!(part.contains("bytes 0..41 of 55"), "{part}");
    assert!(!part.contains("SECR"), "{part}");

    kit.shutdown();
}

#[test]
fn output_with_carriage_returns_is_shown_with_plain_line_ends() {
    let dir = folder("process-crlf");
    let kit = armed(&dir);
    let id = start(&kit, &dir, "printf 'a\\r\\nb\\r\\n'; sleep 30");

    wait_for("the output", || unread(&kit, &dir, &id) == 6);

    let part = read(&kit, &dir, &id, json!({ "offset": 0 }));

    assert_eq!(body(&part), "a\nb\n", "{part:?}");
    assert!(
        part.contains("bytes 0..6 of 6"),
        "offsets count the bytes written: {part}"
    );

    kit.shutdown();
}

#[test]
fn a_process_that_exited_by_itself_is_never_reported_as_ended_by_its_lifetime() {
    let dir = folder("process-lifetime-exit");
    let kit = armed(&dir);

    let started = Instant::now();

    ok(process(
        &kit,
        &ctx(&dir),
        json!({ "action": "start", "command": "echo x; exit 3", "timeout": 1 }),
    ));
    // Asked after its lifetime has passed: the clock is no reason to say it ended by it.
    wait_for("the lifetime to pass", || {
        started.elapsed() > Duration::from_millis(1200)
    });

    let listed = ok(process(&kit, &ctx(&dir), json!({ "action": "list" })));

    assert!(
        listed.contains("exited with code 3") && !listed.contains("lifetime"),
        "{listed}"
    );
    assert!(read(&kit, &dir, "p1", json!({})).contains("exited with code 3"));

    kit.shutdown();
}

#[test]
fn a_start_that_a_cancel_overtakes_after_its_check_is_ended_and_not_kept() {
    let dir = folder("process-cancel-race");
    let kit = armed(&dir);
    let process_tool = tool(&kit, "process");
    let marker = dir.join("ran");
    let started = Instant::now();
    // The cancel comes between the start's cancel check and the spawn, which nothing in the start can see: only the epoch of the
    // owner it took notices.
    let cancel = Arc::clone(&process_tool);
    let session = ctx(&dir).session;
    let result = device_core::shell::with_spawn_gate(
        move || {
            cancel.cancel_session(&session);

            Ok(())
        },
        || {
            process_tool.run(
                &ctx(&dir),
                json!({ "action": "start", "command": "sleep 1; touch ran" }),
                &AtomicBool::new(false),
            )
        },
    );

    assert_eq!(refused(result), "cancelled");
    assert_eq!(
        ok(process(&kit, &ctx(&dir), json!({ "action": "list" }))),
        "no processes"
    );

    // The command would have written the marker after one second.
    wait_for("its second to pass", || {
        started.elapsed() > Duration::from_millis(1800)
    });
    assert!(!marker.exists(), "the process was left running");

    // Nothing is left for the end of the agent to find: it is already ended.
    kit.shutdown();

    kit.shutdown();
}

#[test]
fn a_read_just_past_the_front_of_a_dropped_tail_shows_none_of_a_key() {
    let dir = folder("process-scrub-front");
    let kit = with_scrubber(&dir, Scrubber::new([SECRET.to_owned()]));
    // 100 bytes, the key, padding: 106 bytes are dropped, so the tail starts six bytes into the key.
    let id = start(
        &kit,
        &dir,
        &format!(
            "head -c 100 /dev/zero | tr '\\0' A; printf '{SECRET}'; head -c 1048560 /dev/zero | tr '\\0' B; sleep 30"
        ),
    );

    wait_for("the output", || unread(&kit, &dir, &id) == 1_048_682);

    // At the front, just past it, a few bytes in, and the last byte of the key.
    for offset in [106, 107, 110, 121] {
        let part = read(
            &kit,
            &dir,
            &id,
            json!({ "offset": offset, "max_bytes": 60 }),
        );

        assert!(
            !part.contains("VALUE")
                && !part.contains("ALUE")
                && !part.contains("abcdefghij")
                && !part.contains("hij"),
            "offset {offset}: {part}"
        );
        assert!(
            part.contains("[secret removed]BBBB"),
            "offset {offset}: {part}"
        );
    }

    // After the key the output is as it was.
    let after = read(&kit, &dir, &id, json!({ "offset": 122, "max_bytes": 60 }));

    assert!(
        !after.contains("[secret removed]") && after.contains("BBBB"),
        "{after}"
    );

    kit.shutdown();
}

#[test]
fn skipping_the_rest_of_one_key_does_not_show_the_start_of_the_next_at_the_cut() {
    let dir = folder("process-scrub-two");
    let kit = with_scrubber(&dir, Scrubber::new([SECRET.to_owned()]));
    // 30 bytes, a key, 40 bytes, the key again. A read from inside the first key skips the rest of it, shows 45 bytes, and the
    // second key begins five bytes before that cut and ends well past what a window of the size asked for would hold.
    let id = start(
        &kit,
        &dir,
        &format!(
            "head -c 30 /dev/zero | tr '\\0' A; printf '{SECRET}'; head -c 40 /dev/zero | tr '\\0' B; printf '{SECRET} end\\n'; sleep 30"
        ),
    );

    wait_for("the output", || unread(&kit, &dir, &id) == 119);

    let part = read(&kit, &dir, &id, json!({ "offset": 40, "max_bytes": 45 }));

    assert!(
        !part.contains("SECR") && !part.contains("abcdefghij"),
        "{part}"
    );
    assert!(part.contains("[secret removed]BBBB"), "{part}");

    kit.shutdown();
}

#[test]
fn output_held_back_while_it_arrives_says_so_and_is_not_offered_as_more_to_read_now() {
    let dir = folder("process-held");
    let kit = with_scrubber(&dir, Scrubber::new([SECRET.to_owned()]));
    let id = start(&kit, &dir, "printf 'line\\nSECRETVALUE-ab'; sleep 30");

    wait_for("the output", || unread(&kit, &dir, &id) == 19);

    let part = read(&kit, &dir, &id, json!({ "offset": 0 }));

    assert!(part.contains("output may still be arriving"), "{part}");
    assert!(!part.contains("read again with offset"), "{part}");
    kit.shutdown();

    // The same for a character cut at the end of what is written.
    let kit = armed(&dir);
    let id = start(&kit, &dir, "printf 'a\\303'; sleep 30");

    wait_for("the output", || unread(&kit, &dir, &id) == 2);

    let part = read(&kit, &dir, &id, json!({ "offset": 0 }));

    assert_eq!(body(&part), "a\n", "{part}");
    assert!(part.contains("output may still be arriving"), "{part}");
    kit.shutdown();
}

#[test]
fn a_command_of_two_lines_is_shown_as_the_first_and_says_there_are_two_as_bash_does() {
    let dir = folder("process-title");
    let kit = armed(&dir);

    for (name, input) in [
        (
            "process",
            json!({ "action": "start", "command": "cd x\nnpm run dev" }),
        ),
        ("bash", json!({ "command": "cd x\nnpm run dev" })),
    ] {
        let title = tool(&kit, name).title(&input);

        assert!(title.contains("cd x (2 lines)"), "{title}");
    }
}

// --- the end of the agent, and a cancel with no turn --------------------------------------------------------------------

#[test]
fn a_session_cancel_while_no_turn_runs_ends_the_processes_of_that_session_only() {
    let dir = folder("process-idle-cancel");
    let kit = armed(&dir);
    let args = json!({ "action": "start", "command": "sleep 300" }).to_string();
    let mock = Mock::start(vec![
        a_tool("t1", "process", &args, "tool_use"),
        a_text("started", "end_turn"),
    ]);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());

    assert_eq!(stop_reason(&client.drive(&session, "go", true)), "end_turn");

    let here = session_of(&dir, &session);
    let other = session_of(&dir, "another");

    ok(process(
        &kit,
        &other,
        json!({ "action": "start", "command": "sleep 300" }),
    ));
    assert!(ok(process(&kit, &here, json!({ "action": "list" }))).contains("p1"));

    // No turn runs: the cancel names the session, and its process goes.
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));
    wait_for("the process to end", || {
        ok(process(&kit, &here, json!({ "action": "list" }))) == "no processes"
    });

    assert!(ok(process(&kit, &other, json!({ "action": "list" }))).contains("p2"));
    kit.shutdown();
}

/// What the lifeline test starts as the agent: it keeps a background process, says so, and waits to be killed. Run only by that
/// test, which names the folder.
#[test]
#[ignore = "the parent that the lifeline test kills"]
fn stand_in_for_the_agent() {
    let Ok(dir) = std::env::var("NEORE_STAND_IN_DIR") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let kit = armed(&dir);

    start(&kit, &dir, "sleep 300 & echo $! > child; wait");
    std::fs::write(dir.join("ready"), "").unwrap();

    loop {
        std::thread::park();
    }
}

#[test]
fn a_background_process_ends_when_the_agent_is_killed_and_no_handler_runs() {
    let dir = folder("process-lifeline");
    let mut parent = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--ignored",
            "--exact",
            "stand_in_for_the_agent",
            "--nocapture",
        ])
        .env("NEORE_STAND_IN_DIR", &*dir)
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    // Whatever happens, the child does not outlive this test.
    struct Cleanup(PathBuf);

    impl Drop for Cleanup {
        fn drop(&mut self) {
            if let Ok(pid) = std::fs::read_to_string(&self.0) {
                let _ = std::process::Command::new("kill")
                    .args(["-9", pid.trim()])
                    .status();
            }
        }
    }

    let _cleanup = Cleanup(dir.join("child"));
    let mut pid = String::new();

    wait_for("the stand-in's process", || {
        pid = std::fs::read_to_string(dir.join("child"))
            .unwrap_or_default()
            .trim()
            .to_owned();

        dir.join("ready").exists() && !pid.is_empty()
    });

    assert!(alive(&pid));

    // SIGKILL: no handler, no destructor, nothing of the agent's own runs.
    parent.kill().unwrap();
    parent.wait().unwrap();

    wait_for("the process to end with the agent", || !alive(&pid));
}

// --- the person's view: `neore/processes` and `neore/stopProcess` ------------------------------------------------------------

/// The handshake, and the answer's `result`.
fn handshake(client: &mut Client) -> Value {
    let init = client.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    client.response(init)["result"].clone()
}

/// A further session in the folder, the handshake already done.
fn open_session(client: &mut Client, dir: &Path) -> String {
    let new = client.request(
        "session/new",
        json!({ "cwd": dir.to_string_lossy(), "mcpServers": [] }),
    );
    let answer = client.response(new);

    answer["result"]["sessionId"]
        .as_str()
        .unwrap_or_else(|| panic!("no session: {answer}"))
        .to_owned()
}

/// What the agent answers to `method`: the whole frame.
fn ask(client: &mut Client, method: &str, params: Value) -> Value {
    let id = client.request(method, params);

    client.response(id)
}

fn processes_of(client: &mut Client, session: &str) -> Vec<Value> {
    let answer = ask(client, "neore/processes", json!({ "sessionId": session }));

    answer["result"]["processes"]
        .as_array()
        .unwrap_or_else(|| panic!("no list: {answer}"))
        .clone()
}

fn state_of(client: &mut Client, session: &str, id: &str) -> Value {
    processes_of(client, session)
        .into_iter()
        .find(|process| process["id"] == id)
        .unwrap_or_else(|| panic!("no {id} in the list"))
}

/// An agent over a mock that is never asked for a model, with the `s4b` arm on: its toolkit, client and one session.
fn listening(
    dir: &Path,
    kit_scrub: Scrubber,
    agent_scrub: Scrubber,
) -> (Arc<Toolkit>, Client, String, Mock) {
    let kit = with_scrubber(dir, kit_scrub);
    let mock = Mock::start(vec![]);
    let mut client = Client::start(agent(&mock, &kit, agent_scrub));

    assert_eq!(handshake(&mut client)["_meta"]["neore/processes"], true);

    let session = open_session(&mut client, dir);

    (kit, client, session, mock)
}

#[test]
fn with_the_arm_off_both_requests_answer_as_an_unknown_method_and_the_handshake_says_nothing() {
    let dir = folder("process-ui-off");
    let kit = Toolkit::new(policy(&dir).resolve(), Scrubber::default());
    let mock = Mock::start(vec![]);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let init = handshake(&mut client);

    assert!(init.get("_meta").is_none(), "{init}");

    let session = open_session(&mut client, &dir);
    let unknown = ask(
        &mut client,
        "neore/nothing",
        json!({ "sessionId": session }),
    );
    let list = ask(
        &mut client,
        "neore/processes",
        json!({ "sessionId": session }),
    );
    let stop = ask(
        &mut client,
        "neore/stopProcess",
        json!({ "sessionId": session, "id": "p1" }),
    );

    assert_eq!(unknown["error"]["code"], -32601);
    assert_eq!(list["error"], unknown["error"], "{list}");
    assert_eq!(stop["error"], unknown["error"], "{stop}");
    kit.shutdown();
}

#[test]
fn the_person_sees_the_processes_of_the_session_with_their_state_and_runtime() {
    let dir = folder("process-ui-list");
    let (kit, mut client, session, _mock) =
        listening(&dir, Scrubber::default(), Scrubber::default());
    let here = session_of(&dir, &session);

    assert_eq!(processes_of(&mut client, &session), Vec::<Value>::new());

    ok(process(
        &kit,
        &here,
        json!({ "action": "start", "command": "echo hello; sleep 300" }),
    ));
    ok(process(
        &kit,
        &here,
        json!({ "action": "start", "command": "exit 3" }),
    ));
    wait_for("the end of p2 and the output of p1", || {
        state_of(&mut client, &session, "p2")["state"] == "exited"
            && state_of(&mut client, &session, "p1")["outputBytes"] == 6
    });

    let first = state_of(&mut client, &session, "p1");
    let second = state_of(&mut client, &session, "p2");

    assert_eq!(first["state"], "running");
    assert_eq!(first["command"], "echo hello; sleep 300");
    assert!(first["startedAt"].as_u64().unwrap() > 1_600_000_000_000);
    assert_eq!(second["state"], "exited");
    assert_eq!(second["exitCode"], 3);

    // The runtime of one that ended stops growing; that of one that runs does not.
    let frozen = second["runtimeMs"].as_u64().unwrap();
    let growing = first["runtimeMs"].as_u64().unwrap();

    std::thread::sleep(Duration::from_millis(150));

    assert_eq!(state_of(&mut client, &session, "p2")["runtimeMs"], frozen);
    assert!(
        state_of(&mut client, &session, "p1")["runtimeMs"]
            .as_u64()
            .unwrap()
            > growing
    );
    kit.shutdown();
}

#[test]
fn a_stop_the_person_asks_for_ends_the_process_and_what_it_started_and_the_model_hears_of_it_once()
{
    let dir = folder("process-ui-stop");
    let (kit, mut client, session, _mock) =
        listening(&dir, Scrubber::default(), Scrubber::default());
    let here = session_of(&dir, &session);

    ok(process(
        &kit,
        &here,
        json!({ "action": "start", "command": "sleep 300 & echo $!; wait" }),
    ));

    let mut pid = String::new();

    wait_for("the child's pid", || {
        pid = body(&ok(process(
            &kit,
            &here,
            json!({ "action": "read", "id": "p1", "offset": 0 }),
        )))
        .trim()
        .to_owned();

        !pid.is_empty()
    });

    assert!(alive(&pid));

    let answer = ask(
        &mut client,
        "neore/stopProcess",
        json!({ "sessionId": session, "id": "p1" }),
    );

    assert_eq!(answer["result"]["process"]["id"], "p1", "{answer}");
    assert_eq!(answer["result"]["process"]["state"], "stopped", "{answer}");
    wait_for("what it started to end", || !alive(&pid));
    assert_eq!(state_of(&mut client, &session, "p1")["state"], "stopped");

    // The model is told once, on the result of its next call, and it is told the person did it.
    let next = ok(tool(&kit, "list").run(&here, json!({}), &AtomicBool::new(false)));

    assert!(
        next.contains("[process p1 was stopped by the person;"),
        "{next}"
    );

    let again = ok(tool(&kit, "list").run(&here, json!({}), &AtomicBool::new(false)));

    assert!(!again.contains("process p1"), "{again}");

    let read = ok(process(
        &kit,
        &here,
        json!({ "action": "read", "id": "p1" }),
    ));

    assert!(read.contains("was stopped by the person"), "{read}");
    kit.shutdown();
}

#[test]
fn a_process_the_model_stopped_shows_as_stopped_too_and_one_that_ran_out_of_time_as_timed_out() {
    let dir = folder("process-ui-states");
    let (kit, mut client, session, _mock) =
        listening(&dir, Scrubber::default(), Scrubber::default());
    let here = session_of(&dir, &session);

    ok(process(
        &kit,
        &here,
        json!({ "action": "start", "command": "sleep 300" }),
    ));
    ok(process(
        &kit,
        &here,
        json!({ "action": "start", "command": "sleep 300", "timeout": 1 }),
    ));
    ok(process(
        &kit,
        &here,
        json!({ "action": "stop", "id": "p1" }),
    ));

    assert_eq!(state_of(&mut client, &session, "p1")["state"], "stopped");
    wait_for("the lifetime to pass", || {
        state_of(&mut client, &session, "p2")["state"] == "timedOut"
    });
    kit.shutdown();
}

#[test]
fn another_sessions_process_is_refused_and_left_running() {
    let dir = folder("process-ui-owner");
    let (kit, mut client, session, _mock) =
        listening(&dir, Scrubber::default(), Scrubber::default());
    let other = open_session(&mut client, &dir);

    ok(process(
        &kit,
        &session_of(&dir, &session),
        json!({ "action": "start", "command": "sleep 300" }),
    ));

    // The other session neither lists it nor stops it, and is told what it is told of an id that was never there.
    assert_eq!(processes_of(&mut client, &other), Vec::<Value>::new());

    let refused = ask(
        &mut client,
        "neore/stopProcess",
        json!({ "sessionId": other, "id": "p1" }),
    );

    assert_eq!(refused["error"]["code"], -32602, "{refused}");
    assert!(
        error_text(&refused).contains("no process p1 in this session"),
        "{refused}"
    );
    assert_eq!(state_of(&mut client, &session, "p1")["state"], "running");

    // An unknown session, a missing id and an id that is not one are the right error, and none stops anything.
    let nobody = ask(
        &mut client,
        "neore/processes",
        json!({ "sessionId": "nobody" }),
    );
    let nobody_stop = ask(
        &mut client,
        "neore/stopProcess",
        json!({ "sessionId": "nobody", "id": "p1" }),
    );
    let no_id = ask(
        &mut client,
        "neore/stopProcess",
        json!({ "sessionId": session }),
    );
    let bad_id = ask(
        &mut client,
        "neore/stopProcess",
        json!({ "sessionId": session, "id": "rm -rf" }),
    );

    for answer in [&nobody, &nobody_stop] {
        assert_eq!(answer["error"]["code"], -32602, "{answer}");
        assert_eq!(error_text(answer), "unknown session");
    }

    for answer in [&no_id, &bad_id] {
        assert_eq!(answer["error"]["code"], -32602, "{answer}");
    }

    assert_eq!(state_of(&mut client, &session, "p1")["state"], "running");
    kit.shutdown();
}

const PLANTED: &str = "sk-test-planted-key-0123456789";

#[test]
fn a_secret_in_the_command_line_is_scrubbed_in_the_list_and_in_the_answer_to_a_stop() {
    let dir = folder("process-ui-scrub");

    // The key is held by the tool's scrubber alone, and again by the agent's alone: each layer is enough by itself.
    for (kit_scrub, agent_scrub) in [
        (Scrubber::new([PLANTED.to_owned()]), Scrubber::default()),
        (Scrubber::default(), Scrubber::new([PLANTED.to_owned()])),
    ] {
        let (kit, mut client, session, _mock) = listening(&dir, kit_scrub, agent_scrub);

        ok(process(
            &kit,
            &session_of(&dir, &session),
            json!({ "action": "start", "command": format!("echo {PLANTED}; sleep 300") }),
        ));

        let listed = ask(
            &mut client,
            "neore/processes",
            json!({ "sessionId": session }),
        );
        let stopped = ask(
            &mut client,
            "neore/stopProcess",
            json!({ "sessionId": session, "id": "p1" }),
        );

        for answer in [&listed, &stopped] {
            assert!(!answer.to_string().contains(PLANTED), "{answer}");
            assert!(answer.to_string().contains("secret removed"), "{answer}");
        }

        kit.shutdown();
    }
}

#[test]
fn a_secret_that_straddles_the_end_of_the_shown_line_is_not_left_half_shown() {
    let dir = folder("process-ui-straddle");
    let (kit, mut client, session, _mock) = listening(
        &dir,
        Scrubber::new([PLANTED.to_owned()]),
        Scrubber::default(),
    );
    // The line is cut at 80 characters, and the key starts at 70.
    let command = format!("echo {} {PLANTED}; sleep 300", "x".repeat(64));

    assert_eq!(command.find(PLANTED), Some(70));
    ok(process(
        &kit,
        &session_of(&dir, &session),
        json!({ "action": "start", "command": command }),
    ));

    let shown = state_of(&mut client, &session, "p1")["command"]
        .as_str()
        .unwrap()
        .to_owned();
    let model = ok(process(
        &kit,
        &session_of(&dir, &session),
        json!({ "action": "list" }),
    ));

    assert!(!shown.contains(&PLANTED[..8]), "{shown}");
    assert!(!model.contains(&PLANTED[..8]), "{model}");
    kit.shutdown();
}

#[test]
fn the_bytes_shown_are_the_bytes_held_not_everything_the_process_wrote() {
    let dir = folder("process-ui-held");
    let (kit, mut client, session, _mock) =
        listening(&dir, Scrubber::default(), Scrubber::default());

    // 1,300,000 bytes written; the agent keeps the last 1 MiB (1,048,576) of them.
    ok(process(
        &kit,
        &session_of(&dir, &session),
        json!({ "action": "start", "command": "head -c 1300000 /dev/zero | tr '\\0' a; sleep 300" }),
    ));
    wait_for("the tail to fill", || {
        state_of(&mut client, &session, "p1")["outputBytes"] == 1_048_576
    });
    kit.shutdown();
}

#[test]
fn a_stop_asked_for_during_a_turn_is_answered_while_the_turn_still_waits_for_its_model() {
    let dir = folder("process-ui-midturn");
    let kit = with_scrubber(&dir, Scrubber::default());
    // The model takes the request and never answers: the turn waits for it.
    let mock = Mock::start(vec![Reply::Silent]);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));

    handshake(&mut client);

    let session = open_session(&mut client, &dir);

    ok(process(
        &kit,
        &session_of(&dir, &session),
        json!({ "action": "start", "command": "sleep 300" }),
    ));

    let prompt = client.prompt(&session, "go");

    wait_for("the model to be asked", || !mock.posts().is_empty());

    let stopped = ask(
        &mut client,
        "neore/stopProcess",
        json!({ "sessionId": session, "id": "p1" }),
    );

    assert_eq!(
        stopped["result"]["process"]["state"], "stopped",
        "{stopped}"
    );
    assert_eq!(state_of(&mut client, &session, "p1")["state"], "stopped");

    // The turn was not touched by it: the prompt is not answered until it is cancelled.
    assert!(
        !client
            .frames()
            .iter()
            .any(|frame| frame["id"] == json!(prompt) && frame.get("method").is_none()),
        "the prompt was answered"
    );

    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));
    assert_eq!(stop_reason(&client.response(prompt)), "cancelled");
    kit.shutdown();
}
