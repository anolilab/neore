//! What Neore's own agent sends when it asks, read by the rules for such requests: the shapes `src/request_rules/reader.rs` knows are the ones it sends.
//!
//! `cargo test --no-default-features --features agent --test agent_permission_requests`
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

use acp_client::Client;
use device_core::agent::Scrubber;
use device_core::request_rules::{
    decide, read, Agent, Asked, Decision, GitSettings, Place, Request, Rules,
};
use model_mock::{a_text, a_tool, Mock};
use serde_json::{json, Value};
use toolkit::{agent, armed, folder, put};

/// The agent's request for one call, answered with its allow option once `judge` has looked at it; what `judge` said, when the turn is over.
fn asked_for<T>(
    dir: &std::path::Path,
    tool: &str,
    input: &Value,
    judge: impl FnOnce(&Value) -> T,
) -> T {
    let mock = Mock::start(vec![
        a_tool("t1", tool, &input.to_string(), "tool_use"),
        a_text("finished", "end_turn"),
    ]);
    let kit = armed(dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());
    let prompt = client.prompt(&session, "go");
    let request = client.permission_request();
    let judged = judge(&request["params"]);

    client.write(json!({
        "id": request["id"],
        "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
    }));
    client.response(prompt);

    judged
}

#[test]
fn its_requests_read_as_what_they_are() {
    let dir = folder("agent-permission-requests");

    put(&dir, "src/a.txt", "one\n");
    put(&dir, ".env", "A=1");

    let absolute = dir.join("src/new.txt").to_string_lossy().into_owned();

    for (tool, input, expected) in [
        (
            "write_file",
            json!({ "content": "x", "path": "src/new.txt" }),
            Some(Asked::Change("src/new.txt".into())),
        ),
        (
            "write_file",
            json!({ "content": "x", "path": absolute }),
            Some(Asked::Change(absolute.clone())),
        ),
        (
            "edit_file",
            json!({ "new_string": "1", "old_string": "one", "path": "src/a.txt" }),
            Some(Asked::Change("src/a.txt".into())),
        ),
        (
            "edit_file",
            json!({ "new_string": "1", "old_string": "one", "path": "src/a.txt", "replace_all": true }),
            Some(Asked::Change("src/a.txt".into())),
        ),
        (
            "bash",
            json!({ "command": "ls -la", "timeout": 5 }),
            Some(Asked::Command("ls -la".into())),
        ),
        // What the model adds stays in the request, and nobody has said what it means.
        (
            "write_file",
            json!({ "content": "x", "mode": "0755", "path": "src/new.txt" }),
            None,
        ),
        (
            "apply_patch",
            json!({ "changes": [{ "content": "x", "path": "src/patched.txt" }] }),
            None,
        ),
        ("read_file", json!({ "path": ".env" }), None),
    ] {
        let params = asked_for(&dir, tool, &input, Value::clone);

        assert_eq!(
            read(Agent::Neore, &params),
            expected,
            "{tool} {input}: {params}"
        );
    }
}

/// The file the rule judged is the one the agent writes, however the model writes its path.
#[test]
fn the_file_that_was_judged_is_the_file_that_is_written() {
    let dir = folder("agent-permission-kept");
    let place = Place::new(dir.to_path_buf(), GitSettings::default());
    let rules = Rules {
        change_files: true,
        ..Rules::default()
    };

    put(&dir, "src/a.txt", "one\n");

    for (path, written, is_allowed) in [
        ("notes.txt", "notes.txt", true),
        ("src/new.txt", "src/new.txt", true),
        (".envrc", ".envrc", false),
        (" .envrc", ".envrc", false),
        ("./.envrc", ".envrc", false),
        ("src/../.envrc", ".envrc", false),
    ] {
        let input = json!({ "content": "x", "path": path });
        let decision = asked_for(&dir, "write_file", &input, |params| {
            let request = Request {
                agent: Agent::Neore,
                is_whole: true,
                own_tool: None,
                params,
            };

            assert!(!dir.join(written).exists(), "{path:?} is asked about first");
            decide(rules, &request, &place)
        });

        assert_eq!(
            matches!(decision, Decision::Allow { .. }),
            is_allowed,
            "{path:?}: {decision:?}"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join(written)).unwrap(),
            "x",
            "{path:?}"
        );
        std::fs::remove_file(dir.join(written)).unwrap();
    }
}
