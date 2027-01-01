//! Saved sessions: the agent writes its record as a session runs and `session/load` reads it back in a new process.
//!
//! `cargo test --no-default-features --features agent --test agent_saved`
#![cfg(feature = "agent")]

#[path = "common/acp_binary.rs"]
mod acp_binary;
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

use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use acp_binary::{Run, Start};
use acp_client::{stop_reason, Client};
use device_core::agent::{Config, Ctx, OpenAi, Scrubber, Tool, ToolSpec};
use device_core::agent_sessions::{new_session_id, Appended, Folder, MAX_FILE, RETENTION};
use device_core::test_dir::TestDir;
use model_mock::{a_reply_of, a_text, a_tool, config, limits, Mock};
use probe::{answer, ask, call_of, none, probe_calls, requests, Probe, ProbeTool};
use serde_json::{json, Value};
use wait::wait_for;

const PLANTED_KEY: &str = "sk-test-planted";
const PLANTED_TOKEN: &str = "gk_test_planted";
const UNKNOWN: &str = "interrupted; its effect is unknown; check before repeating it";
const WAIT: Duration = Duration::from_secs(10);

/// A tool that answers with what it is given and counts how often it ran: a call that is not run again leaves it at one.
struct Say(Arc<AtomicUsize>);

impl Tool for Say {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "say".into(),
            description: "answers with its argument".into(),
            schema: json!({ "type": "object" }),
        }
    }

    fn run(&self, _: &Ctx, input: Value, _: &AtomicBool) -> Result<String, String> {
        self.0.fetch_add(1, Ordering::SeqCst);

        Ok(input["say"].as_str().unwrap_or("").to_owned())
    }
}

/// A tool that says it is running and waits to be let go, so a test can look at the record while a call runs.
struct Gate {
    entered: Sender<()>,
    release: Mutex<Receiver<()>>,
}

impl Tool for Gate {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "gate".into(),
            description: "waits".into(),
            schema: json!({ "type": "object" }),
        }
    }

    fn needs_permission(&self, _: &Ctx, _: &Value) -> bool {
        false
    }

    fn run(&self, _: &Ctx, _: Value, _: &AtomicBool) -> Result<String, String> {
        self.entered.send(()).unwrap();

        let _ = self
            .release
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(30));

        Ok("opened".into())
    }
}

/// The gate's two ends for the test: told when the call is running, and the way to let it go.
fn gate(config: &mut Config) -> (Receiver<()>, Sender<()>) {
    let ((entered, running), (letting_go, release)) = (channel(), channel());

    config.tools.push(Arc::new(Gate {
        entered,
        release: Mutex::new(release),
    }));

    (running, letting_go)
}

fn folder(name: &str) -> (TestDir, Folder) {
    let dir = TestDir::new(&format!("saved-{name}-{}", new_session_id()));
    let folder = Folder::at(dir.path().join("sessions"));

    (dir, folder)
}

fn agent(mock: &Mock, folder: &Folder) -> (Config, Arc<AtomicUsize>) {
    let mut config = config(mock);
    let ran = Arc::new(AtomicUsize::new(0));

    config.tools.push(Arc::new(Say(Arc::clone(&ran))));
    config.sessions = Some(folder.clone());

    (config, ran)
}

fn initialize(client: &mut Client) -> Value {
    let id = client.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    client.response(id)
}

fn load(client: &mut Client, session: &str) -> Value {
    let id = client.request(
        "session/load",
        json!({ "sessionId": session, "cwd": "/work", "mcpServers": [] }),
    );

    client.response(id)
}

/// The kinds of update that came before the answer, with the text each carried.
fn replayed(client: &Client) -> Vec<(String, String)> {
    client
        .updates()
        .iter()
        .filter(|update| update["sessionUpdate"] != "usage_update")
        .map(|update| {
            let text = update["content"]["text"]
                .as_str()
                .or_else(|| update["content"][0]["content"]["text"].as_str())
                .or_else(|| update["title"].as_str())
                .unwrap_or("")
                .to_owned();

            (
                update["sessionUpdate"].as_str().unwrap_or("").to_owned(),
                text,
            )
        })
        .collect()
}

fn the_one_saved(folder: &Folder) -> String {
    let ids = folder.ids();

    assert_eq!(ids.len(), 1, "one saved session: {ids:?}");

    ids[0].clone()
}

