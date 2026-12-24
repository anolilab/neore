//! The loop guard (`s6`, a feature of the eval) at the layer of the turn: off unless switched on, a clean end with a whole
//! history, the calls that follow the stop in one reply, a count for each prompt, what the shell tool's typed outcome and an
//! unreadable call do. The rules of what counts as the same step are the unit tests of `agent/loop_guard.rs`.
//!
//! `cargo test --no-default-features --features agent --test agent_loop_guard`
#![cfg(feature = "agent")]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/test_tools.rs"]
mod test_tools;
#[cfg(unix)]
#[path = "common/toolkit.rs"]
mod toolkit;

use acp_client::{stop_reason, Client};
use device_core::agent::Config;
use model_mock::{a_text, a_tool, config, event, tool_results, Mock, Reply};
use serde_json::{json, Value};
use test_tools::{with_tool, Probe};

const THIRD: &str = "this is the third identical failing step; change approach";
const STOPPED: &str = "the turn was stopped here: repeating the same failing step";

fn guarded(mock: &Mock) -> Config {
    let mut config = config(mock);

    config.loop_guard = true;

    config
}

fn calls(count: usize, name: &str, args: impl Fn(usize) -> String) -> Vec<Reply> {
    (0..count)
        .map(|n| a_tool(&format!("t{n}"), name, &args(n), "tool_use"))
        .collect()
}

/// One reply that makes two calls.
fn two_calls(first: (&str, &str), second: (&str, &str)) -> Reply {
    let mut body = event(
        "message_start",
        json!({ "type": "message_start", "message": { "usage": { "input_tokens": 10 } } }),
    );

    for (index, (name, args)) in [first, second].into_iter().enumerate() {
        body += &event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": index, "content_block": { "type": "tool_use", "id": format!("pair{index}"), "name": name } }),
        );
        body += &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": index, "delta": { "type": "input_json_delta", "partial_json": args } }),
        );
        body += &event(
            "content_block_stop",
            json!({ "type": "content_block_stop", "index": index }),
        );
    }

    body += &event(
        "message_delta",
        json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 5 } }),
    );
    body += &event("message_stop", json!({ "type": "message_stop" }));

    Reply::Sse(body)
}

fn turn_failed_reason(answer: &Value) -> Option<&str> {
    answer["result"]["_meta"]["neore/turnFailed"]["reason"].as_str()
}

fn ran(probe: &Probe) -> usize {
    probe.ran.lock().unwrap().len()
}

/// The tool uses and the tool results of the newest request, as ids.
fn history(mock: &Mock) -> (Vec<String>, Vec<String>) {
    let posts = mock.posts();
    let blocks: Vec<Value> = posts.last().unwrap()["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["content"].as_array().cloned().unwrap_or_default())
        .collect();
    let ids = |kind: &str, key: &str| -> Vec<String> {
        blocks
            .iter()
            .filter(|block| block["type"] == kind)
            .map(|block| block[key].as_str().unwrap().to_owned())
            .collect()
    };

    (ids("tool_use", "id"), ids("tool_result", "tool_use_id"))
}

#[test]
fn the_third_identical_failing_step_is_warned_about_and_the_fifth_ends_the_turn_cleanly() {
    // A sixth reply, for the prompt after the stop: it must not be used by the first.
    let mut replies = calls(5, "fail", |_| "{}".into());

    replies.push(a_text("fresh", "end_turn"));

    let mock = Mock::start(replies);
    let mut config = guarded(&mock);
    let probe = with_tool(&mut config, "fail", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "fix it");
    let answer = client.response(id);

    // A normal stop reason, the session kept: the reason is in `_meta`, as for any turn that could not finish.
    assert_eq!(stop_reason(&answer), "end_turn");
    assert_eq!(turn_failed_reason(&answer), Some("loop"));
    assert!(answer.get("error").is_none());
    assert_eq!(ran(&probe), 5, "the fifth run is the last");
    assert_eq!(mock.posts().len(), 5, "no sixth model call");
    assert!(client.text().contains("repeating the same failing step"));

    // The fifth request carried the first four results: the third, and only the third, has the note.
    let results = tool_results(&mock);

    assert_eq!(results.len(), 4);
    assert_eq!(
        results
            .iter()
            .map(|(text, _)| text.contains(THIRD))
            .collect::<Vec<_>>(),
        [false, false, true, false]
    );
    assert!(results
        .iter()
        .all(|(text, is_error)| *is_error && text.starts_with("it failed: no such thing")));

    // The session goes on: the next prompt sees a history in which every call has its result, the last one saying why.
    let again = client.prompt(&session, "try something else");

    assert_eq!(stop_reason(&client.response(again)), "end_turn");
    assert!(client.text().ends_with("or how you want me to go on.fresh"));

    let (uses, answered) = history(&mock);

    assert_eq!(uses.len(), 5);
    assert_eq!(uses, answered);
    assert!(tool_results(&mock)
        .last()
        .unwrap()
        .0
        .ends_with(&format!("[{STOPPED}]")));
}

#[test]
fn with_no_arm_the_same_loop_runs_to_the_cap_and_no_result_is_touched() {
    let mock = Mock::start(calls(50, "fail", |_| "{}".into()));
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "fail", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "fix it");
    let answer = client.response(id);

    assert_eq!(stop_reason(&answer), "max_turn_requests");
    assert_eq!(turn_failed_reason(&answer), None);
    assert_eq!(ran(&probe), 50);
    assert_eq!(mock.posts().len(), 50);

    let results = tool_results(&mock);

    assert_eq!(results.len(), 49);
    assert!(results
        .iter()
        .all(|(text, is_error)| text == "it failed: no such thing" && *is_error));
    assert!(!client.text().contains("repeating the same failing step"));
}

