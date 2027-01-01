//! Steering a running turn (`s11`, a feature of the eval): a message sent while a turn runs joins the conversation at the next
//! safe point, after every call of a reply has its result and before the next request, and the turn that cannot apply it hands
//! it back. Off, the method is one the agent does not have and a run is byte for byte what it was.
//!
//! `cargo test --no-default-features --features agent --test agent_steer`
#![cfg(feature = "agent")]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/test_tools.rs"]
mod test_tools;
#[path = "common/wait.rs"]
mod wait;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acp_client::{stop_reason, Client};
use device_core::agent::{Config, Ctx, Scrubber, Tool, ToolSpec};
use device_core::agent_sessions::{new_session_id, Folder};
use device_core::test_dir::TestDir;
use model_mock::{a_text, a_tool, config, Mock, Reply, KEY};
use serde_json::{json, Value};
use test_tools::with_tool;
use wait::wait_for;

/// A tool that says it runs and waits to be let go or cancelled, so a test can send a steer while a call runs.
struct Hold {
    permission: bool,
    entered: Arc<AtomicUsize>,
    released: Arc<AtomicBool>,
}

impl Tool for Hold {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "hold".into(),
            description: "waits".into(),
            schema: json!({ "type": "object" }),
        }
    }

    fn needs_permission(&self, _: &Ctx, _: &Value) -> bool {
        self.permission
    }

    fn run(&self, _: &Ctx, _: Value, cancel: &AtomicBool) -> Result<String, String> {
        self.entered.fetch_add(1, Ordering::SeqCst);

        while !self.released.load(Ordering::SeqCst) && !cancel.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(5));
        }

        Ok("opened".into())
    }
}

struct Gate {
    entered: Arc<AtomicUsize>,
    released: Arc<AtomicBool>,
}

impl Gate {
    fn running(&self) {
        wait_for("the tool runs", || self.entered.load(Ordering::SeqCst) > 0);
    }

    fn release(&self) {
        self.released.store(true, Ordering::SeqCst);
    }
}

fn hold(config: &mut Config, permission: bool) -> Gate {
    let gate = Gate {
        entered: Arc::default(),
        released: Arc::default(),
    };

    config.tools.push(Arc::new(Hold {
        permission,
        entered: Arc::clone(&gate.entered),
        released: Arc::clone(&gate.released),
    }));

    gate
}

fn steering(mock: &Mock) -> Config {
    let mut config = config(mock);

    config.steering = true;

    config
}

fn folder(name: &str) -> (TestDir, Folder) {
    let dir = TestDir::new(&format!("steer-{name}-{}", new_session_id()));
    let folder = Folder::at(dir.path().join("sessions"));

    (dir, folder)
}

fn saved(mock: &Mock, folder: &Folder) -> Config {
    let mut config = steering(mock);

    config.sessions = Some(folder.clone());

    config
}

fn steer(client: &mut Client, session: &str, id: &str, text: &str) -> u64 {
    client.request(
        "neore/steer",
        json!({ "sessionId": session, "steerId": id, "text": text }),
    )
}

/// Returns once the agent has read everything sent before it (it answers in order): a request for a method it does not have.
fn barrier(client: &mut Client) {
    let id = client.request("neore/barrier", json!({}));

    assert_eq!(client.response(id)["error"]["code"], -32601);
}

fn applied(answer: &Value) -> bool {
    answer["result"]["applied"]
        .as_bool()
        .unwrap_or_else(|| panic!("no verdict: {answer}"))
}

fn reason(answer: &Value) -> &str {
    answer["result"]["reason"].as_str().unwrap_or("")
}

/// The place of the frame that answers `id`, among all that were written.
fn place(client: &Client, id: u64) -> usize {
    client
        .frames()
        .iter()
        .position(|frame| frame["id"] == json!(id) && frame.get("method").is_none())
        .unwrap_or_else(|| panic!("no answer to {id}"))
}

/// What the model was sent in request `at`, as (role, text of each block).
fn sent(mock: &Mock, at: usize) -> Vec<(String, Vec<String>)> {
    mock.posts()[at]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| {
            let blocks = message["content"].as_array().cloned().unwrap_or_default();

            (
                message["role"].as_str().unwrap().to_owned(),
                blocks
                    .iter()
                    .map(|block| match block["type"].as_str().unwrap() {
                        "text" => block["text"].as_str().unwrap().to_owned(),
                        "tool_use" => format!("use:{}", block["id"].as_str().unwrap()),
                        "tool_result" => {
                            format!("result:{}", block["content"].as_str().unwrap_or(""))
                        }
                        other => other.to_owned(),
                    })
                    .collect(),
            )
        })
        .collect()
}

