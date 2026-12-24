//! The calls of one reply run together (`NEORE_AGENT_ARMS=s4b`, `Config::parallel`): independent calls overlap up to four, calls
//! on one file run in the order written, a command runs alone, the questions to the person come one at a time in call order and
//! are judged after what a call depends on, no claim exists while a question is open, the results go back in the order of the
//! calls, and a cancel lets go. With the switch off the calls run one at a time, as ever.
//!
//! The overlap is shown with a probe tool (`common/probe.rs`) that says what it touches and waits on a gate, on company or on
//! other calls: no test here compares a clock. The real tools are tried in `agent_parallel_tools.rs`.
//! `cargo test --no-default-features --features agent --test agent_parallel`
#![cfg(all(feature = "agent", unix))]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/probe.rs"]
mod probe;
#[path = "common/wait.rs"]
mod wait;

use std::sync::Arc;

use acp_client::{stop_reason, Client};
use device_core::agent::{Config, OpenAi};
use model_mock::{a_text, limits, tool_results, Mock, Reply};
use probe::{
    answer, ask, call_of, none, probe_calls, probes, requests, results_of, run, start, Probe,
    ProbeTool,
};
use serde_json::{json, Value};
use wait::wait_for;

fn meet(count: u64) -> Value {
    json!({ "meet": count })
}

fn company(count: u64) -> Value {
    json!({ "company": count })
}

fn gate() -> Value {
    json!({ "wait": "gate" })
}

fn at(log: &[String], entry: &str) -> usize {
    log.iter()
        .position(|line| line == entry)
        .unwrap_or_else(|| panic!("{entry} not in {log:?}"))
}

/// The same several calls as a chat-completions stream.
fn an_openai_reply_of(calls: &[(String, &str, Value)]) -> Reply {
    let chunk = |delta: Value, finish: Value| {
        format!(
            "data: {}\n\n",
            json!({ "choices": [{ "delta": delta, "finish_reason": finish }] })
        )
    };
    let mut body = String::new();

    for (index, (id, name, args)) in calls.iter().enumerate() {
        body += &chunk(
            json!({ "tool_calls": [{ "index": index, "id": id, "type": "function", "function": { "name": name, "arguments": args.to_string() } }] }),
            Value::Null,
        );
    }

    body += &chunk(json!({}), json!("tool_calls"));
    body += "data: [DONE]\n\n";

    Reply::Sse(body)
}

/// Three calls that all wait until the three are live, and then end in the opposite order to the one they were written in.
fn three_that_end_backwards() -> Vec<(&'static str, Value)> {
    vec![
        ("free", json!({ "meet": 3, "after": [2, 3] })),
        ("free", json!({ "meet": 3, "after": [3] })),
        ("free", meet(3)),
    ]
}

// --- what overlaps ------------------------------------------------------------------------------------------------------

#[test]
fn independent_calls_run_together_and_the_results_keep_the_order_of_the_calls() {
    let (probe, mock) = run(true, probes(&three_that_end_backwards()));

    assert_eq!(probe.peak(), 3);
    // They ended the other way about; the results are in the order of the calls.
    let log = probe.log();

    assert!(at(&log, "3 ends") < at(&log, "2 ends") && at(&log, "2 ends") < at(&log, "1 ends"));
    assert_eq!(results_of(&mock), ["done 1", "done 2", "done 3"]);

    // Each result answers the call with its own id, in order: the pairing both providers need.
    let posts = mock.posts();
    let history = posts.last().unwrap()["messages"].as_array().unwrap();
    let ids = |message: &Value, key: &str| -> Vec<Value> {
        message["content"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|block| block.get(key).is_some())
            .map(|block| block[key].clone())
            .collect()
    };
    let uses = ids(&history[history.len() - 2], "id");
    let answers = ids(&history[history.len() - 1], "tool_use_id");

    assert_eq!(uses, [json!("t1"), json!("t2"), json!("t3")]);
    assert_eq!(answers, uses);
}

