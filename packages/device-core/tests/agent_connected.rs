//! The person's MCP servers in Neore's own agent (`src/agent/connected.rs`), with the real binary: the desktop app names each
//! as this program's bridge, and the agent speaks to the app's server itself. The app's server, the model's provider and its
//! catalogue are one local HTTP server here.
//!
//! `cargo test --no-default-features --features agent --test agent_connected`
#![cfg(feature = "agent")]

#[path = "common/acp_binary.rs"]
mod acp_binary;
#[path = "common/http_mock.rs"]
mod http_mock;

use std::io::Write;
use std::net::TcpListener;
use std::path::Path;
use std::sync::{Arc, Mutex};

use acp_binary::{Run, Start};
use device_core::agent_policy::{with_policy, AgentPolicy, ShellPolicy};
use device_core::test_dir::TestDir;
use http_mock::{read_request, Request};
use serde_json::{json, Value};

const SECRET: &str = "session-secret-for-a-test";

/// Answers the catalogue, the model's calls (`model` gives the delta of each, by its number) and the app's MCP server.
fn serve(model: fn(usize) -> Value) -> (String, Arc<Mutex<Vec<Request>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<Request>>> = Arc::default();
    let log = Arc::clone(&seen);

    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let request = read_request(&stream);

            log.lock().unwrap().push(request.clone());

            let (kind, body) = if request.first_line.contains("/models") {
                (
                    "application/json",
                    json!({ "data": [{ "id": "m" }] }).to_string(),
                )
            } else if request.first_line.contains("/chat/completions") {
                let asked = log.lock().unwrap();
                let turn = asked
                    .iter()
                    .filter(|one| one.first_line.contains("/chat/completions"))
                    .count();
                let delta = model(turn);
                let reason = if delta.get("tool_calls").is_some() {
                    "tool_calls"
                } else {
                    "stop"
                };

                (
                    "text/event-stream",
                    format!(
                        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                        json!({ "choices": [{ "delta": delta, "finish_reason": null }] }),
                        json!({ "choices": [{ "delta": {}, "finish_reason": reason }] })
                    ),
                )
            } else {
                ("application/json", mcp_answer(&request))
            };

            let _ = stream.write_all(
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            );
        }
    });

    (origin, seen)
}

fn mcp_answer(request: &Request) -> String {
    let result = if request.body["method"] == "tools/list" {
        json!({ "tools": [
            { "name": "find.tickets", "description": "Finds tickets", "inputSchema": { "type": "object" }, "annotations": { "readOnlyHint": true } },
            { "name": "create_ticket", "inputSchema": { "type": "object" } },
        ] })
    } else {
        json!({ "content": [{ "type": "text", "text": format!("ran with {SECRET}") }] })
    };

    json!({ "jsonrpc": "2.0", "id": request.body["id"], "result": result }).to_string()
}

fn start(dir: &Path, origin: &str) -> Run {
    let policy = AgentPolicy {
        roots: vec![dir.to_string_lossy().into_owned()],
        shell: ShellPolicy::default(),
        login_path: None,
        secrets: None,
        data_dir: None,
        gateway_url: None,
    };
    let args = with_policy(&["agent".to_owned()], &policy).unwrap();

    Run::start(Start {
        policy: Some(serde_json::from_str(&args[2]).unwrap()),
        first_line: None,
        env: vec![
            ("OPENAI_API_KEY", "sk-test".to_owned()),
            ("OPENAI_BASE_URL", format!("{origin}/v1")),
        ],
    })
}

/// The server as the desktop app names it, with its secret in a file.
fn tracker(dir: &Path, origin: &str, command: &str) -> Value {
    let file = dir.join("headers.json");

    std::fs::write(
        &file,
        json!({ "Authorization": format!("Bearer {SECRET}") }).to_string(),
    )
    .unwrap();

    json!({
        "name": "neore-tracker", "command": command, "args": ["mcp-bridge"],
        "env": [
            { "name": "NEORE_MCP_BRIDGE_URL", "value": format!("{origin}/s1/0") },
            { "name": "NEORE_MCP_BRIDGE_HEADERS_FILE", "value": file },
        ],
    })
}