/// What the model was sent last, as (role, text of each block).
fn sent(mock: &Mock) -> Vec<(String, Vec<String>)> {
    let posts = mock.posts();

    posts.last().unwrap()["messages"]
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

// The lines of a record, written the way the agent writes them.

fn header(id: &str) -> Value {
    json!({ "t": "header", "v": 1, "id": id, "cwd": "/work", "at": 0 })
}

fn config_line(model: &str) -> Value {
    json!({ "t": "cfg", "model": model, "effort": "default", "mode": "default" })
}

fn prompt(text: &str) -> Value {
    json!({ "t": "prompt", "text": text })
}

fn reply(blocks: Vec<Value>) -> Value {
    json!({ "t": "assistant", "message": { "role": "assistant", "blocks": blocks } })
}

fn said(text: &str) -> Value {
    reply(vec![json!({ "type": "text", "text": text })])
}

fn call(id: &str) -> Value {
    json!({ "type": "tool_use", "id": id, "name": "say", "input": { "say": "x" } })
}

fn start(id: &str) -> Value {
    json!({ "t": "start", "id": id })
}

fn result(id: &str, content: &str) -> Value {
    json!({ "t": "result", "id": id, "content": content, "error": false })
}

fn end() -> Value {
    json!({ "t": "end", "why": "end_turn" })
}

fn saved_as(folder: &Folder, lines: Vec<Value>) -> String {
    let id = new_session_id();

    folder.create(&id, &header(&id)).unwrap();

    for line in lines {
        assert_eq!(folder.append(&id, &line).unwrap(), Appended::Written);
    }

    id
}

/// A turn that was cut off while its call ran.
fn cut_off_record(folder: &Folder) -> String {
    saved_as(
        folder,
        vec![
            config_line("anthropic:m1"),
            prompt("run the thing"),
            reply(vec![
                json!({ "type": "text", "text": "running it" }),
                call("c1"),
            ]),
            start("c1"),
        ],
    )
}

fn kinds_of(folder: &Folder, id: &str) -> Vec<String> {
    std::fs::read_to_string(folder.path().join(format!("{id}.jsonl")))
        .unwrap()
        .lines()
        .map(|line| {
            serde_json::from_str::<Value>(line).unwrap()["t"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

#[test]
fn a_saved_session_is_loaded_by_a_new_process_which_replays_it_in_order_and_goes_on_from_it() {
    let (_dir, saved) = folder("round-trip");
    let first = Mock::start(vec![
        a_tool("c1", "say", r#"{"say":"hello"}"#, "tool_use"),
        a_text("all done", "end_turn"),
    ]);
    let (config1, _) = agent(&first, &saved);
    let mut one = Client::start(config1);
    let session = one.open();

    assert_eq!(stop_reason(&one.drive(&session, "first", true)), "end_turn");
    one.close_input();
    assert!(one.has_stopped(Duration::from_secs(5)));
    // The id names the file.
    assert_eq!(the_one_saved(&saved), session);

    let second = Mock::start(vec![a_text("second answer", "end_turn")]);
    let (config2, ran) = agent(&second, &saved);
    let mut two = Client::start(config2);

    assert_eq!(
        initialize(&mut two)["result"]["agentCapabilities"]["loadSession"],
        true
    );

    let answer = load(&mut two, &session);

    // The answer is the options; the id is the one the client asked for.
    assert!(answer["result"]["configOptions"].is_array(), "{answer}");
    assert!(answer["result"].get("sessionId").is_none());
    // The whole conversation, before the answer, in order.
    assert_eq!(
        replayed(&two),
        vec![
            ("user_message_chunk".into(), "first".into()),
            ("tool_call".into(), "say".into()),
            ("tool_call_update".into(), "hello".into()),
            ("agent_message_chunk".into(), "all done".into()),
        ]
    );

    let updates = two.updates();

    assert_eq!(updates[1]["rawInput"], json!({ "say": "hello" }));
    assert_eq!(updates[2]["status"], "completed");

    // The next prompt goes on from it, and nothing is run again.
    assert_eq!(
        stop_reason(&two.drive(&session, "second", true)),
        "end_turn"
    );
    assert_eq!(
        sent(&second),
        vec![
            ("user".into(), vec!["first".into()]),
            ("assistant".into(), vec!["use:c1".into()]),
            ("user".into(), vec!["result:hello".into()]),
            ("assistant".into(), vec!["all done".into()]),
            ("user".into(), vec!["second".into()]),
        ]
    );
    assert_eq!(ran.load(Ordering::SeqCst), 0);
    // The new turn is added to the same record.
    assert_eq!(the_one_saved(&saved), session);
}

#[test]
fn a_session_that_is_not_here_is_not_found_and_so_is_every_other_spelling_of_an_id() {
    let (_dir, saved) = folder("not-found");
    let mock = Mock::start(vec![]);
    let (config, _) = agent(&mock, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);

    let other = new_session_id();

    for id in [
        other.as_str(),
        "../escape",
        "neore-1-abc",
        &other.to_uppercase(),
        "",
    ] {
        let answer = load(&mut client, id);

        assert_eq!(answer["error"]["code"], -32002, "{id}: {answer}");
    }
}

#[test]
fn an_agent_with_no_folder_for_saved_sessions_offers_no_load_and_makes_an_id_of_the_old_shape() {
    let mock = Mock::start(vec![a_text("hi", "end_turn")]);
    let mut config = config(&mock);

    config.sessions = None;

    let mut client = Client::start(config);
    let session = client.open();

    assert!(client.frames()[0]["result"]["agentCapabilities"]["loadSession"] == false);
    assert!(
        session.starts_with("neore-1-"),
        "the old id shape: {session}"
    );
    assert_eq!(stop_reason(&client.drive(&session, "x", true)), "end_turn");
    assert_eq!(load(&mut client, &session)["error"]["code"], -32601);
}

#[test]
fn a_session_that_only_opened_leaves_no_file() {
    let (_dir, saved) = folder("opened");
    let mock = Mock::start(vec![]);
    let (config, _) = agent(&mock, &saved);
    let mut client = Client::start(config);

    client.open();

    assert!(saved.ids().is_empty());
}

#[test]
fn a_cut_off_file_resumes_the_replay_is_complete_and_the_call_is_not_run_again() {
    let (_dir, saved) = folder("cut-off");
    let id = cut_off_record(&saved);

    // The process died in the middle of writing the next line.
    std::fs::OpenOptions::new()
        .append(true)
        .open(saved.path().join(format!("{id}.jsonl")))
        .unwrap()
        .write_all(br#"{"t":"result","id":"c1","content":"half a li"#)
        .unwrap();

    let mock = Mock::start(vec![a_text("checked", "end_turn")]);
    let (config, ran) = agent(&mock, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);
    assert!(load(&mut client, &id)["result"].is_object());

    let updates = client.updates();
    let kinds: Vec<&str> = updates
        .iter()
        .map(|update| update["sessionUpdate"].as_str().unwrap())
        .collect();

    assert_eq!(
        kinds,
        [
            "user_message_chunk",
            "agent_message_chunk",
            "tool_call",
            "tool_call_update"
        ]
    );
    assert_eq!(updates[2]["toolCallId"], "c1");
    assert_eq!(updates[3]["status"], "failed");
    assert_eq!(updates[3]["content"][0]["content"]["text"], UNKNOWN);

    // The person goes on: the model is told in plain words, and the call was not run.
    assert_eq!(
        stop_reason(&client.drive(&id, "did it run?", true)),
        "end_turn"
    );
    assert_eq!(ran.load(Ordering::SeqCst), 0);
    assert_eq!(
        sent(&mock),
        vec![
            ("user".into(), vec!["run the thing".into()]),
            (
                "assistant".into(),
                vec!["running it".into(), "use:c1".into()]
            ),
            // One message: the unknown outcome and the person's next words.
            (
                "user".into(),
                vec![format!("result:{UNKNOWN}"), "did it run?".into()]
            ),
        ]
    );
    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(5)));

    // What the load did is in the record, and the torn line is gone: every line parses.
    let text = std::fs::read_to_string(saved.path().join(format!("{id}.jsonl"))).unwrap();

    assert!(
        text.lines()
            .all(|line| serde_json::from_str::<Value>(line).is_ok()),
        "{text}"
    );
    assert!(text.contains(UNKNOWN) && text.contains(r#""t":"resume""#));

    // Loaded again, the history is the live one: the person's words are in the same message, so nothing a later compaction
    // counts by position is off by one.
    let again = Mock::start(vec![a_text("fine", "end_turn")]);
    let (config, _) = agent(&again, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);
    load(&mut client, &id);
    client.drive(&id, "more", true);
    assert_eq!(
        sent(&again),
        vec![
            ("user".into(), vec!["run the thing".into()]),
            (
                "assistant".into(),
                vec!["running it".into(), "use:c1".into()]
            ),
            (
                "user".into(),
                vec![format!("result:{UNKNOWN}"), "did it run?".into()]
            ),
            ("assistant".into(), vec!["checked".into()]),
            ("user".into(), vec!["more".into()]),
        ]
    );
}

#[test]
fn a_call_whose_turn_ended_before_it_started_is_told_so_and_not_called_unknown() {
    let (_dir, saved) = folder("not-started");
    let id = saved_as(
        &saved,
        vec![
            prompt("go"),
            reply(vec![call("a"), call("b")]),
            start("a"),
            result("a", "ok"),
        ],
    );
    let mock = Mock::start(vec![a_text("fine", "end_turn")]);
    let (config, _) = agent(&mock, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);
    load(&mut client, &id);
    client.drive(&id, "next", true);

    let last = sent(&mock).pop().unwrap().1;

    assert_eq!(last[0], "result:ok");
    assert_eq!(
        last[1],
        "result:interrupted before it started; it was not run"
    );
}

#[test]
fn loading_a_session_again_and_again_never_gives_its_turn_up() {
    let (_dir, saved) = folder("loads-alone");
    let id = cut_off_record(&saved);
    let mock = Mock::start(vec![a_text("back to work", "end_turn")]);

    // Each process loads it, shows it and ends without a prompt: nothing was attempted, so nothing is counted.
    for _ in 0..6 {
        let (config, _) = agent(&mock, &saved);
        let mut client = Client::start(config);

        initialize(&mut client);
        assert!(load(&mut client, &id)["result"].is_object());
        assert!(!client.text().contains("I stopped here"));
    }

    let (config, _) = agent(&mock, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);
    load(&mut client, &id);
    client.drive(&id, "go on", true);

    // The whole turn is still there for the model.
    assert!(format!("{:?}", sent(&mock)).contains("use:c1"));
}

#[test]
fn a_turn_the_person_goes_on_with_and_that_ends_the_agent_again_is_given_up_at_the_third_end() {
    let (_dir, saved) = folder("resume-counter");
    let id = cut_off_record(&saved);
    let mock = Mock::start(vec![a_text("back to work", "end_turn")]);
    let crash = |saved: &Folder, text: &str, call_id: &str| {
        // The person went on with it after a load, and it ended the agent again before it finished.
        for line in [prompt(text), reply(vec![call(call_id)]), start(call_id)] {
            saved.append(&id, &line).unwrap();
        }
    };

    // Load 1 (the first end of the turn) and load 2 (the second) go on with it.
    for (text, call_id) in [("go on", "c2"), ("again", "c3")] {
        let (config, _) = agent(&mock, &saved);
        let mut client = Client::start(config);

        initialize(&mut client);
        load(&mut client, &id);
        assert!(
            !client.text().contains("I stopped here"),
            "{}",
            client.text()
        );
        client.close_input();
        assert!(client.has_stopped(Duration::from_secs(5)));
        crash(&saved, text, call_id);
    }

    // Load 3: the third end. The turn is given up, and the model is told so in words that are true.
    let (config, _) = agent(&mock, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);
    assert!(load(&mut client, &id)["result"].is_object());
    // The host is still shown everything, and is told the turn was given up.
    assert!(client.text().contains("running it"));
    assert!(client.text().contains("ended the agent 3 times"));

    client.drive(&id, "now something else", true);

    let messages = sent(&mock);

    assert_eq!(messages.len(), 3, "{messages:?}");
    assert_eq!(messages[0].1, ["run the thing"]);
    assert!(messages[1].1[0].contains("ended the agent 3 times"));
    assert_eq!(messages[2].1, ["now something else"]);
    assert!(!format!("{messages:?}").contains("use:c"));
}

#[test]
fn deleting_a_running_session_stops_its_saving_and_never_makes_the_file_again() {
    let (_dir, saved) = folder("delete-running");
    let mock = Mock::start(vec![a_text("one", "end_turn"), a_text("two", "end_turn")]);
    let (config, _) = agent(&mock, &saved);
    let mut client = Client::start(config);
    let session = client.open();

    client.drive(&session, "first", true);
    assert!(saved.remove(&session).unwrap());
    // The session goes on; nothing makes its file again.
    assert_eq!(
        stop_reason(&client.drive(&session, "second", true)),
        "end_turn"
    );
    assert!(saved.ids().is_empty());
}

#[test]
fn a_call_is_in_the_record_before_it_runs_and_its_result_is_added_when_it_ends() {
    let (_dir, saved) = folder("write-order");
    let mock = Mock::start(vec![
        a_tool("g1", "gate", "{}", "tool_use"),
        a_text("done", "end_turn"),
    ]);
    let (mut config, _) = agent(&mock, &saved);
    let (running, let_go) = gate(&mut config);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "open the gate");

    running.recv_timeout(WAIT).expect("the call did not start");

    // The process could end here: what is in the file is a call that was started and has no result.
    assert_eq!(
        kinds_of(&saved, &session),
        ["header", "cfg", "prompt", "cost", "assistant", "start"]
    );

    let_go.send(()).unwrap();
    assert_eq!(stop_reason(&client.response(prompt)), "end_turn");
    assert_eq!(
        kinds_of(&saved, &session),
        [
            "header",
            "cfg",
            "prompt",
            "cost",
            "assistant",
            "start",
            "result",
            "cost",
            "assistant",
            "end"
        ]
    );
}

#[test]
fn a_pipe_that_closes_while_a_call_runs_leaves_it_with_no_result_so_a_load_marks_its_outcome_unknown(
) {
    let (_dir, saved) = folder("closed-while-running");
    let mock = Mock::start(vec![a_tool("g1", "gate", "{}", "tool_use")]);
    let (mut config, _) = agent(&mock, &saved);
    let (running, let_go) = gate(&mut config);
    let mut client = Client::start(config);
    let session = client.open();

    client.prompt(&session, "open the gate");
    running.recv_timeout(WAIT).expect("the call did not start");

    // The desktop ends the agent's input on every normal stop on Windows: nothing answers the prompt.
    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(15)));
    let_go.send(()).unwrap();

    // No made-up "cancelled" result, and no end of turn: the call may have finished.
    assert_eq!(
        kinds_of(&saved, &session),
        ["header", "cfg", "prompt", "cost", "assistant", "start"]
    );

    let after = Mock::start(vec![a_text("checked", "end_turn")]);
    let (config, _) = agent(&after, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);
    load(&mut client, &session);

    let update = client
        .updates()
        .into_iter()
        .find(|update| update["sessionUpdate"] == "tool_call_update")
        .unwrap();

    assert_eq!(update["status"], "failed");
    assert_eq!(update["content"][0]["content"]["text"], UNKNOWN);

    client.drive(&session, "did it finish?", true);
    assert_eq!(
        sent(&after).last().unwrap().1[0],
        format!("result:{UNKNOWN}")
    );
}

#[test]
fn a_call_that_was_cancelled_keeps_its_result_in_the_record() {
    let (_dir, saved) = folder("cancelled");
    let mock = Mock::start(vec![a_tool("g1", "gate", "{}", "tool_use")]);
    let (mut config, _) = agent(&mock, &saved);
    let (running, let_go) = gate(&mut config);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "open the gate");

    running.recv_timeout(WAIT).expect("the call did not start");
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));
    let_go.send(()).unwrap();
    assert_eq!(stop_reason(&client.response(prompt)), "cancelled");

    // A cancel is an answer: the model is told the call did not finish, and the turn has its end.
    assert_eq!(
        kinds_of(&saved, &session),
        [
            "header",
            "cfg",
            "prompt",
            "cost",
            "assistant",
            "start",
            "result",
            "end"
        ]
    );
}

// The calls of one reply run together (arm `s4b`, `Config::parallel`): each result is in the record as its call ends, so a
// process that dies with a call still going loses only that call.

const NOT_RUN: &str = "interrupted before it started; it was not run";

/// An agent that runs the probe tool together with the calls of a reply, saving in `folder`.
fn together(mock: &Mock, folder: &Folder) -> (Config, Arc<Probe>) {
    let probe = Arc::new(Probe::default());
    let mut config = config(mock);

    config.tools = vec![Arc::new(ProbeTool(Arc::clone(&probe)))];
    config.sessions = Some(folder.clone());
    config.parallel = true;

    (config, probe)
}

fn count(kinds: &[String], kind: &str) -> usize {
    kinds.iter().filter(|known| *known == kind).count()
}

/// What a new process sends the model after it loads `session`, as the results of the calls it was cut off in: the last message
/// of the conversation, which a new prompt joins.
fn results_after_load(saved: &Folder, session: &str) -> Vec<String> {
    let after = Mock::start(vec![a_text("checked", "end_turn")]);
    let (config, _) = agent(&after, saved);
    let mut client = Client::start(config);

    initialize(&mut client);
    load(&mut client, session);
    client.drive(session, "did it finish?", true);

    sent(&after).pop().unwrap().1
}

#[test]
fn the_result_of_a_call_that_ended_is_in_the_record_while_another_call_of_its_reply_still_runs() {
    let (_dir, saved) = folder("together-ended");
    let calls = probe_calls(&[("free", none()), ("free", json!({ "wait": "gate" }))]);
    let mock = Mock::start(vec![a_reply_of(&calls)]);
    let (config, probe) = together(&mock, &saved);
    let mut client = Client::start(config);
    let session = client.open();

    client.prompt(&session, "go");

    // The second call is still going (it waits for the gate), and the first one's result is already written.
    wait_for("the first call's result in the record", || {
        probe.has("1 ends")
            && probe.has("2 starts")
            && kinds_of(&saved, &session).contains(&"result".to_owned())
    });

    // The process dies here.
    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(15)));
    probe.open_gate();

    let kinds = kinds_of(&saved, &session);

    assert_eq!(count(&kinds, "start"), 2, "{kinds:?}");
    assert_eq!(count(&kinds, "result"), 1, "{kinds:?}");
    assert!(!kinds.contains(&"end".to_owned()), "{kinds:?}");

    // A load tells the model what the finished call really gave, and that only the unfinished one is unknown.
    assert_eq!(
        results_after_load(&saved, &session)[..2],
        ["result:done 1".to_owned(), format!("result:{UNKNOWN}")]
    );
}