#[test]
fn the_calls_of_the_same_reply_after_the_stop_get_a_result_and_do_not_run() {
    let mut replies = calls(4, "fail", |_| "{}".into());

    replies.push(two_calls(("fail", "{}"), ("echo", "{}")));
    replies.push(a_text("fresh", "end_turn"));

    let mock = Mock::start(replies);
    let mut config = guarded(&mock);
    let failing = with_tool(&mut config, "fail", false);
    let echo = with_tool(&mut config, "echo", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "fix it");

    assert_eq!(turn_failed_reason(&client.response(id)), Some("loop"));
    assert_eq!((ran(&failing), ran(&echo)), (5, 0));

    let again = client.prompt(&session, "go on");

    client.response(again);

    let (uses, answered) = history(&mock);

    assert_eq!(uses.len(), 6);
    assert_eq!(uses, answered);
    assert_eq!(
        tool_results(&mock).last().unwrap().0,
        "cancelled before it ran"
    );
}

#[test]
fn every_prompt_starts_its_own_count() {
    let mock = Mock::start(vec![
        a_tool("a1", "fail", "{}", "tool_use"),
        a_tool("a2", "fail", "{}", "tool_use"),
        a_text("one", "end_turn"),
        a_tool("b1", "fail", "{}", "tool_use"),
        a_tool("b2", "fail", "{}", "tool_use"),
        a_text("two", "end_turn"),
    ]);
    let mut config = guarded(&mock);
    let probe = with_tool(&mut config, "fail", false);
    let mut client = Client::start(config);
    let session = client.open();

    for text in ["first", "second"] {
        let id = client.prompt(&session, text);

        assert_eq!(turn_failed_reason(&client.response(id)), None);
    }

    assert_eq!(ran(&probe), 4);
    assert!(tool_results(&mock)
        .iter()
        .all(|(text, _)| !text.contains("change approach")));
}

/// A started agent over a real folder, its tools the real ones, the guard on; the shell tool asks first, and `drive` allows.
#[cfg(unix)]
fn shell_loop(name: &str, command: &str, rounds: usize) -> (Mock, Value) {
    let dir = toolkit::folder(name);
    let kit = toolkit::kit(&dir);
    let mut replies = calls(rounds, "bash", |_| {
        json!({ "command": command }).to_string()
    });

    replies.push(a_text("fresh", "end_turn"));

    let mock = Mock::start(replies);
    let mut config = toolkit::agent(&mock, &kit, device_core::agent::Scrubber::default());

    config.loop_guard = true;

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());
    let answer = client.drive(&session, "make it pass", true);

    (mock, answer)
}

/// The shell tool answers a command that failed as text, not as an error: the guard is told by a flag, not by the text.
#[cfg(unix)]
#[test]
fn a_command_that_fails_the_same_way_with_other_timings_is_a_loop() {
    let (mock, answer) = shell_loop(
        "loop-guard-timings",
        "echo \"FAILED after 0.$$ s\"; exit 3",
        8,
    );

    assert_eq!(turn_failed_reason(&answer), Some("loop"));
    assert_eq!(mock.posts().len(), 5);

    let results = tool_results(&mock);

    assert!(results
        .iter()
        .all(|(text, is_error)| text.starts_with("exit code 3\n") && !is_error));
    assert_eq!(
        results
            .iter()
            .map(|(text, _)| text.contains(THIRD))
            .collect::<Vec<_>>(),
        [false, false, true, false]
    );
}

#[cfg(unix)]
#[test]
fn a_command_that_succeeds_is_never_counted_whatever_it_prints() {
    let (mock, answer) = shell_loop("loop-guard-exit-zero", "echo \"exit code $?\"", 8);

    assert_eq!(turn_failed_reason(&answer), None);
    assert_eq!(mock.posts().len(), 9);
    assert!(tool_results(&mock)
        .iter()
        .all(|(text, _)| text == "exit code 0\n" && !text.contains("change approach")));
}

#[test]
fn the_same_arguments_in_another_order_are_one_step() {
    let mock = Mock::start(calls(8, "fail", |n| {
        if n % 2 == 0 {
            r#"{"which":"a","extra":1}"#
        } else {
            r#"{"extra":1,"which":"a"}"#
        }
        .to_owned()
    }));
    let mut config = guarded(&mock);
    let probe = with_tool(&mut config, "fail", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "fix it");

    assert_eq!(turn_failed_reason(&client.response(id)), Some("loop"));
    assert_eq!(ran(&probe), 5);
}

/// A reply cut off by the output limit makes a call that is never run; the model is told, and may send it again.
#[test]
fn calls_that_were_cut_off_are_told_apart_by_what_was_sent() {
    let cut_off = |n: usize, file: &str| {
        a_tool(
            &format!("c{n}"),
            "fail",
            &format!(r#"{{"path":"{file}","content":"x"#),
            "max_tokens",
        )
    };
    // Five different files, each cut off and sent again later: five steps. The same cut-off call five times: a loop.
    let mut replies: Vec<Reply> = ["a", "b", "c", "d", "e"]
        .iter()
        .enumerate()
        .map(|(n, file)| cut_off(n, file))
        .collect();

    replies.extend((5..10).map(|n| cut_off(n, "z")));
    replies.push(a_text("fresh", "end_turn"));

    let mock = Mock::start(replies);
    let mut config = guarded(&mock);
    let probe = with_tool(&mut config, "fail", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "write them");

    assert_eq!(turn_failed_reason(&client.response(id)), Some("loop"));
    assert_eq!(mock.posts().len(), 10);
    assert_eq!(ran(&probe), 0, "a call that was cut off is never run");
}