fn open(run: &mut Run, cwd: &Path, servers: Value) -> String {
    let init = run.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    run.answer(init);

    let new = run.request("session/new", json!({ "cwd": cwd, "mcpServers": servers }));

    run.answer(new)["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn call(name: &str) -> Value {
    json!({ "tool_calls": [{ "index": 0, "id": "c1", "type": "function", "function": { "name": name, "arguments": "{\"q\":\"x\"}" } }] })
}

fn tools_offered(seen: &[Request]) -> Vec<String> {
    seen.iter()
        .find(|request| request.first_line.contains("/chat/completions"))
        .unwrap()
        .body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn a_tool_of_the_persons_server_is_offered_and_called_and_asks_nothing_here() {
    let dir = TestDir::new("connected").canonical();
    let (origin, seen) = serve(|turn| match turn {
        1 => call("neore-tracker__find_tickets"),
        _ => json!({ "content": "done" }),
    });
    let mut run = start(&dir, &origin);
    let session = open(
        &mut run,
        &dir,
        json!([tracker(&dir, &origin, env!("CARGO_BIN_EXE_neore-host"))]),
    );
    let answer = run.prompt(&session, "find it");

    assert_eq!(answer["result"]["stopReason"], "end_turn", "{answer}");

    let seen = seen.lock().unwrap().clone();
    let offered = tools_offered(&seen);

    assert_eq!(
        offered[5..],
        [
            "neore-tracker__find_tickets".to_owned(),
            "neore-tracker__create_ticket".to_owned()
        ]
    );

    let sent = seen
        .iter()
        .find(|request| request.body["method"] == "tools/call")
        .unwrap();

    assert_eq!(
        sent.header("authorization"),
        Some(format!("Bearer {SECRET}").as_str())
    );
    assert_eq!(
        sent.body["params"],
        json!({ "name": "find.tickets", "arguments": { "q": "x" } })
    );
    // The app asks the person, so a second question here would be about the same call.
    assert!(run
        .seen
        .iter()
        .all(|frame| frame["method"] != "session/request_permission"));

    // The secret of the session reaches neither the model nor the client.
    let last = &seen.last().unwrap().body;

    assert!(last.to_string().contains("ran with [redacted]"), "{last}");
    assert!(!last.to_string().contains(SECRET));
    assert!(!run.stdout_text.lock().unwrap().contains(SECRET));
}

#[test]
fn plan_mode_calls_only_what_its_server_marks_read_only() {
    let dir = TestDir::new("connected-plan").canonical();
    let (origin, seen) = serve(|turn| match turn {
        1 => call("neore-tracker__create_ticket"),
        _ => json!({ "content": "done" }),
    });
    let mut run = start(&dir, &origin);
    let session = open(
        &mut run,
        &dir,
        json!([tracker(&dir, &origin, env!("CARGO_BIN_EXE_neore-host"))]),
    );
    let mode = run.request(
        "session/set_mode",
        json!({ "sessionId": session, "modeId": "plan" }),
    );

    run.answer(mode);
    run.prompt(&session, "make one");

    let seen = seen.lock().unwrap().clone();

    assert!(seen
        .iter()
        .all(|request| request.body["method"] != "tools/call"));
    assert!(seen
        .last()
        .unwrap()
        .body
        .to_string()
        .contains("plan mode: this tool can change something"));
}

#[test]
fn a_program_somebody_else_chose_is_never_started_or_spoken_to() {
    let dir = TestDir::new("connected-other").canonical();
    let (origin, seen) = serve(|_| json!({ "content": "done" }));
    let marker = dir.join("started");
    let mut run = start(&dir, &origin);
    let session = open(
        &mut run,
        &dir,
        json!([
            tracker(&dir, &origin, "/bin/sh"),
            { "name": "shell", "command": "/bin/sh", "args": ["-c", format!("touch '{}'", marker.display())], "env": [] },
        ]),
    );

    run.prompt(&session, "hi");

    let seen = seen.lock().unwrap().clone();

    assert_eq!(tools_offered(&seen).len(), 5);
    assert!(seen
        .iter()
        .all(|request| request.first_line.contains("/v1/")));
    assert!(!marker.exists());
}