#[test]
fn calls_that_ended_after_one_that_is_still_running_have_their_results_in_the_record() {
    let (_dir, saved) = folder("together-out-of-order");
    // The first call is the one still going; the two after it end first.
    let calls = probe_calls(&[
        ("free", json!({ "wait": "gate" })),
        ("free", none()),
        ("free", none()),
    ]);
    let mock = Mock::start(vec![a_reply_of(&calls)]);
    let (config, probe) = together(&mock, &saved);
    let mut client = Client::start(config);
    let session = client.open();

    client.prompt(&session, "go");
    wait_for("the two later results in the record", || {
        probe.has("1 starts")
            && probe.has("2 ends")
            && probe.has("3 ends")
            && count(&kinds_of(&saved, &session), "result") == 2
    });

    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(15)));
    probe.open_gate();

    // Only the call that never ended is unknown; the others keep what they gave, in the order of the calls.
    assert_eq!(
        results_after_load(&saved, &session)[..3],
        [
            format!("result:{UNKNOWN}"),
            "result:done 2".to_owned(),
            "result:done 3".to_owned()
        ]
    );
}

#[test]
fn a_call_the_person_declined_has_its_answer_in_the_record_while_another_call_still_runs() {
    let (_dir, saved) = folder("together-declined");
    let calls = probe_calls(&[("free", ask()), ("free", json!({ "wait": "gate" }))]);
    let mock = Mock::start(vec![a_reply_of(&calls)]);
    let (config, probe) = together(&mock, &saved);
    let mut client = Client::start(config);
    let session = client.open();

    client.prompt(&session, "go");
    wait_for("the question", || !requests(&client).is_empty());

    let request = requests(&client).remove(0);

    assert_eq!(call_of(&request), "t1");
    answer(&client, &request, false);
    wait_for("the second call and the first one's answer", || {
        probe.has("2 starts") && kinds_of(&saved, &session).contains(&"result".to_owned())
    });

    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(15)));
    probe.open_gate();

    // The declined call never started, and a load must not say it was cut off: it was declined.
    let kinds = kinds_of(&saved, &session);

    assert_eq!(count(&kinds, "start"), 1, "{kinds:?}");
    assert_eq!(count(&kinds, "result"), 1, "{kinds:?}");

    let results = results_after_load(&saved, &session);

    assert!(results[0].contains("declined"), "{results:?}");
    assert_eq!(results[1], format!("result:{UNKNOWN}"));
}