fn texts(blocks: &[&str]) -> Vec<String> {
    blocks.iter().map(|block| (*block).to_owned()).collect()
}

/// The kinds of the lines of a session's record.
fn kinds(folder: &Folder, session: &str) -> Vec<String> {
    record(folder, session)
        .iter()
        .map(|line| line["t"].as_str().unwrap().to_owned())
        .collect()
}

fn record(folder: &Folder, session: &str) -> Vec<Value> {
    std::fs::read_to_string(folder.path().join(format!("{session}.jsonl")))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn waiting_for(mock: &Mock, requests: usize) {
    wait_for("the model call is made", || mock.posts().len() >= requests);
}

/// A reply the model takes a moment to make, so a test can send a steer while it is awaited.
fn slowly(reply: Reply) -> Reply {
    Reply::After(Duration::from_millis(400), Box::new(reply))
}

#[test]
fn a_steer_sent_while_a_tool_runs_is_in_the_next_request_after_the_results_in_one_message() {
    let (_dir, saved_in) = folder("tool");
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("left it is", "end_turn"),
    ]);
    let mut config = saved(&mock, &saved_in);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "go right");

    gate.running();

    let steered = steer(&mut client, &session, "s1", "go left instead");

    barrier(&mut client);
    gate.release();

    let answer = client.response(prompt);
    let verdict = client.response(steered);

    assert_eq!(stop_reason(&answer), "end_turn");
    assert!(applied(&verdict) && verdict["result"]["steerId"] == "s1");
    assert!(
        place(&client, steered) < place(&client, prompt),
        "the steer is answered before the prompt"
    );
    assert_eq!(mock.posts().len(), 2);

    // The second request: the results of the call and the steer are one message of the person.
    let messages = sent(&mock, 1);

    assert_eq!(messages.len(), 3, "{messages:?}");
    assert_eq!(
        messages[2],
        (
            "user".to_owned(),
            texts(&["result:opened", "go left instead"])
        )
    );
    assert_eq!(client.text(), "left it is");

    // The record: the steer is written once, after the result and before the next reply.
    assert_eq!(
        kinds(&saved_in, &session),
        [
            "header",
            "cfg",
            "prompt",
            "cost",
            "assistant",
            "start",
            "result",
            "steer",
            "cost",
            "assistant",
            "end"
        ]
    );
    assert_eq!(record(&saved_in, &session)[7]["text"], "go left instead");
}

#[test]
fn a_steer_sent_while_the_last_reply_is_written_goes_on_with_the_turn() {
    let mock = Mock::start(vec![
        slowly(a_text("all done", "end_turn")),
        a_text("and the other thing too", "end_turn"),
    ]);
    let mut client = Client::start(steering(&mock));
    let session = client.open();
    let prompt = client.prompt(&session, "do it");

    waiting_for(&mock, 1);

    let steered = steer(&mut client, &session, "s1", "also the other thing");

    barrier(&mut client);

    let answer = client.response(prompt);

    assert_eq!(stop_reason(&answer), "end_turn");
    assert!(applied(&client.response(steered)));
    assert_eq!(
        mock.posts().len(),
        2,
        "one more call, as a steer buys no more"
    );
    // What the person reads: the two replies are told apart by a blank line; the history the model is sent (below) has none.
    assert_eq!(client.text(), "all done\n\nand the other thing too");
    // The reply had no calls, so the steer is a message of its own after it.
    assert_eq!(
        sent(&mock, 1)[1..],
        [
            ("assistant".to_owned(), texts(&["all done"])),
            ("user".to_owned(), texts(&["also the other thing"])),
        ]
    );
}

#[test]
fn two_steers_are_one_message_in_the_order_they_came() {
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");

    gate.running();

    let (first, second) = (
        steer(&mut client, &session, "a", "first"),
        steer(&mut client, &session, "b", "second"),
    );

    barrier(&mut client);
    gate.release();
    client.response(prompt);

    assert!(applied(&client.response(first)) && applied(&client.response(second)));
    assert!(place(&client, first) < place(&client, second));
    assert_eq!(
        sent(&mock, 1)[2],
        (
            "user".to_owned(),
            texts(&["result:opened", "first", "second"])
        )
    );
}

