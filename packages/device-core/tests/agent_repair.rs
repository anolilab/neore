//! A tool call that is nearly right (a name in another case or another common name, an argument of the other JSON type)
//! runs as the model meant it, says so in its result, and is shown to the person as it will run. A call that is right, or
//! that cannot be repaired, is exactly as before.
//!
//! `cargo test --no-default-features --features agent --test agent_repair`
#![cfg(feature = "agent")]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use acp_client::{stop_reason, Client};
use device_core::agent::{Ctx, Tool, ToolSpec};
use model_mock::{a_reply_of, a_text, a_tool, config, tool_results, Mock};
use serde_json::{json, Value};

/// A tool with a schema of its own that records what it was asked to do.
struct Probe {
    name: &'static str,
    ran: Arc<Mutex<Vec<Value>>>,
    asks: bool,
}

impl Tool for Probe {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: self.name.into(),
            description: "a test tool".into(),
            schema: json!({ "type": "object", "properties": {
                "path": { "type": "string" },
                "command": { "type": "string" },
                "limit": { "type": "integer" },
                "all": { "type": "boolean" },
                "options": { "type": "object", "properties": { "depth": { "type": "integer" } } },
            } }),
        }
    }

    fn needs_permission(&self, _: &Ctx, _: &Value) -> bool {
        self.asks
    }

    fn run(&self, _: &Ctx, input: Value, _: &AtomicBool) -> Result<String, String> {
        self.ran.lock().unwrap().push(input);

        Ok("done".into())
    }
}

fn with(
    client_config: &mut device_core::agent::Config,
    name: &'static str,
    asks: bool,
) -> Arc<Mutex<Vec<Value>>> {
    let ran = Arc::new(Mutex::new(Vec::new()));

    client_config.tools.push(Arc::new(Probe {
        name,
        ran: Arc::clone(&ran),
        asks,
    }));

    ran
}