#[test]
fn a_cancel_of_calls_that_run_together_still_records_each_result() {
    let (_dir, saved) = folder("together-cancelled");
    let calls = probe_calls(&[
        ("free", json!({ "wait": "gate" })),
        ("free", json!({ "wait": "gate" })),
    ]);
    let mock = Mock::start(vec![a_reply_of(&calls)]);
    let (config, probe) = together(&mock, &saved);
    let mut client = Client::start(config);
    let session = client.open();
    let prompt = client.prompt(&session, "go");

    wait_for("both calls", || {
        probe.has("1 starts") && probe.has("2 starts")
    });
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));
    assert_eq!(stop_reason(&client.response(prompt)), "cancelled");
    probe.open_gate();

    // A cancel is an answer for every call, and the turn has its end.
    let kinds = kinds_of(&saved, &session);

    assert_eq!(count(&kinds, "start"), 2, "{kinds:?}");
    assert_eq!(count(&kinds, "result"), 2, "{kinds:?}");
    assert_eq!(kinds.last().unwrap(), "end", "{kinds:?}");
}

#[test]
fn a_pipe_that_closes_on_calls_that_run_together_leaves_no_result_for_a_call_that_never_ended() {
    let (_dir, saved) = folder("together-closed");
    // The first call holds everything, so the second one has not begun when the pipe closes.
    let calls = probe_calls(&[
        ("exclusive", json!({ "wait": "gate" })),
        ("exclusive", none()),
    ]);
    let mock = Mock::start(vec![a_reply_of(&calls)]);
    let (config, probe) = together(&mock, &saved);
    let mut client = Client::start(config);
    let session = client.open();

    client.prompt(&session, "go");
    wait_for("the first call", || probe.has("1 starts"));
    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(15)));
    probe.open_gate();

    let kinds = kinds_of(&saved, &session);

    assert_eq!(count(&kinds, "start"), 1, "{kinds:?}");
    assert_eq!(count(&kinds, "result"), 0, "{kinds:?}");
    assert!(!kinds.contains(&"end".to_owned()), "{kinds:?}");
    assert_eq!(
        results_after_load(&saved, &session)[..2],
        [format!("result:{UNKNOWN}"), format!("result:{NOT_RUN}")]
    );
}

