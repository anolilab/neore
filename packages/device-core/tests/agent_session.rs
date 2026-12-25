//! The first-party agent driven over ACP in the process, against a scripted model: a request for permission, a cancel,
//! the end of the input, and the recorded-session replay.
//!
//! `cargo test --no-default-features --features agent --test agent_session`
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

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use acp_client::{stop_reason, Client, Sink};
use device_core::agent::{Anthropic, Config, Recording, Replay, Scrubber};
use model_mock::{a_text, a_tool, limits, tool_results, Mock, KEY};
use serde_json::json;
use toolkit::{agent, folder, kit};
use wait::{running, wait_for};

#[test]
fn the_secret_file_read_waits_for_the_answer_and_never_runs_when_refused() {
    let dir = folder("tools-secretask");

    std::fs::write(dir.join(".env"), "TOKEN=plain-env-contents").unwrap();

    for allow in [false, true] {
        let mock = Mock::start(vec![
            a_tool("t1", "read_file", r#"{"path":".env"}"#, "tool_use"),
            a_text("finished", "end_turn"),
        ]);
        let kit = kit(&dir);
        let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
        let session = client.open_in(&dir.to_string_lossy());
        let id = client.prompt(&session, "read the env file");
        let request = client.permission_request();

        assert_eq!(request["params"]["toolCall"]["title"], "Read .env");

        // Until it is answered: no second model call, and the call is shown as pending, never running or done.
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(mock.posts().len(), 1);
        assert!(
            !client
                .updates()
                .iter()
                .any(|update| update["toolCallId"] == "t1"
                    && matches!(update["status"].as_str(), Some("in_progress" | "completed"))),
            "the file was read before the answer"
        );

        client.write(json!({
            "id": request["id"],
            "result": { "outcome": { "outcome": "selected", "optionId": if allow { "allow" } else { "reject" } } },
        }));

        assert_eq!(stop_reason(&client.response(id)), "end_turn");

        let (text, is_error) = tool_results(&mock).remove(0);

        if allow {
            assert!(text.contains("plain-env-contents") && !is_error, "{text}");
        } else {
            assert!(
                text.contains("declined") && !text.contains("plain-env-contents") && is_error,
                "{text}"
            );
        }
    }
}

#[test]
fn a_tool_result_is_scrubbed_and_project_instructions_lead_the_session() {
    let dir = folder("tools-scrub");

    std::fs::write(dir.join("notes.txt"), format!("the key is {KEY} ok")).unwrap();
    std::fs::write(
        dir.join("AGENTS.md"),
        "Run the formatter before you finish.",
    )
    .unwrap();
    std::fs::write(dir.join("CLAUDE.md"), "NOT USED WHEN AGENTS.md EXISTS").unwrap();

    let mock = Mock::start(vec![
        a_tool("t1", "read_file", r#"{"path":"notes.txt"}"#, "tool_use"),
        a_text("finished", "end_turn"),
    ]);
    let kit = kit(&dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::new([KEY.to_owned()])));
    let session = client.open_in(&dir.to_string_lossy());

    client.drive(&session, "what does the note say", true);

    let (text, _) = tool_results(&mock).remove(0);

    assert!(
        text.contains("[secret removed]") && !text.contains(KEY),
        "{text}"
    );

    let system = mock.posts()[0]["system"].to_string();

    assert!(
        system.contains("Run the formatter"),
        "the project's instructions lead the session: {system}"
    );
    assert!(
        !system.contains("NOT USED"),
        "AGENTS.md wins over CLAUDE.md"
    );
}

// --- (i) cancel ---------------------------------------------------------------------------------------------------

#[test]
fn a_cancel_leaves_no_tool_process_of_the_turn_running() {
    let dir = folder("tools-cancel");
    let command = "(sleep 7321 &) ; sleep 7322";
    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "bash",
            &json!({ "command": command }).to_string(),
            "tool_use",
        ),
        a_text("never reached", "end_turn"),
    ]);
    let kit = kit(&dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());
    let id = client.prompt(&session, "run it");
    let request = client.permission_request();

    client.write(json!({ "id": request["id"], "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));

    // The control: the processes are really there.
    wait_for("the command did not start", || {
        running("sleep 7322") && running("sleep 7321")
    });

    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    assert_eq!(stop_reason(&client.response(id)), "cancelled");

    // The group is killed before the answer goes out; allow the system a moment to remove the dead.
    wait_for("a tool process outlived the cancel", || {
        !running("sleep 7322") && !running("sleep 7321")
    });
}

#[test]
fn a_cancel_while_the_permission_request_is_open_starts_nothing() {
    let dir = folder("tools-cancel-ask");
    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "bash",
            &json!({ "command": "sleep 7331" }).to_string(),
            "tool_use",
        ),
        a_text("never reached", "end_turn"),
    ]);
    let kit = kit(&dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());
    let id = client.prompt(&session, "run it");
    let request = client.permission_request();

    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    assert_eq!(stop_reason(&client.response(id)), "cancelled");

    // A late allow changes nothing.
    client.write(json!({ "id": request["id"], "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
    std::thread::sleep(Duration::from_millis(500));
    assert!(!running("sleep 7331"));
}

#[test]
fn ending_the_input_ends_a_running_tool_process() {
    let dir = folder("tools-eof");
    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "bash",
            &json!({ "command": "sleep 7341" }).to_string(),
            "tool_use",
        ),
        a_text("never reached", "end_turn"),
    ]);
    let kit = kit(&dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());

    client.prompt(&session, "run it");

    let request = client.permission_request();

    client.write(json!({ "id": request["id"], "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));
    wait_for("the command did not start", || running("sleep 7341"));
    client.close_input();
    assert!(client.has_stopped(Duration::from_secs(10)));
    wait_for("a tool process outlived the end of the session", || {
        !running("sleep 7341")
    });
}

// --- (f) recorded-session replay ------------------------------------------------------------------------------------

#[test]
fn a_recorded_session_replays_and_a_changed_tool_result_is_caught() {
    let dir = folder("tools-replay");
    let lines = Sink::default();

    std::fs::write(dir.join("a.txt"), "alpha\nbeta\n").unwrap();

    // Record: a real turn with a tool call, through the provider boundary. The reply carries a key, which is scrubbed.
    {
        let mock = Mock::start(vec![
            a_tool("t1", "read_file", r#"{"path":"a.txt"}"#, "tool_use"),
            a_text(&format!("beta is second; key {KEY}"), "end_turn"),
        ]);
        let recording = Recording::new(
            Arc::new(Anthropic::new(&mock.url, KEY.into(), limits()).unwrap()),
            Box::new(lines.clone()),
            Scrubber::new([KEY.to_owned()]),
        );
        let kit = kit(&dir);
        let mut config = Config::new(vec![Arc::new(recording)]);

        config.tools = kit.tools();

        let mut client = Client::start(config);
        let session = client.open_in(&dir.to_string_lossy());

        assert_eq!(
            stop_reason(&client.drive(&session, "what is second", true)),
            "end_turn"
        );
    }

    let recorded = lines.text();

    assert_eq!(
        recorded.lines().count(),
        4,
        "two requests and two replies: {recorded}"
    );
    assert!(
        !recorded.contains(KEY) && recorded.contains("[secret removed]"),
        "{recorded}"
    );

    let replay = |dir: &Path| {
        let replay = Arc::new(Replay::new("anthropic", &recorded).unwrap());
        let kit = kit(dir);
        let mut config = Config::new(vec![replay.clone()]);

        config.tools = kit.tools();

        let mut client = Client::start(config);
        let session = client.open_in(&dir.to_string_lossy());
        let id = client.prompt(&session, "what is second");
        let answer = client.response(id);

        (client.text(), answer, replay.remaining())
    };

    // Same harness, same inputs: the conversation comes back and nothing is left over.
    let (text, answer, left) = replay(&dir);

    assert_eq!(stop_reason(&answer), "end_turn");
    assert!(
        text.contains("beta is second") && answer["result"]["_meta"].is_null(),
        "{text}"
    );
    assert_eq!(left, 0);

    // A tool that returns something else (here the file reads differently) is caught at the next request.
    std::fs::write(dir.join("a.txt"), "alpha\nBROKEN\n").unwrap();

    let (text, answer, _) = replay(&dir);

    assert!(
        answer["result"]["_meta"]["neore/turnFailed"]["reason"].is_string(),
        "{answer}"
    );
    assert!(text.contains("replay diverged at call 2"), "{text}");
}
