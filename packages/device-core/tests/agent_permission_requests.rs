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

/// With the formatter arm on, a write that a formatter follows is asked about with the command shown, in a shape the fixed rules do not
/// read: it is "ask" for every rule, so a run nobody is there for can never let a formatter start.
#[test]
fn a_request_that_names_a_formatter_is_not_one_the_fixed_rules_read() {
    use device_core::agent::Arms;
    use device_core::agent_policy::AgentPolicy;

    let dir = folder("agent-permission-format");

    put(&dir, ".prettierrc", "{}\n");
    put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");
    put(&dir, "a.ts", "const a = 1;\n");
    put(&dir, "b.txt", "one\n");

    let kit = device_core::agent::Toolkit::with_arms(
        AgentPolicy::parse(&json!({ "roots": [&*dir], "dataDir": null }).to_string())
            .unwrap()
            .resolve(),
        Scrubber::default(),
        Arms {
            s12: true,
            ..Arms::default()
        },
    );
    let place = Place::new(dir.to_path_buf(), GitSettings::default());
    let rules = Rules {
        change_files: true,
        ..Rules::default()
    };

    for (input, formatted) in [
        (
            json!({ "path": "a.ts", "old_string": "1", "new_string": "2" }),
            true,
        ),
        (
            json!({ "path": "b.txt", "old_string": "one", "new_string": "two" }),
            false,
        ),
    ] {
        let mock = Mock::start(vec![
            a_tool("t1", "edit_file", &input.to_string(), "tool_use"),
            a_text("finished", "end_turn"),
        ]);
        let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
        let session = client.open_in(&dir.to_string_lossy());
        let prompt = client.prompt(&session, "go");
        let request = client.permission_request();
        let params = &request["params"];
        let read = read(Agent::Neore, params);
        let decision = decide(
            rules,
            &Request {
                agent: Agent::Neore,
                is_whole: true,
                own_tool: None,
                params,
            },
            &place,
        );

        if formatted {
            assert!(
                params["toolCall"]["title"]
                    .as_str()
                    .unwrap()
                    .ends_with("(then formatted by prettier)"),
                "{params}"
            );
            assert!(
                params["toolCall"]["content"].is_array()
                    && params["toolCall"]["locations"].is_array(),
                "{params}"
            );
            assert_eq!(read, None, "{params}");
            assert!(matches!(decision, Decision::Ask(_)), "{decision:?}");
        } else {
            // No formatter for the file: the bare shape, read and allowed as before.
            assert!(read.is_some(), "{params}");
            assert!(matches!(decision, Decision::Allow { .. }), "{decision:?}");
        }

        client.write(json!({
            "id": request["id"],
            "result": { "outcome": { "outcome": "selected", "optionId": "reject" } },
        }));
        client.response(prompt);
    }
}

/// A write that is asked about whole without a formatter is not refused for being too large to show because a formatter's command
/// would be shown with it: it is asked bare, and nothing is formatted. A patch, which is always shown, is refused as before.
#[test]
fn a_large_write_is_asked_bare_when_only_the_formatters_command_makes_it_too_large() {
    use device_core::agent::Arms;
    use device_core::agent_policy::AgentPolicy;

    let dir = folder("agent-permission-format-large");

    put(&dir, ".prettierrc", "{}\n");
    put(
        &dir,
        "node_modules/.bin/prettier",
        "#!/bin/sh\ntouch ran.marker\ncat\n",
    );

    let kit = device_core::agent::Toolkit::with_arms(
        AgentPolicy::parse(&json!({ "roots": [&*dir], "dataDir": null }).to_string())
            .unwrap()
            .resolve(),
        Scrubber::default(),
        Arms {
            s12: true,
            s4a: true,
            ..Arms::default()
        },
    );
    // Under the 15 KiB the person is shown, and over it once the command is shown with it.
    let content = "a".repeat(14_800) + "\n";
    let input = json!({ "path": "big.ts", "content": content });
    let mock = Mock::start(vec![
        a_tool("t1", "write_file", &input.to_string(), "tool_use"),
        a_text("finished", "end_turn"),
    ]);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());
    let prompt = client.prompt(&session, "go");
    let request = client.permission_request();
    let call = &request["params"]["toolCall"];

    assert!(
        call.get("content").is_none() && call.get("locations").is_none(),
        "{call}"
    );
    assert_eq!(call["title"], "Write big.ts");
    assert_eq!(
        read(Agent::Neore, &request["params"]),
        Some(Asked::Change("big.ts".into()))
    );

    client.write(json!({
        "id": request["id"],
        "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
    }));
    client.response(prompt);

    assert_eq!(
        std::fs::read_to_string(dir.join("big.ts")).unwrap(),
        content,
        "written as it was, not formatted"
    );
    assert!(!dir.join("ran.marker").exists(), "no command was run");
}