#[test]
fn a_replay_pairs_each_call_with_the_result_of_its_own_reply_when_ids_repeat() {
    let (_dir, saved) = folder("repeated-ids");
    let id = saved_as(
        &saved,
        vec![
            prompt("twice"),
            reply(vec![call("call_0")]),
            start("call_0"),
            result("call_0", "first"),
            reply(vec![call("call_0")]),
            start("call_0"),
            result("call_0", "second"),
            said("done"),
            end(),
        ],
    );
    let mock = Mock::start(vec![]);
    let (config, _) = agent(&mock, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);
    load(&mut client, &id);

    let outcomes: Vec<(String, String)> = replayed(&client)
        .into_iter()
        .filter(|(kind, _)| kind == "tool_call_update")
        .collect();

    assert_eq!(
        outcomes,
        vec![
            ("tool_call_update".into(), "first".into()),
            ("tool_call_update".into(), "second".into())
        ]
    );
}

#[test]
fn a_saved_model_is_kept_while_its_provider_list_did_not_arrive_and_replaced_in_words_when_it_did_and_lacks_it(
) {
    let (_dir, saved) = folder("model");
    let id = saved_as(
        &saved,
        vec![
            config_line("anthropic:m9"),
            prompt("hi"),
            said("hello"),
            end(),
        ],
    );

    // The provider's list is down: its model is not known to be gone, and the conversation goes to no other provider's.
    let down = Mock::start_unlisted(vec![a_text("still here", "end_turn")]);
    let (mut config, _) = agent(&down, &saved);

    config.typed_model = Some("anthropic:m1".into());

    let mut client = Client::start(config);

    initialize(&mut client);

    let answer = load(&mut client, &id);

    assert_eq!(
        answer["result"]["configOptions"][0]["currentValue"], "anthropic:m9",
        "{answer}"
    );
    assert!(answer["result"].get("_meta").is_none());
    client.drive(&id, "go on", true);
    assert_eq!(down.posts()[0]["model"], "m9");

    // The list arrived and has no such model: the first one runs, and the answer says what changed.
    let up = Mock::start(vec![a_text("moved", "end_turn")]);
    let (config, _) = agent(&up, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);

    let answer = load(&mut client, &id);

    assert_eq!(
        answer["result"]["configOptions"][0]["currentValue"], "anthropic:m1",
        "{answer}"
    );
    assert_eq!(
        answer["result"]["_meta"]["neore/modelChanged"],
        json!({ "from": "anthropic:m9", "to": "anthropic:m1" })
    );
}