#[test]
fn a_chat_completions_model_gets_one_result_for_each_call_in_the_order_of_the_calls() {
    let probe = Arc::new(Probe::default());
    let mock = Mock::start(vec![
        an_openai_reply_of(&probe_calls(&three_that_end_backwards())),
        Reply::Sse(
            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n".into(),
        ),
    ]);
    let mut config = Config::new(vec![Arc::new(
        OpenAi::new(&mock.url, None, limits()).unwrap(),
    )]);

    config.tools = vec![Arc::new(ProbeTool(Arc::clone(&probe)))];
    config.parallel = true;

    let mut client = Client::start(config);
    let session = client.open();

    assert_eq!(stop_reason(&client.drive(&session, "go", true)), "end_turn");
    assert_eq!(probe.peak(), 3);

    let posts = mock.posts();
    let messages = posts.last().unwrap()["messages"].as_array().unwrap();
    let pairs: Vec<(Value, Value)> = messages
        .iter()
        .filter(|message| message["role"] == "tool")
        .map(|message| (message["tool_call_id"].clone(), message["content"].clone()))
        .collect();

    assert_eq!(
        pairs,
        [
            (json!("t1"), json!("done 1")),
            (json!("t2"), json!("done 2")),
            (json!("t3"), json!("done 3"))
        ]
    );
}

#[test]
fn calls_on_one_path_run_one_at_a_time_in_the_order_written() {
    // Each waits for company that a correct agent never gives it.
    let (probe, _) = run(
        true,
        probes(&[
            ("write:a", company(2)),
            ("write:a", company(2)),
            ("write:a", company(2)),
        ]),
    );

    assert_eq!(probe.peak(), 1);
    assert_eq!(
        probe.log(),
        ["1 starts", "1 ends", "2 starts", "2 ends", "3 starts", "3 ends"]
    );
}

#[test]
fn two_checklists_run_one_after_the_other_and_a_checklist_overlaps_anything_else_and_holds_no_file()
{
    // Two checklists never overlap; a checklist and a call that holds a file or none do.
    let (probe, _) = run(true, probes(&[("plan", company(2)), ("plan", company(2))]));

    assert_eq!(probe.peak(), 1);
    assert_eq!(probe.log(), ["1 starts", "1 ends", "2 starts", "2 ends"]);

    let (probe, _) = run(
        true,
        probes(&[
            ("plan", company(3)),
            ("write:a", company(3)),
            ("free", company(3)),
        ]),
    );

    assert_eq!(probe.peak(), 3);

    // A question about a call is open while a checklist runs: it holds no file.
    let (mut client, session, probe, _) = start(
        true,
        vec![
            probes(&[("plan", gate()), ("free", ask())]),
            a_text("finished", "end_turn"),
        ],
    );
    let id = client.prompt(&session, "go");

    wait_for("the question", || !requests(&client).is_empty());

    assert!(
        probe.has("1 starts") && !probe.has("1 ends"),
        "{:?}",
        probe.log()
    );

    probe.open_gate();
    answer(&client, &requests(&client)[0], true);

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
}

#[test]
fn writes_to_other_files_go_alongside() {
    let (probe, _) = run(true, probes(&[("write:a", meet(2)), ("write:b", meet(2))]));

    assert_eq!(probe.peak(), 2);
}

#[test]
fn a_read_waits_for_the_write_before_it_and_a_command_runs_alone() {
    let (probe, mock) = run(
        true,
        probes(&[
            ("write:a", company(2)),
            ("read:a", none()),
            ("scan", none()),
            ("exclusive", company(2)),
            ("scan", none()),
        ]),
    );
    let log = probe.log();

    assert!(at(&log, "1 ends") < at(&log, "2 starts"), "{log:?}");
    // The command is alone: nothing runs when it starts, and nothing starts before it ends.
    let alongside = probe.alongside.lock().unwrap().clone();

    assert!(alongside.contains(&(4, 1)), "{alongside:?}");
    assert!(at(&log, "4 ends") < at(&log, "5 starts"), "{log:?}");
    assert!(
        at(&log, "2 ends") < at(&log, "4 starts") && at(&log, "3 ends") < at(&log, "4 starts"),
        "{log:?}"
    );
    assert_eq!(results_of(&mock).len(), 5);
}

#[test]
fn no_more_than_four_run_at_once() {
    // The first four meet (so four do run together), then each looks for a fifth, which the bound never allows.
    let first_four = json!({ "meet": 4, "company": 5 });
    let mut how = vec![("free", first_four); 4];

    how.extend(vec![("free", none()); 3]);

    let (probe, mock) = run(true, probes(&how));

    assert_eq!(probe.peak(), 4);
    assert_eq!(results_of(&mock).len(), 7);
}