#[test]
fn a_steer_sent_while_a_permission_is_open_waits_and_answers_nothing() {
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, true);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");
    let request = client.permission_request()["id"].as_u64().unwrap();
    let steered = steer(&mut client, &session, "s1", "careful");

    barrier(&mut client);
    std::thread::sleep(Duration::from_millis(100));

    // The steer is not the person's answer: the call has not run, and the request is still open.
    assert_eq!(gate.entered.load(Ordering::SeqCst), 0);
    assert!(client
        .frames()
        .iter()
        .all(|frame| frame["id"] != json!(steered)));

    gate.release();
    client.write(json!({
        "id": request,
        "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
    }));
    client.response(prompt);

    assert!(applied(&client.response(steered)));
    assert_eq!(
        sent(&mock, 1)[2],
        ("user".to_owned(), texts(&["result:opened", "careful"]))
    );
}

#[test]
fn a_steer_that_comes_with_a_reject_does_not_approve_the_call() {
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, true);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");
    let request = client.permission_request()["id"].as_u64().unwrap();

    steer(&mut client, &session, "s1", "yes, allow it");
    barrier(&mut client);
    client.write(json!({
        "id": request,
        "result": { "outcome": { "outcome": "selected", "optionId": "reject" } },
    }));
    client.response(prompt);

    assert_eq!(gate.entered.load(Ordering::SeqCst), 0, "the call never ran");
}