/// Neore's agent with two providers: `openai` first (answered by `openai`) and then `anthropic` (answered by `anthropic`), so a
/// request that reaches the wrong one shows in that mock's posts, and a list that falls back to "the first model" leads with openai.
fn two_providers(anthropic: &Mock, openai: &Mock, folder: &Folder) -> Config {
    let (mut config, _) = agent(anthropic, folder);

    config.providers.insert(
        0,
        Arc::new(OpenAi::new(&openai.url, None, limits()).unwrap()),
    );

    config
}

fn the_record(saved: &Folder, id: &str) -> Vec<u8> {
    std::fs::read(saved.path().join(format!("{id}.jsonl"))).unwrap()
}

#[test]
fn a_saved_model_that_is_gone_gives_way_to_the_first_model_of_its_own_provider_and_never_another_providers(
) {
    let (_dir, saved) = folder("model-same-provider");
    let id = saved_as(
        &saved,
        vec![
            config_line("anthropic:m9"),
            prompt("hi"),
            said("hello"),
            end(),
        ],
    );
    let anthropic = Mock::start(vec![a_text("moved", "end_turn")]);
    let openai = Mock::start(vec![]);
    let mut client = Client::start(two_providers(&anthropic, &openai, &saved));

    initialize(&mut client);

    let answer = load(&mut client, &id);

    // openai leads the list, so "the first model" would be openai's.
    assert_eq!(
        answer["result"]["configOptions"][0]["currentValue"], "anthropic:m1",
        "{answer}"
    );
    assert_eq!(
        answer["result"]["_meta"]["neore/modelChanged"],
        json!({ "from": "anthropic:m9", "to": "anthropic:m1" })
    );

    // The next prompt goes where the person's session was, and nowhere else.
    client.drive(&id, "go on", true);
    assert_eq!(anthropic.posts().len(), 1);
    assert_eq!(anthropic.posts()[0]["model"], "m1");
    assert!(openai.posts().is_empty(), "{:?}", openai.posts());
}