#[test]
fn with_the_switch_off_the_calls_run_one_at_a_time_in_order() {
    let (probe, mock) = run(false, probes(&vec![("free", company(2)); 3]));

    assert_eq!(probe.peak(), 1);
    assert_eq!(
        probe.log(),
        ["1 starts", "1 ends", "2 starts", "2 ends", "3 starts", "3 ends"]
    );
    assert_eq!(results_of(&mock), ["done 1", "done 2", "done 3"]);
}

#[test]
fn a_reply_of_one_call_takes_the_old_path_and_never_asks_what_it_touches() {
    let (probe, mock) = run(true, probes(&[("write:a", none())]));

    assert_eq!(results_of(&mock), ["done 1"]);
    assert_eq!(
        probe.footprints.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "a call that is alone in its reply is not scheduled"
    );
}

// --- the questions ------------------------------------------------------------------------------------------------------

#[test]
fn the_person_is_asked_one_question_at_a_time_in_the_order_of_the_calls_with_the_switch_on_or_off()
{
    for parallel in [false, true] {
        let (mut client, session, _, _) = start(
            parallel,
            vec![
                probes(&[("free", ask()), ("write:a", ask()), ("free", ask())]),
                a_text("finished", "end_turn"),
            ],
        );
        let id = client.prompt(&session, "go");

        for position in 0..3 {
            wait_for("the next question", || requests(&client).len() > position);
            answer(&client, &requests(&client)[position], true);
        }

        assert_eq!(stop_reason(&client.response(id)), "end_turn");

        // In the order of the calls, and each call was approved (shown as running) before the next was asked: two questions were
        // never open at once.
        let frames = client.frames();
        let asked: Vec<String> = requests(&client).iter().map(call_of).collect();
        let place = |wanted: &dyn Fn(&Value) -> bool| frames.iter().position(wanted).unwrap();

        assert_eq!(asked, ["t1", "t2", "t3"], "parallel: {parallel}");

        for (earlier, later) in [("t1", "t2"), ("t2", "t3")] {
            let approved = place(&|frame| {
                frame["params"]["update"]["toolCallId"] == earlier
                    && frame["params"]["update"]["status"] == "in_progress"
            });
            let next = place(&|frame| {
                frame["method"] == "session/request_permission"
                    && frame["params"]["toolCall"]["toolCallId"] == later
            });

            assert!(
                approved < next,
                "{later} was asked before {earlier} was answered (parallel: {parallel})"
            );
        }
    }
}

#[test]
fn no_question_is_open_while_a_call_it_depends_on_is_still_running() {
    // The second call writes the file the first is still writing: it is shown and asked only when the first has finished, so the
    // question is about the files as they are then. The first waits for company that never comes, then ends.
    let (mut client, session, probe, _) = start(
        true,
        vec![
            probes(&[("write:a", company(2)), ("write:a", ask())]),
            a_text("finished", "end_turn"),
        ],
    );
    let id = client.prompt(&session, "go");

    wait_for("the question", || !requests(&client).is_empty());

    assert!(
        probe.has("1 ends"),
        "asked while the first call held the file: {:?}",
        probe.log()
    );

    answer(&client, &requests(&client)[0], true);

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
}

#[test]
fn no_question_is_open_while_any_call_holds_a_file_even_one_the_question_does_not_touch() {
    let (mut client, session, probe, _) = start(
        true,
        vec![
            probes(&[("write:b", company(2)), ("free", ask())]),
            a_text("finished", "end_turn"),
        ],
    );
    let id = client.prompt(&session, "go");

    wait_for("the question", || !requests(&client).is_empty());

    assert!(
        probe.has("1 ends"),
        "asked while a call held a file: {:?}",
        probe.log()
    );

    answer(&client, &requests(&client)[0], true);

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
}

#[test]
fn a_call_that_holds_no_file_runs_while_the_person_decides() {
    // The first call holds no file and waits on the gate; the question about the second is open while it runs, and its end is
    // shown and its result kept though it arrived during the question.
    let (mut client, session, probe, mock) = start(
        true,
        vec![
            probes(&[("free", gate()), ("free", ask())]),
            a_text("finished", "end_turn"),
        ],
    );
    let id = client.prompt(&session, "go");

    wait_for("the question", || !requests(&client).is_empty());

    assert!(probe.has("1 starts"), "{:?}", probe.log());
    assert!(
        !probe.has("1 ends"),
        "the question waited for a call that holds no file: {:?}",
        probe.log()
    );

    probe.open_gate();
    wait_for("the first call to end during the question", || {
        probe.has("1 ends")
    });
    answer(&client, &requests(&client)[0], true);

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(
        tool_results(&mock),
        [("done 1".to_owned(), false), ("done 2".to_owned(), false)]
    );
}