fn one_call(
    name: &str,
    args: &str,
    tools: &[(&'static str, bool)],
) -> (Mock, Vec<Arc<Mutex<Vec<Value>>>>, String) {
    let mock = Mock::start(vec![
        a_tool("t1", name, args, "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);
    let ran: Vec<_> = tools
        .iter()
        .map(|(name, asks)| with(&mut config, name, *asks))
        .collect();
    let mut client = Client::start(config);
    let session = client.open();
    let answer = client.drive(&session, "go", true);

    assert_eq!(stop_reason(&answer), "end_turn");

    let text = tool_results(&mock)
        .into_iter()
        .map(|(text, _)| text)
        .collect::<Vec<_>>()
        .join("\n");

    (mock, ran, text)
}

#[test]
fn a_call_that_is_right_is_run_and_answered_exactly_as_before() {
    let args = r#"{"path":"a.txt","limit":3,"all":true,"options":{"depth":2}}"#;
    let (_, ran, text) = one_call("echo", args, &[("echo", false)]);

    assert_eq!(
        *ran[0].lock().unwrap(),
        [serde_json::from_str::<Value>(args).unwrap()]
    );
    assert_eq!(text, "done");
}

#[test]
fn a_name_in_another_case_runs_and_the_result_says_how_it_was_called() {
    let (_, ran, text) = one_call("ECHO", r#"{"path":"a"}"#, &[("echo", false)]);

    assert_eq!(*ran[0].lock().unwrap(), [json!({ "path": "a" })]);
    assert_eq!(text, "done\n\n[called as ECHO; ran as echo]");
}

#[test]
fn another_common_name_reaches_the_tool_it_means() {
    let (_, ran, text) = one_call("shell", r#"{"command":"ls"}"#, &[("bash", false)]);

    assert_eq!(*ran[0].lock().unwrap(), [json!({ "command": "ls" })]);
    assert_eq!(text, "done\n\n[called as shell; ran as bash]");
}

#[test]
fn arguments_of_the_other_type_are_read_as_the_schema_asks_and_told() {
    let (_, ran, text) = one_call(
        "echo",
        r#"{"path":"007","limit":"10","all":"true","options":"{\"depth\":\"2\"}","command":null}"#,
        &[("echo", false)],
    );

    // The path stays the text that was sent; the null of a command is not read as an omitted one.
    assert_eq!(
        *ran[0].lock().unwrap(),
        [
            json!({ "path": "007", "limit": 10, "all": true, "options": { "depth": 2 }, "command": null })
        ]
    );
    assert!(
        text.starts_with("done\n\n[arguments read as the schema asks: "),
        "{text}"
    );
    assert!(text.contains("limit \"10\" as 10"), "{text}");
    assert!(!text.contains("007"), "{text}");
}

#[test]
fn a_null_for_an_optional_argument_is_left_out() {
    let (_, ran, _) = one_call("echo", r#"{"path":"a","limit":null}"#, &[("echo", false)]);

    assert_eq!(*ran[0].lock().unwrap(), [json!({ "path": "a" })]);
}

#[test]
fn the_person_is_asked_about_the_call_as_it_will_run() {
    let mock = Mock::start(vec![
        a_tool("t1", "Shell", r#"{"command":"ls","limit":"5"}"#, "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);
    let ran = with(&mut config, "bash", true);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");
    let request = client.permission_request();

    assert_eq!(
        request["params"]["toolCall"]["rawInput"],
        json!({ "command": "ls", "limit": 5 })
    );
    assert!(
        ran.lock().unwrap().is_empty(),
        "nothing runs before the answer"
    );

    client.write(json!({
        "id": request["id"],
        "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
    }));

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(
        *ran.lock().unwrap(),
        [json!({ "command": "ls", "limit": 5 })]
    );
}

#[test]
fn a_declined_call_is_not_run_and_the_note_does_not_hide_the_refusal() {
    let mock = Mock::start(vec![
        a_tool("t1", "Echo", r#"{"limit":"5"}"#, "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);
    let ran = with(&mut config, "echo", true);
    let mut client = Client::start(config);
    let session = client.open();

    assert_eq!(
        stop_reason(&client.drive(&session, "go", false)),
        "end_turn"
    );
    assert!(ran.lock().unwrap().is_empty());

    let results = tool_results(&mock);

    assert!(results[0].1, "the answer is still an error");
    assert!(results[0].0.contains("declined"), "{}", results[0].0);
    assert!(
        !results[0].0.contains("called as"),
        "a call that never ran is not said to have run as anything: {}",
        results[0].0
    );
}

#[test]
fn arguments_that_are_not_json_get_the_old_error_and_the_names_of_the_tools() {
    let (_, ran, text) = one_call(
        "echo",
        "this is not json",
        &[("echo", false), ("bash", false)],
    );

    assert!(ran.iter().all(|ran| ran.lock().unwrap().is_empty()));
    assert!(text.contains("not valid JSON, so it was not run"), "{text}");
    assert!(text.ends_with("; the tools are: echo, bash"), "{text}");
}

#[test]
fn the_calls_of_one_reply_run_together_are_read_the_same_way() {
    let mock = Mock::start(vec![
        a_reply_of(&[
            ("t1".into(), "Echo", json!({ "limit": "1" })),
            (
                "t2".into(),
                "shell",
                json!({ "command": "ls", "all": "false" }),
            ),
        ]),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);

    config.parallel = true;

    let echo = with(&mut config, "echo", false);
    let bash = with(&mut config, "bash", false);
    let mut client = Client::start(config);
    let session = client.open();

    assert_eq!(stop_reason(&client.drive(&session, "go", true)), "end_turn");
    assert_eq!(*echo.lock().unwrap(), [json!({ "limit": 1 })]);
    assert_eq!(
        *bash.lock().unwrap(),
        [json!({ "command": "ls", "all": false })]
    );

    let results = tool_results(&mock);

    assert!(
        results[0]
            .0
            .starts_with("done\n\n[called as Echo; ran as echo; "),
        "{}",
        results[0].0
    );
    assert!(
        results[1]
            .0
            .starts_with("done\n\n[called as shell; ran as bash; "),
        "{}",
        results[1].0
    );
}

#[test]
fn two_tools_that_differ_only_in_case_are_not_guessed_between() {
    let (_, ran, text) = one_call("grep", "{}", &[("Grep", false), ("GREP", false)]);

    assert!(ran.iter().all(|ran| ran.lock().unwrap().is_empty()));
    assert!(text.contains("there is no tool named grep"), "{text}");
    assert!(text.contains("Grep, GREP"), "{text}");
}

#[test]
fn an_unknown_name_gets_the_error_it_always_did_with_the_valid_names() {
    let (_, ran, text) = one_call("deploy", "{}", &[("echo", false), ("bash", false)]);

    assert!(ran.iter().all(|ran| ran.lock().unwrap().is_empty()));
    assert_eq!(
        text,
        "there is no tool named deploy; the tools are: echo, bash"
    );
}

#[test]
fn an_argument_that_cannot_be_read_as_asked_goes_to_the_tool_as_sent() {
    let (_, ran, text) = one_call(
        "echo",
        r#"{"limit":"ten","all":"True","options":"{'depth': 1}"}"#,
        &[("echo", false)],
    );

    assert_eq!(
        *ran[0].lock().unwrap(),
        [json!({ "limit": "ten", "all": "True", "options": "{'depth': 1}" })]
    );
    assert_eq!(text, "done");
}