#[test]
fn a_stop_hands_a_waiting_steer_back_before_the_prompt_is_answered() {
    let mock = Mock::start(vec![a_tool("c1", "hold", "{}", "tool_use")]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");

    gate.running();

    let steered = steer(&mut client, &session, "s1", "go left");

    barrier(&mut client);
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    let answer = client.response(prompt);
    let verdict = client.response(steered);

    assert_eq!(stop_reason(&answer), "cancelled");
    assert!(!applied(&verdict) && reason(&verdict) == "cancelled");
    assert!(place(&client, steered) < place(&client, prompt));
    assert_eq!(mock.posts().len(), 1);
}

#[test]
fn a_steer_after_the_cancel_is_handed_back_at_once() {
    let mock = Mock::start(vec![a_tool("c1", "hold", "{}", "tool_use")]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");

    gate.running();
    // Held in the turn's own wait: the cancel and the steer are read in order, before the tool's end is seen.
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    let steered = steer(&mut client, &session, "s1", "too late");
    let verdict = client.response(steered);

    client.response(prompt);

    assert!(!applied(&verdict));
    assert!(matches!(reason(&verdict), "cancelled" | "no_turn"));
}

#[test]
fn a_turn_that_used_its_calls_hands_the_steer_back_and_applies_nothing() {
    let mock = Mock::start(vec![a_tool("c1", "hold", "{}", "tool_use")]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);

    config.step_cap = 1;

    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");

    gate.running();

    let steered = steer(&mut client, &session, "s1", "go left");

    barrier(&mut client);
    gate.release();

    let answer = client.response(prompt);
    let verdict = client.response(steered);

    assert_eq!(stop_reason(&answer), "max_turn_requests");
    assert!(!applied(&verdict) && reason(&verdict) == "turn_ended");
    assert_eq!(mock.posts().len(), 1);
}

#[test]
fn a_turn_the_loop_guard_stops_hands_the_steer_back() {
    let mut replies: Vec<Reply> = (0..4)
        .map(|n| a_tool(&format!("t{n}"), "fail", "{}", "tool_use"))
        .collect();

    replies.push(slowly(a_tool("t4", "fail", "{}", "tool_use")));

    let mock = Mock::start(replies);
    let mut config = steering(&mock);

    config.loop_guard = true;
    with_tool(&mut config, "fail", false);

    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "fix it");

    waiting_for(&mock, 5);

    let steered = steer(&mut client, &session, "s1", "try something else");

    barrier(&mut client);

    let answer = client.response(prompt);
    let verdict = client.response(steered);

    assert_eq!(
        answer["result"]["_meta"]["neore/turnFailed"]["reason"],
        "loop"
    );
    assert!(!applied(&verdict) && reason(&verdict) == "turn_ended");
    assert_eq!(mock.posts().len(), 5);
}

#[test]
fn with_no_turn_or_another_session_the_steer_is_handed_back_to_be_sent_as_a_prompt() {
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();
    let idle = steer(&mut client, &session, "s0", "nobody listens");
    let answer = client.response(idle);

    assert!(!applied(&answer) && reason(&answer) == "no_turn");

    let new = client.request("session/new", json!({ "cwd": "/work", "mcpServers": [] }));
    let other = client.response(new)["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let prompt = client.prompt(&session, "start");

    gate.running();

    let elsewhere = steer(&mut client, &other, "s1", "for the other one");
    let answer = client.response(elsewhere);

    assert!(!applied(&answer) && reason(&answer) == "no_turn");

    gate.release();
    client.response(prompt);

    // Nothing of the other session's steer reached this one.
    assert_eq!(sent(&mock, 1)[2].1, texts(&["result:opened"]));
}

#[test]
fn a_fourth_waiting_steer_and_too_many_characters_are_full() {
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");

    gate.running();

    let waiting: Vec<u64> = (0..3)
        .map(|n| {
            steer(
                &mut client,
                &session,
                &format!("w{n}"),
                &format!("word {n}"),
            )
        })
        .collect();
    let fourth = steer(&mut client, &session, "w3", "one too many");
    let answer = client.response(fourth);

    assert!(!applied(&answer) && reason(&answer) == "full");

    gate.release();
    client.response(prompt);

    for id in waiting {
        assert!(applied(&client.response(id)));
    }

    // Counted in characters: this is under the limit in bytes' worth of words but over it in characters.
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");

    gate.running();

    let long = steer(&mut client, &session, "big", &"ö".repeat(100_001));

    assert_eq!(reason(&client.response(long)), "full");

    let exact = steer(&mut client, &session, "fits", &"ö".repeat(100_000));

    barrier(&mut client);

    let more = steer(&mut client, &session, "more", "x");

    assert_eq!(reason(&client.response(more)), "full");

    gate.release();
    client.response(prompt);

    assert!(applied(&client.response(exact)));
}

#[test]
fn the_end_of_the_input_in_the_middle_of_a_turn_answers_nothing() {
    let mock = Mock::start(vec![a_tool("c1", "hold", "{}", "tool_use")]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();

    client.prompt(&session, "start");
    gate.running();

    let steered = steer(&mut client, &session, "s1", "go left");

    barrier(&mut client);
    client.close_input();

    assert!(client.has_stopped(Duration::from_secs(10)));
    assert!(
        client
            .frames()
            .iter()
            .all(|frame| frame["id"] != json!(steered)),
        "a steer is answered by silence when the pipe closes"
    );
}

#[test]
fn a_key_in_a_steer_is_scrubbed_in_the_record_and_goes_to_the_model_as_a_prompt_does() {
    let (_dir, saved_in) = folder("key");
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = saved(&mock, &saved_in);
    let gate = hold(&mut config, false);

    config.scrub = Scrubber::new([KEY.to_owned()]);

    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");

    gate.running();
    steer(&mut client, &session, "s1", &format!("use {KEY} instead"));
    barrier(&mut client);
    gate.release();
    client.response(prompt);

    let file = std::fs::read_to_string(saved_in.path().join(format!("{session}.jsonl"))).unwrap();

    assert!(!file.contains(KEY), "the record holds the key");
    assert!(file.contains("\"t\":\"steer\""));
    assert!(sent(&mock, 1)[2].1[1].contains(KEY), "as a prompt's is");
}

#[test]
fn a_session_loaded_again_shows_the_steer_and_sends_it_with_the_results() {
    let (_dir, saved_in) = folder("load");
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("left it is", "end_turn"),
    ]);
    let mut config = saved(&mock, &saved_in);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "go right");

    gate.running();
    steer(&mut client, &session, "s1", "go left instead");
    barrier(&mut client);
    gate.release();
    client.response(prompt);
    drop(client);

    // A new process loads it: the steer is replayed as the person's words, and the next request holds it where it was.
    let next = Mock::start(vec![a_text("fine", "end_turn")]);
    let mut again = Client::start(saved(&next, &saved_in));
    let init = again.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    again.response(init);

    let load = again.request(
        "session/load",
        json!({ "sessionId": session, "cwd": "/work", "mcpServers": [] }),
    );

    again.response(load);

    let said: Vec<String> = again
        .updates()
        .iter()
        .filter(|update| update["sessionUpdate"] == "user_message_chunk")
        .filter_map(|update| update["content"]["text"].as_str().map(str::to_owned))
        .collect();

    assert_eq!(said, ["go right", "go left instead"]);

    let prompt = again.prompt(&session, "thanks");

    again.response(prompt);

    let messages = sent(&next, 0);

    assert_eq!(
        messages[2],
        (
            "user".to_owned(),
            texts(&["result:opened", "go left instead"])
        )
    );
}