#[test]
fn a_declined_call_and_a_failed_call_strand_no_other() {
    let (mut client, session, _, mock) = start(
        true,
        vec![
            probes(&[
                ("free", ask()),
                ("free", json!({ "fail": true })),
                ("free", none()),
            ]),
            a_text("finished", "end_turn"),
        ],
    );
    let id = client.prompt(&session, "go");

    wait_for("the question", || !requests(&client).is_empty());
    answer(&client, &requests(&client)[0], false);

    assert_eq!(stop_reason(&client.response(id)), "end_turn");

    let results = tool_results(&mock);

    assert_eq!(results.len(), 3);
    assert!(
        results[0].1 && results[0].0.contains("declined"),
        "{results:?}"
    );
    assert_eq!(results[1], ("failed 2".to_owned(), true));
    assert_eq!(results[2], ("done 3".to_owned(), false));
}

#[test]
fn a_call_the_person_declined_holds_no_file_and_a_later_call_on_it_goes() {
    let (mut client, session, _, mock) = start(
        true,
        vec![
            probes(&[("write:a", ask()), ("write:a", none())]),
            a_text("finished", "end_turn"),
        ],
    );
    let id = client.prompt(&session, "go");

    wait_for("the question", || !requests(&client).is_empty());
    answer(&client, &requests(&client)[0], false);

    assert_eq!(stop_reason(&client.response(id)), "end_turn");

    let results = tool_results(&mock);

    assert!(
        results[0].1 && results[0].0.contains("declined"),
        "{results:?}"
    );
    assert_eq!(results[1], ("done 2".to_owned(), false));
}

// --- a cancel -----------------------------------------------------------------------------------------------------------------

#[test]
fn a_cancel_ends_the_running_and_the_waiting_call_answers_every_call_and_leaves_no_claim_behind() {
    // The gate is never opened: the calls end because the cancel reaches them.
    let (mut client, session, probe, mock) = start(
        true,
        vec![
            probes(&[("free", gate()), ("write:a", gate()), ("write:a", none())]),
            probes(&[("write:a", none())]),
            a_text("finished", "end_turn"),
        ],
    );
    let id = client.prompt(&session, "go");

    wait_for("two calls to run", || probe.log().len() >= 2);
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    assert_eq!(stop_reason(&client.response(id)), "cancelled");

    // The next prompt's own write on the same path goes at once.
    let next = client.drive(&session, "again", true);

    assert_eq!(stop_reason(&next), "end_turn");

    // The model's next look at the history has an answer for each of the three calls, in order.
    let posts = mock.posts();
    let answered: Vec<(Value, Value)> = posts[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["content"].as_array().cloned().unwrap_or_default())
        .filter(|block| block["type"] == "tool_result")
        .map(|block| (block["tool_use_id"].clone(), block["content"].clone()))
        .collect();

    assert_eq!(
        answered,
        [
            (json!("t1"), json!("cancelled before it finished")),
            (json!("t2"), json!("cancelled before it finished")),
            (json!("t3"), json!("cancelled before it ran"))
        ]
    );
    wait_for("the calls to end", || {
        probe.live.load(std::sync::atomic::Ordering::SeqCst) == 0
    });
    assert!(
        !probe.has("3 starts"),
        "the call that was waiting ran: {:?}",
        probe.log()
    );
}

#[test]
fn a_cancel_while_the_person_is_being_asked_answers_every_call() {
    let (mut client, session, probe, mock) = start(
        true,
        vec![
            probes(&[("free", ask()), ("free", none())]),
            a_text("finished", "end_turn"),
        ],
    );
    let id = client.prompt(&session, "go");

    wait_for("the question", || !requests(&client).is_empty());
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    assert_eq!(stop_reason(&client.response(id)), "cancelled");
    assert!(probe.log().is_empty(), "{:?}", probe.log());

    client.drive(&session, "again", true);

    assert_eq!(
        tool_results(&mock),
        [
            ("cancelled before it finished".to_owned(), true),
            ("cancelled before it ran".to_owned(), true)
        ]
    );
}