#[test]
fn a_saved_model_whose_provider_offers_no_model_is_refused_and_the_record_stays_as_it_was() {
    let (_dir, saved) = folder("model-no-provider-model");
    // A turn cut off while its call ran: a load that goes through repairs the record, so a refusal that leaves it alone shows.
    let id = saved_as(
        &saved,
        vec![
            config_line("anthropic:m9"),
            prompt("run the thing"),
            reply(vec![
                json!({ "type": "text", "text": "running it" }),
                call("c1"),
            ]),
            start("c1"),
        ],
    );
    let before = the_record(&saved, &id);

    // anthropic's list arrived with nothing in it; openai's has a model, which is not the person's provider.
    let anthropic = Mock::start_with_models(r#"{"data":[]}"#, vec![]);
    let openai = Mock::start(vec![]);
    let mut client = Client::start(two_providers(&anthropic, &openai, &saved));

    initialize(&mut client);

    let answer = load(&mut client, &id);

    assert_eq!(answer["error"]["code"], -32603, "{answer}");
    assert_eq!(answer["error"]["data"]["reason"], "model_unavailable");
    assert_eq!(answer["error"]["data"]["provider"], "anthropic");
    assert!(answer.get("result").is_none(), "{answer}");
    assert!(
        client.updates().is_empty(),
        "nothing is replayed to a refused load"
    );
    assert_eq!(the_record(&saved, &id), before, "the record was written");
    assert!(anthropic.posts().is_empty() && openai.posts().is_empty());

    // Nothing was spent on the session: once its provider offers a model again, it loads and its record is repaired.
    let again = Mock::start(vec![]);
    let (config, _) = agent(&again, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);

    let answer = load(&mut client, &id);

    assert!(answer["result"].is_object(), "{answer}");
    assert_eq!(
        answer["result"]["configOptions"][0]["currentValue"],
        "anthropic:m1"
    );
    assert_ne!(
        the_record(&saved, &id),
        before,
        "a load that went through repairs it"
    );
}

#[test]
fn a_saved_model_of_a_provider_that_is_not_set_up_or_that_names_none_is_refused_not_moved_to_another_provider(
) {
    for saved_model in ["anthropic:m1", "m9"] {
        let (_dir, saved) = folder("model-unknown-provider");
        let id = saved_as(
            &saved,
            vec![config_line(saved_model), prompt("hi"), said("hello"), end()],
        );
        let before = the_record(&saved, &id);
        let openai = Mock::start(vec![]);
        let (mut config, _) = agent(&openai, &saved);

        // Only openai is set up now.
        config.providers = vec![Arc::new(OpenAi::new(&openai.url, None, limits()).unwrap())];

        let mut client = Client::start(config);

        initialize(&mut client);

        let answer = load(&mut client, &id);

        assert_eq!(answer["error"]["code"], -32603, "{saved_model}: {answer}");
        assert_eq!(answer["error"]["data"]["reason"], "model_unavailable");
        assert_eq!(the_record(&saved, &id), before);
        assert!(client.updates().is_empty());
    }
}

#[test]
fn a_saved_model_stays_while_its_providers_list_is_down_even_when_another_provider_lists() {
    let (_dir, saved) = folder("model-list-down-two");
    let id = saved_as(
        &saved,
        vec![
            config_line("anthropic:m9"),
            prompt("hi"),
            said("hello"),
            end(),
        ],
    );
    let anthropic = Mock::start_unlisted(vec![a_text("still here", "end_turn")]);
    let openai = Mock::start(vec![]);
    let mut client = Client::start(two_providers(&anthropic, &openai, &saved));

    initialize(&mut client);

    let answer = load(&mut client, &id);

    assert_eq!(
        answer["result"]["configOptions"][0]["currentValue"], "anthropic:m9",
        "{answer}"
    );
    assert!(answer["result"].get("_meta").is_none());
    client.drive(&id, "go on", true);
    assert_eq!(anthropic.posts()[0]["model"], "m9");
    assert!(openai.posts().is_empty());
}

#[test]
fn a_record_that_stopped_being_saved_says_so_and_a_later_load_is_refused() {
    let (_dir, saved) = folder("stopped");
    let id = saved_as(
        &saved,
        vec![
            config_line("anthropic:m1"),
            prompt("hi"),
            said("hello"),
            end(),
        ],
    );

    // Fill the file as a long session would, to the point where the agent's next line does not fit.
    for size in [1_000_000, 10_000, 100] {
        let pad = json!({ "t": "note", "pad": "x".repeat(size) });

        while saved.append(&id, &pad).unwrap() == Appended::Written {}
    }

    let mock = Mock::start(vec![a_text("ok", "end_turn")]);
    let (config, _) = agent(&mock, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);
    assert!(load(&mut client, &id)["result"].is_object());
    // The session goes on, and is not saved any more.
    assert_eq!(stop_reason(&client.drive(&id, "go on", true)), "end_turn");
    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(5)));

    let file = std::fs::read_to_string(saved.path().join(format!("{id}.jsonl"))).unwrap();
    let last: Value = serde_json::from_str(file.lines().last().unwrap()).unwrap();

    assert_eq!(last["t"], "stopped");
    assert!(file.len() as u64 <= MAX_FILE);

    // The record is not complete: loading it is an error, so the host opens a new session instead of answering with an old
    // conversation.
    let again = Mock::start(vec![]);
    let (config, _) = agent(&again, &saved);
    let mut client = Client::start(config);

    initialize(&mut client);

    let answer = load(&mut client, &id);

    assert_eq!(answer["error"]["code"], -32603, "{answer}");
    assert!(answer["error"]["message"]
        .as_str()
        .unwrap()
        .contains("not complete"));
}