#[test]
fn a_request_that_is_not_one_is_an_error_and_a_repeated_id_is_refused() {
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();

    for params in [
        json!({ "steerId": "s", "text": "x" }),
        json!({ "sessionId": session, "text": "x" }),
        json!({ "sessionId": session, "steerId": "s" }),
        json!({ "sessionId": session, "steerId": "s", "text": "  " }),
        json!({ "sessionId": session, "steerId": "", "text": "x" }),
        json!({ "sessionId": session, "steerId": "x".repeat(65), "text": "x" }),
    ] {
        let id = client.request("neore/steer", params.clone());

        assert_eq!(client.response(id)["error"]["code"], -32602, "{params}");
    }

    let prompt = client.prompt(&session, "start");

    gate.running();
    steer(&mut client, &session, "same", "one");

    let twice = steer(&mut client, &session, "same", "two");

    assert_eq!(client.response(twice)["error"]["code"], -32602);

    gate.release();
    client.response(prompt);
    assert_eq!(sent(&mock, 1)[2].1, texts(&["result:opened", "one"]));
}

/// The frames of a run with the first answer (the handshake, which says the agent steers) and the session's id taken out.
fn frames_of(client: &Client, session: &str) -> Vec<Value> {
    client
        .frames()
        .iter()
        .skip(1)
        .map(|frame| serde_json::from_str(&frame.to_string().replace(session, "S")).unwrap())
        .collect()
}

#[test]
fn a_run_that_sends_no_steer_is_the_same_with_the_arm_on_or_off() {
    let run = |on: bool| {
        let (_dir, saved_in) = folder("same");
        let mock = Mock::start(vec![
            a_tool("c1", "hold", "{}", "tool_use"),
            a_text("done", "end_turn"),
            a_text("again", "end_turn"),
        ]);
        let mut config = config(&mock);

        config.sessions = Some(saved_in.clone());
        config.steering = on;

        let gate = hold(&mut config, false);

        gate.release();

        let mut client = Client::start(config);
        let session = client.open();

        client.drive(&session, "start", true);
        client.drive(&session, "and again", true);

        let handshake = client.frames()[0].clone();
        let lines: Vec<Value> = record(&saved_in, &session).into_iter().skip(1).collect();

        (handshake, frames_of(&client, &session), lines, mock.posts())
    };
    let (off_handshake, off_frames, off_record, off_requests) = run(false);
    let (on_handshake, on_frames, on_record, on_requests) = run(true);

    assert!(off_handshake["result"]["_meta"]["neore/steer"].is_null());
    assert_eq!(on_handshake["result"]["_meta"]["neore/steer"], true);
    // Everything else: the frames, the record and the requests are the same bytes.
    assert_eq!(on_frames, off_frames);
    assert_eq!(on_record, off_record);
    assert_eq!(on_requests, off_requests);
}

#[test]
fn with_the_arm_off_steer_is_a_method_the_agent_does_not_have() {
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);
    let gate = hold(&mut config, false);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");

    gate.running();

    let steered = steer(&mut client, &session, "s1", "go left");
    let answer = client.response(steered);
    let idle = client.request("neore/barrier", json!({}));
    let other = client.response(idle);

    assert_eq!(answer["error"]["code"], -32601);
    assert_eq!(answer["error"], other["error"], "as any other method");

    gate.release();
    client.response(prompt);
    assert_eq!(sent(&mock, 1)[2].1, texts(&["result:opened"]));
}

#[test]
fn with_the_context_arm_on_the_steer_is_still_sent_with_the_results() {
    let mock = Mock::start(vec![
        a_tool("c1", "hold", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = steering(&mock);
    let gate = hold(&mut config, false);

    config.context_policy = Some(device_core::agent::ContextPolicy::default());
    config.cache = true;

    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "start");

    gate.running();
    steer(&mut client, &session, "s1", "go left");
    barrier(&mut client);
    gate.release();
    client.response(prompt);

    let sent = sent(&mock, 1);

    assert_eq!(sent[2].1[1], "go left");
    assert!(sent[2].1[0].starts_with("result:"));
}
