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
use device_core::request_rules::{decide, read, Agent, Asked, Decision, Place, Request, Rules};
use model_mock::{a_text, a_tool, Mock};
use serde_json::{json, Value};
use toolkit::{agent, armed, folder, put};

/// The parameters of the request the agent makes for one call.
fn asked_for(dir: &std::path::Path, tool: &str, input: &Value) -> Value {
    let mock = Mock::start(vec![
        a_tool("t1", tool, &input.to_string(), "tool_use"),
        a_text("finished", "end_turn"),
    ]);
    let kit = armed(dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());

    client.prompt(&session, "go");

    client.permission_request()["params"].clone()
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
            Asked::Change("src/new.txt".into()),
        ),
        (
            "write_file",
            json!({ "content": "x", "path": absolute }),
            Asked::Change(absolute.clone()),
        ),
        (
            "edit_file",
            json!({ "new_string": "1", "old_string": "one", "path": "src/a.txt" }),
            Asked::Change("src/a.txt".into()),
        ),
        (
            "edit_file",
            json!({ "new_string": "1", "old_string": "one", "path": "src/a.txt", "replace_all": true }),
            Asked::Change("src/a.txt".into()),
        ),
        (
            "bash",
            json!({ "command": "ls -la", "timeout": 5 }),
            Asked::Command("ls -la".into()),
        ),
        // What the model adds stays in the request, and nobody has said what it means.
        (
            "write_file",
            json!({ "content": "x", "mode": "0755", "path": "src/new.txt" }),
            Asked::Unknown,
        ),
        (
            "apply_patch",
            json!({ "changes": [{ "content": "x", "path": "src/new.txt" }] }),
            Asked::Unknown,
        ),
        ("read_file", json!({ "path": ".env" }), Asked::Unknown),
    ] {
        let params = asked_for(&dir, tool, &input);

        assert_eq!(
            read(Agent::Neore, &params, None),
            expected,
            "{tool} {input}: {params}"
        );
    }
}

/// The file the rule judged is the one the agent writes, a blank before its name included.
#[test]
fn a_kept_file_is_asked_about_however_the_model_writes_it() {
    let dir = folder("agent-permission-kept");
    let place = Place::new(dir.to_path_buf(), Vec::new());
    let rules = Rules {
        change_files: true,
        ..Rules::default()
    };

    for (path, is_allowed) in [
        ("notes.txt", true),
        (".envrc", false),
        (" .envrc", false),
        ("./.envrc", false),
        ("src/../.envrc", false),
    ] {
        let params = asked_for(&dir, "write_file", &json!({ "content": "x", "path": path }));
        let request = Request {
            agent: Agent::Neore,
            is_whole: true,
            own_tool: None,
            params: &params,
        };

        assert_eq!(
            matches!(decide(rules, &request, &place), Decision::Allow { .. }),
            is_allowed,
            "{path:?}"
        );
    }
}