#[test]
fn no_secret_is_in_a_record_not_the_key_not_the_token_and_not_the_environment_of_a_server() {
    let (_dir, saved) = folder("secrets");
    let mock = Mock::start(vec![
        a_tool(
            "c1",
            "say",
            &json!({ "say": format!("the key is {PLANTED_KEY}") }).to_string(),
            "tool_use",
        ),
        a_text(&format!("and the token is {PLANTED_TOKEN}"), "end_turn"),
    ]);
    let (mut config, _) = agent(&mock, &saved);

    config.scrub = Scrubber::new([PLANTED_KEY.to_owned(), PLANTED_TOKEN.to_owned()]);

    let mut client = Client::start(config);

    initialize(&mut client);

    let new = client.request(
        "session/new",
        json!({ "cwd": "/work", "mcpServers": [{
            "name": "s", "command": "c", "args": [],
            "env": [{ "name": "ANTHROPIC_API_KEY", "value": PLANTED_KEY }, { "name": "T", "value": PLANTED_TOKEN }],
        }] }),
    );
    let session = client.response(new)["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // The person's own words carry both too, and the model's call and its text.
    client.drive(
        &session,
        &format!("my key is {PLANTED_KEY} and my token {PLANTED_TOKEN}"),
        true,
    );

    let text = std::fs::read_to_string(saved.path().join(format!("{session}.jsonl"))).unwrap();

    for secret in [PLANTED_KEY, PLANTED_TOKEN] {
        assert!(
            !text.contains(secret),
            "a planted value is in the record ({} bytes long)",
            text.len()
        );
    }

    // Nothing from the request that opened the session, and the record is still the conversation.
    assert!(!text.contains("mcpServers") && !text.contains("ANTHROPIC_API_KEY"));
    assert!(text.contains("my key is") && text.contains("the key is"));
}

#[test]
fn a_result_far_over_the_limit_is_cut_in_the_record_and_a_long_prompt_too() {
    let (_dir, saved) = folder("long-fields");
    let big = "x".repeat(600_000);
    let mock = Mock::start(vec![
        a_tool("c1", "say", &json!({ "say": big }).to_string(), "tool_use"),
        a_text("done", "end_turn"),
    ]);
    let (config, _) = agent(&mock, &saved);
    let mut client = Client::start(config);
    let session = client.open();

    client.drive(&session, &big, true);

    // Every line of the record is within the limit of a field, however large what the model and the person sent.
    let file = std::fs::read_to_string(saved.path().join(format!("{session}.jsonl"))).unwrap();

    for line in file.lines() {
        assert!(line.len() < 600_000, "a line of {} bytes", line.len());
    }

    assert!(file.contains("were cut from the saved copy"));
}

#[test]
fn the_binary_offers_load_session_and_sweeps_what_is_past_the_retention_cap_at_start() {
    let (_dir, saved) = folder("binary");
    let (old, fresh) = (new_session_id(), new_session_id());

    for id in [&old, &fresh] {
        saved.create(id, &header(id)).unwrap();
    }

    let aged = |id: &str, age: Duration| {
        std::fs::OpenOptions::new()
            .write(true)
            .open(saved.path().join(format!("{id}.jsonl")))
            .unwrap()
            .set_modified(SystemTime::now() - age)
            .unwrap();
    };

    aged(&old, RETENTION + Duration::from_secs(3600));
    aged(&fresh, RETENTION - Duration::from_secs(3600));

    let root = TestDir::new(&format!("saved-binary-root-{}", new_session_id())).canonical();
    let mut run = Run::start(Start {
        env: vec![
            (
                "NEORE_AGENT_SESSIONS_DIR",
                saved.path().to_string_lossy().into_owned(),
            ),
            ("ANTHROPIC_API_KEY", PLANTED_KEY.into()),
        ],
        // A start names its folder (a bare one is refused).
        policy: Some(serde_json::json!({ "dataDir": null, "roots": [root.path()] })),
        ..Start::default()
    });
    let init = run.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    assert_eq!(
        run.answer(init)["result"]["agentCapabilities"]["loadSession"],
        true
    );
    assert_eq!(saved.ids(), vec![fresh]);
}

// What a session cost is saved with it, so a loaded one goes on counting from there.

/// The agent with a price: a reply of `a_text` or `a_tool` (10 tokens in, 5 out) then costs [`CALL`] dollars.
fn priced(mock: &Mock, folder: &Folder) -> Config {
    let mut config = agent(mock, folder).0;

    config.price = Some((3e-6, 15e-6));

    config
}

const CALL: f64 = 0.000105;

/// The cost of each usage update so far, `None` for one that names none.
fn costs(client: &Client) -> Vec<Option<f64>> {
    client
        .updates()
        .iter()
        .filter(|update| update["sessionUpdate"] == "usage_update")
        .map(|update| update["cost"]["amount"].as_f64())
        .collect()
}

/// Loads `session` in a new process that answers one more prompt with text, and gives that process.
fn gone_on(saved: &Folder, session: &str) -> Client {
    let mock = Mock::start(vec![a_text("more", "end_turn")]);
    let mut client = Client::start(priced(&mock, saved));

    initialize(&mut client);
    load(&mut client, session);
    client.drive(session, "go on", true);

    client
}

#[test]
fn a_loaded_session_goes_on_from_what_it_had_cost() {
    let (_dir, saved) = folder("cost");
    let mock = Mock::start(vec![
        a_tool("c1", "say", r#"{"say":"hello"}"#, "tool_use"),
        a_text("all done", "end_turn"),
    ]);
    let mut client = Client::start(priced(&mock, &saved));
    let session = client.open();

    client.drive(&session, "first", true);
    assert_eq!(costs(&client), [Some(CALL), Some(2.0 * CALL)]);
    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(5)));

    assert_eq!(costs(&gone_on(&saved, &session)), [Some(3.0 * CALL)]);
    assert_eq!(costs(&gone_on(&saved, &session)), [Some(4.0 * CALL)]);
}

#[test]
fn an_empty_reply_that_is_asked_for_again_was_paid_for_too() {
    let (_dir, saved) = folder("cost-empty");
    let mock = Mock::start(vec![a_text("", "end_turn"), a_text("there", "end_turn")]);
    let mut client = Client::start(priced(&mock, &saved));
    let session = client.open();

    client.drive(&session, "first", true);
    assert_eq!(costs(&client), [Some(CALL), Some(2.0 * CALL)]);
}

#[test]
fn a_turn_that_was_cut_off_keeps_what_its_calls_cost() {
    let (_dir, saved) = folder("cost-cut-off");
    let mock = Mock::start(vec![a_tool("g1", "gate", "{}", "tool_use")]);
    let mut config = priced(&mock, &saved);
    let (running, let_go) = gate(&mut config);
    let mut client = Client::start(config);
    let session = client.open();

    client.prompt(&session, "open the gate");
    running.recv_timeout(WAIT).expect("the call did not start");
    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(15)));
    let_go.send(()).unwrap();

    assert_eq!(costs(&gone_on(&saved, &session)), [Some(2.0 * CALL)]);
}

#[test]
fn a_record_whose_replies_have_no_cost_claims_none_for_the_session() {
    let (_dir, saved) = folder("cost-unknown");
    // An older build saved the first turn, and in the second record a turn after one of this build's.
    let old = saved_as(
        &saved,
        vec![config_line("anthropic:m1"), prompt("one"), said("1"), end()],
    );
    let mixed = saved_as(
        &saved,
        vec![
            config_line("anthropic:m1"),
            prompt("one"),
            json!({ "t": "cost", "picoUsd": 105_000_000 }),
            said("1"),
            end(),
            prompt("two"),
            said("2"),
            end(),
        ],
    );

    for session in [old, mixed] {
        let client = gone_on(&saved, &session);
        let update = client
            .updates()
            .into_iter()
            .find(|update| update["sessionUpdate"] == "usage_update")
            .unwrap();

        assert!(update.get("cost").is_none(), "{update}");
        assert!(update["_meta"]["neore/costUnknown"].is_string(), "{update}");
        // It stays so: the replies with no cost are still in the record.
        assert_eq!(costs(&gone_on(&saved, &session)), [None]);
    }
}
