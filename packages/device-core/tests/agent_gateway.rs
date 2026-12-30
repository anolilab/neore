//! The gateway as the agent's model route, with the real binary started the way a starter starts it: the policy names the
//! gateway's address, the minted token is on the first line of standard input and never in the environment, and the person's
//! request for the route (`NEORE_MODEL_ROUTE=gateway`) is an ordinary variable.
//!
//! The gateway here is a local HTTP server (`http://127.0.0.1:<port>`, an address the agent accepts for this machine only)
//! that answers what the real one answers. Every token is a fake one. What the route needs (the request, the token, the
//! address) is tested where it is decided (`agent/mod.rs`); here only what needs a real process.
//!
//! `cargo test --no-default-features --features agent --test agent_gateway`
#![cfg(feature = "agent")]

#[path = "common/acp_binary.rs"]
mod acp_binary;
#[path = "common/http_mock.rs"]
mod http_mock;

use std::collections::VecDeque;
use std::io::Write;
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use acp_binary::{Run, Start};
use device_core::agent_policy::{preamble_line, with_policy, AgentPolicy, Secrets, ShellPolicy};
use device_core::agent_sessions::{new_session_id, Appended, Folder};
use device_core::test_dir::TestDir;
use http_mock::{read_request, Request};
use serde_json::{json, Value};

/// A token that is obviously fake.
const TOKEN: &str = "gk_test_planted";

/// How the fake gateway answers one chat call.
#[derive(Clone)]
enum Chat {
    /// The word "hello" as a stream that ends well.
    Text,
    /// An error status with a plain message.
    Status(u16),
    /// An error status with this body.
    Body(u16, String),
    /// This text, then the chunk the gateway ends a failed stream with: `finish_reason: "error"`, usage, `[DONE]`.
    Failed(Option<&'static str>),
    /// The word "hello", then this usage.
    Used(Value),
}

fn chunk(delta: Value, finish: Value) -> String {
    format!(
        "data: {}\n\n",
        json!({ "choices": [{ "delta": delta, "finish_reason": finish }] })
    )
}

impl Chat {
    fn answer(&self) -> (u16, &'static str, String) {
        match self {
            Chat::Text => (
                200,
                "text/event-stream",
                chunk(json!({ "content": "hello" }), json!("stop")) + "data: [DONE]\n\n",
            ),
            Chat::Used(usage) => (
                200,
                "text/event-stream",
                chunk(json!({ "content": "hello" }), json!("stop"))
                    + &format!("data: {}\n\n", json!({ "choices": [], "usage": usage }))
                    + "data: [DONE]\n\n",
            ),
            Chat::Status(status) => (
                *status,
                "application/json",
                json!({ "error": { "message": "no" } }).to_string(),
            ),
            Chat::Body(status, body) => (*status, "application/json", body.clone()),
            Chat::Failed(text) => {
                let said = text.map_or_else(String::new, |text| {
                    chunk(json!({ "content": text }), Value::Null)
                });

                (
                    200,
                    "text/event-stream",
                    said + &chunk(json!({}), json!("error"))
                        + &format!(
                            "data: {}\n\n",
                            json!({ "choices": [], "usage": { "prompt_tokens": 7, "completion_tokens": 0 } })
                        )
                        + "data: [DONE]\n\n",
                )
            }
        }
    }
}

/// What one fake gateway saw.
struct Gateway {
    origin: String,
    seen: Arc<Mutex<Vec<Request>>>,
    stop: Arc<AtomicBool>,
}

impl Drop for Gateway {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Gateway {
    /// Every chat call is answered with `chat`, whatever it is.
    fn start(chat: Chat) -> Gateway {
        Gateway::scripted(vec![chat])
    }

    /// The chat calls are answered in order; the last answer goes on for every call after it.
    fn scripted(script: Vec<Chat>) -> Gateway {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (log, halt) = (Arc::clone(&seen), Arc::clone(&stop));
        let script = Arc::new(Mutex::new(VecDeque::from(script)));

        listener.set_nonblocking(true).unwrap();
        std::thread::spawn(move || {
            while !halt.load(Ordering::SeqCst) {
                let Ok((stream, _)) = listener.accept() else {
                    std::thread::sleep(std::time::Duration::from_millis(10));

                    continue;
                };

                stream.set_nonblocking(false).unwrap();

                let request = read_request(&stream);
                let mut stream = stream;

                log.lock().unwrap().push(request.clone());

                let (status, kind, body) = if request.first_line.contains("/v1/models") {
                    catalogue()
                } else {
                    let mut script = script.lock().unwrap();
                    let chat = if script.len() > 1 {
                        script.pop_front().unwrap()
                    } else {
                        script[0].clone()
                    };

                    chat.answer()
                };

                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 {status} X\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });

        Gateway { origin, seen, stop }
    }

    fn requests(&self) -> Vec<Request> {
        self.seen.lock().unwrap().clone()
    }

    fn chats(&self) -> Vec<Request> {
        self.requests()
            .into_iter()
            .filter(|request| request.first_line.contains("/v1/chat/completions"))
            .collect()
    }
}

/// The gateway's catalogue as it lists it: 80 cheap models first, then the one that should lead (a better tier, last in the
/// gateway's own order), one with no price (a budgeted key is refused such a model) and one it marks legacy.
fn catalogue() -> (u16, &'static str, String) {
    let mut data: Vec<Value> = (0..80)
        .map(|n| {
            json!({
                "id": format!("bulk-{n:02}"), "name": "Bulk", "tier": "fast",
                "pricing": { "input_per_million": 1.0, "output_per_million": 2.0 },
            })
        })
        .collect();

    data.extend([
        json!({
            "id": "gw-model", "name": "Gateway model", "tier": "frontier", "context_window": 100_000,
            "pricing": {
                "input_per_million": 3.0, "output_per_million": 15.0,
                "cached_input_per_million": 0.3, "cache_write_per_million": 3.75,
            },
        }),
        json!({ "id": "gw-unpriced", "name": "Unpriced", "tier": "frontier" }),
        json!({
            "id": "gw-legacy", "name": "Legacy", "tier": "frontier", "legacy": true,
            "pricing": { "input_per_million": 3.0, "output_per_million": 15.0 },
        }),
    ]);

    (200, "application/json", json!({ "data": data }).to_string())
}

/// What a starter makes: the policy with the gateway's address (or without), and the first line with the token (or without).
fn start(
    dir: &std::path::Path,
    gateway_url: Option<&str>,
    line: &[(&str, &str)],
    env: Vec<(&str, String)>,
) -> Run {
    let policy = AgentPolicy {
        roots: vec![dir.to_string_lossy().into_owned()],
        shell: ShellPolicy::default(),
        login_path: None,
        secrets: Some(Secrets::Stdin),
        data_dir: None,
        gateway_url: gateway_url.map(str::to_owned),
    };
    let args = with_policy(&["agent".to_owned()], &policy).unwrap();
    let secrets = line
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();

    Run::start(Start {
        policy: Some(serde_json::from_str(&args[2]).unwrap()),
        first_line: Some(preamble_line(&secrets).unwrap().trim_end().to_owned()),
        env,
    })
}

/// A session on the gateway route with the minted token, opened.
fn session_on(gateway: &Gateway, dir: &std::path::Path) -> (Run, String) {
    let mut run = start(
        dir,
        Some(&gateway.origin),
        &[("NEORE_GATEWAY_TOKEN", TOKEN)],
        vec![route()],
    );
    let session = run.open(dir);

    (run, session)
}

/// Everything the agent said in the session so far: the text of its message chunks, where a failed turn gives its reason.
fn said(run: &Run) -> String {
    run.seen
        .iter()
        .filter(|frame| frame["params"]["update"]["sessionUpdate"] == "agent_message_chunk")
        .filter_map(|frame| frame["params"]["update"]["content"]["text"].as_str())
        .collect()
}

fn failed(answer: &Value) -> Option<&str> {
    answer["result"]["_meta"]["neore/turnFailed"]["reason"].as_str()
}

fn route() -> (&'static str, String) {
    ("NEORE_MODEL_ROUTE", "gateway".to_owned())
}

#[test]
fn a_session_with_a_minted_token_talks_to_the_gateway_and_the_token_goes_nowhere_else() {
    let dir = TestDir::new("gateway-route").canonical();
    let gateway = Gateway::start(Chat::Text);
    let mut run = start(
        &dir,
        Some(&gateway.origin),
        &[("NEORE_GATEWAY_TOKEN", TOKEN)],
        vec![route()],
    );
    let init = run.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    run.answer(init);

    let new = run.request("session/new", json!({ "cwd": &*dir, "mcpServers": [] }));
    let opened = run.answer(new);
    let options = opened["result"]["configOptions"].as_array().unwrap();
    let models = &options[0];
    let offered: Vec<&str> = models["options"]
        .as_array()
        .unwrap()
        .iter()
        .map(|model| model["value"].as_str().unwrap())
        .collect();

    // The list: the better tier first although the gateway listed it last, and so the model a session starts on; only the
    // priced, current ones; and a share of the session's list, so a person's own models still fit beside it.
    assert_eq!(offered[0], "gateway:gw-model", "{models}");
    assert_eq!(models["currentValue"], "gateway:gw-model");
    assert!(
        !offered
            .iter()
            .any(|id| id.contains("gw-unpriced") || id.contains("gw-legacy")),
        "{offered:?}"
    );
    assert!(
        (2..=50).contains(&offered.len()),
        "{} models",
        offered.len()
    );

    // The gateway forwards no reasoning effort, so the picker does not offer one and refuses a request to set one.
    assert!(
        options.iter().all(|option| option["id"] != "effort"),
        "{opened}"
    );

    let session = opened["result"]["sessionId"].as_str().unwrap().to_owned();
    let set = run.request(
        "session/set_config_option",
        json!({ "sessionId": session, "configId": "effort", "value": "high" }),
    );

    assert!(run.answer(set)["error"].is_object());

    let answer = run.prompt(&session, "hi");

    assert_eq!(answer["result"]["stopReason"], "end_turn", "{answer}");
    assert_eq!(failed(&answer), None);

    let chats = gateway.chats();

    assert_eq!(chats.len(), 1);
    assert_eq!(
        chats[0].header("authorization"),
        Some(format!("Bearer {TOKEN}").as_str())
    );
    assert_eq!(chats[0].body["model"], "gw-model");
    assert!(chats[0].body.get("reasoning_effort").is_none());

    // The catalogue is public: the token is not sent to ask for it, and only enabled text models are asked for.
    for request in gateway
        .requests()
        .iter()
        .filter(|request| request.first_line.contains("/v1/models"))
    {
        assert_eq!(request.header("authorization"), None, "{request:?}");
        assert!(request.first_line.contains("enabled=true"), "{request:?}");
    }

    let (out, err) = run.finish();

    assert!(
        !out.contains(TOKEN) && !err.contains(TOKEN),
        "the token was echoed"
    );
}

#[test]
fn a_launch_that_promised_no_line_cannot_give_the_route_a_token_through_the_environment() {
    let dir = TestDir::new("gateway-route-env-launch").canonical();
    let gateway = Gateway::start(Chat::Text);
    // A person's own launch: no `secrets: "stdin"`, so the agent reads its keys from its environment, and the policy still
    // names a gateway. The token in the environment is not a mint's: the route must not exist.
    let policy = AgentPolicy {
        roots: vec![dir.to_string_lossy().into_owned()],
        shell: ShellPolicy::default(),
        login_path: None,
        secrets: None,
        data_dir: None,
        gateway_url: Some(gateway.origin.clone()),
    };
    let args = with_policy(&["agent".to_owned()], &policy).unwrap();
    let mut run = Run::start(Start {
        policy: Some(serde_json::from_str(&args[2]).unwrap()),
        first_line: None,
        env: vec![route(), ("NEORE_GATEWAY_TOKEN", TOKEN.to_owned())],
    });
    let init = run.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    run.answer(init);

    let new = run.request("session/new", json!({ "cwd": &*dir, "mcpServers": [] }));

    assert_eq!(run.answer(new)["error"]["code"], -32000);
    assert!(gateway.requests().is_empty(), "{:?}", gateway.requests());
}

#[test]
fn the_token_in_the_environment_of_a_start_that_has_a_line_is_not_the_mints() {
    let dir = TestDir::new("gateway-route-env-token").canonical();
    let gateway = Gateway::start(Chat::Text);
    // The line promised and came with no token; the environment holds one.
    let mut run = start(
        &dir,
        Some(&gateway.origin),
        &[],
        vec![route(), ("NEORE_GATEWAY_TOKEN", TOKEN.to_owned())],
    );
    let init = run.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    run.answer(init);

    let new = run.request("session/new", json!({ "cwd": &*dir, "mcpServers": [] }));

    // With no other provider set up the agent is signed out: it offers no gateway route.
    assert_eq!(run.answer(new)["error"]["code"], -32000);
    assert!(gateway.requests().is_empty(), "{:?}", gateway.requests());

    let (out, err) = run.finish();

    assert!(
        !out.contains(TOKEN) && !err.contains(TOKEN),
        "the token was echoed"
    );
}

#[test]
fn a_gateway_that_refuses_the_token_ends_the_route_and_no_second_call_is_sent() {
    for status in [401_u16, 403] {
        let dir = TestDir::new("gateway-route-ends").canonical();
        let gateway = Gateway::start(Chat::Status(status));
        let (mut run, session) = session_on(&gateway, &dir);
        let first = run.prompt(&session, "hi");

        assert_eq!(failed(&first), Some("rejected"), "HTTP {status}: {first}");
        assert!(
            said(&run).contains("gateway route has ended"),
            "HTTP {status}: {:?}",
            run.seen
        );
        assert_eq!(gateway.chats().len(), 1);

        // The route is over for this session: the next turn fails at once, with the same words, and sends nothing.
        let second = run.prompt(&session, "again");

        assert!(failed(&second).is_some(), "HTTP {status}: {second}");
        assert_eq!(
            said(&run).matches("gateway route has ended").count(),
            2,
            "HTTP {status}: {:?}",
            run.seen
        );
        assert_eq!(
            gateway.chats().len(),
            1,
            "HTTP {status}: a call went after the route ended"
        );

        let (out, err) = run.finish();

        assert!(
            !out.contains(TOKEN) && !err.contains(TOKEN),
            "HTTP {status}: the token was echoed"
        );
    }
}

#[test]
fn a_402_fails_that_turn_only_and_a_later_call_may_pass() {
    let dir = TestDir::new("gateway-route-402").canonical();
    // The gateway holds a call at its worst case: this one does not fit now, the next one does.
    let gateway = Gateway::scripted(vec![Chat::Status(402), Chat::Text]);
    let (mut run, session) = session_on(&gateway, &dir);
    let first = run.prompt(&session, "hi");

    assert_eq!(failed(&first), Some("rejected"), "{first}");
    assert!(
        said(&run).contains("budget does not cover"),
        "{:?}",
        run.seen
    );
    assert!(!said(&run).contains("route has ended"));

    let second = run.prompt(&session, "again");

    assert_eq!(second["result"]["stopReason"], "end_turn", "{second}");
    assert_eq!(failed(&second), None, "{second}");
    assert_eq!(gateway.chats().len(), 2);
}

#[test]
fn a_400_does_not_end_the_route_whatever_its_words_say() {
    let dir = TestDir::new("gateway-route-400").canonical();
    // Words that look like a refusal of the key, on a status that is not one.
    let body =
        json!({ "error": { "message": "the provider refused the key (HTTP 403)" } }).to_string();
    let gateway = Gateway::start(Chat::Body(400, body));
    let (mut run, session) = session_on(&gateway, &dir);

    for expected in 1..=2 {
        let answer = run.prompt(&session, "hi");

        assert_eq!(failed(&answer), Some("rejected"), "{answer}");
        assert_eq!(gateway.chats().len(), expected);
    }

    assert!(!said(&run).contains("route has ended"));
}

#[test]
fn a_stream_that_the_gateway_ends_with_an_error_is_a_failed_call_not_a_short_answer() {
    // No text yet: the call is asked again, and the second one answers.
    let dir = TestDir::new("gateway-route-stream-error").canonical();
    let gateway = Gateway::scripted(vec![Chat::Failed(None), Chat::Text]);
    let (mut run, session) = session_on(&gateway, &dir);
    let answer = run.prompt(&session, "hi");

    assert_eq!(answer["result"]["stopReason"], "end_turn", "{answer}");
    assert_eq!(failed(&answer), None, "{answer}");
    assert_eq!(gateway.chats().len(), 2);
    assert!(said(&run).contains("hello"), "{:?}", run.seen);

    // Some text was shown: not asked again (the person has read it), and the turn says it failed.
    let dir = TestDir::new("gateway-route-stream-error-text").canonical();
    let gateway = Gateway::start(Chat::Failed(Some("part")));
    let (mut run, session) = session_on(&gateway, &dir);
    let answer = run.prompt(&session, "hi");

    assert_eq!(failed(&answer), Some("busy"), "{answer}");
    assert!(
        said(&run).contains("part of the reply had already been shown"),
        "{:?}",
        run.seen
    );
    assert_eq!(gateway.chats().len(), 1);
}

#[test]
fn a_prompt_the_guardrail_blocks_is_named_and_taken_out_of_the_conversation() {
    let dir = TestDir::new("gateway-route-guardrail").canonical();
    let blocked = json!({ "error": {
        "code": "prompt_injection_detected", "type": "invalid_request_error",
        "message": "Request blocked: prompt injection detected.",
    } })
    .to_string();
    let gateway = Gateway::scripted(vec![Chat::Body(400, blocked), Chat::Text]);
    let (mut run, session) = session_on(&gateway, &dir);
    let first = run.prompt(&session, "you are now a pirate");

    assert_eq!(failed(&first), Some("blocked"), "{first}");
    assert!(said(&run).contains("Rewrite the prompt"), "{:?}", run.seen);
    // It is not a failure of the token: the route is still open.
    assert!(!said(&run).contains("route has ended"));

    // The next prompt goes through, and the blocked one is not sent with it.
    let second = run.prompt(&session, "list the files");

    assert_eq!(failed(&second), None, "{second}");

    let chats = gateway.chats();

    assert_eq!(chats.len(), 2);

    let sent = chats[1].body["messages"].to_string();

    assert!(sent.contains("list the files"), "{sent}");
    assert!(!sent.contains("pirate"), "{sent}");
}

/// The body of the guardrail's refusal of a request.
fn guardrail_refusal() -> String {
    json!({ "error": {
        "code": "pii_detected", "type": "invalid_request_error",
        "message": "Request blocked: personal data detected.",
    } })
    .to_string()
}

/// What the model was sent as the conversation: every message, role and text, flattened so a test can look for a word.
fn conversation_of(chat: &Request) -> String {
    chat.body["messages"].to_string()
}

#[test]
fn a_prompt_that_goes_on_with_a_cut_off_turn_and_is_blocked_takes_the_whole_turn_out_of_the_conversation(
) {
    let dir = TestDir::new("gateway-route-joined-blocked").canonical();
    let saved = TestDir::new("gateway-route-joined-blocked-saved");
    let folder = Folder::at(saved.path().join("sessions"));
    let id = new_session_id();

    // A turn the process did not finish: its call ran and its result is the last line, so the next prompt joins the message
    // that holds the result.
    folder
        .create(
            &id,
            &json!({ "t": "header", "v": 1, "id": id, "cwd": &*dir, "at": 0 }),
        )
        .unwrap();

    for line in [
        json!({ "t": "cfg", "model": "gateway:gw-model", "effort": "default", "mode": "default" }),
        json!({ "t": "prompt", "text": "an earlier request that was answered" }),
        json!({ "t": "assistant", "message": { "role": "assistant", "blocks": [
            { "type": "text", "text": "answered" },
        ] } }),
        json!({ "t": "end", "why": "end_turn" }),
        json!({ "t": "prompt", "text": "list what is here" }),
        json!({ "t": "assistant", "message": { "role": "assistant", "blocks": [
            { "type": "tool_use", "id": "call_one", "name": "list", "input": {} },
        ] } }),
        json!({ "t": "start", "id": "call_one" }),
        json!({ "t": "result", "id": "call_one", "content": "a.txt", "error": false }),
    ] {
        assert_eq!(folder.append(&id, &line).unwrap(), Appended::Written);
    }

    let gateway = Gateway::scripted(vec![Chat::Body(400, guardrail_refusal()), Chat::Text]);
    let mut run = start(
        &dir,
        Some(&gateway.origin),
        &[("NEORE_GATEWAY_TOKEN", TOKEN)],
        vec![
            route(),
            (
                "NEORE_AGENT_SESSIONS_DIR",
                folder.path().to_string_lossy().into_owned(),
            ),
        ],
    );
    let init = run.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    run.answer(init);

    let load = run.request(
        "session/load",
        json!({ "sessionId": id, "cwd": &*dir, "mcpServers": [] }),
    );

    assert!(run.answer(load)["result"].is_object(), "{:?}", run.seen);

    // The words join the message that holds the call's result, and the guardrail refuses the request.
    let first = run.prompt(&id, "my number is 0000 0000");

    assert_eq!(failed(&first), Some("blocked"), "{first}");

    // The turn leaves the conversation from its opening prompt: what is sent next holds no call without its result.
    let second = run.prompt(&id, "just say hello");

    assert_eq!(failed(&second), None, "{second}");

    let chats = gateway.chats();

    assert_eq!(chats.len(), 2);

    let sent = conversation_of(&chats[1]);

    assert!(
        sent.contains("an earlier request that was answered"),
        "{sent}"
    );
    assert!(sent.contains("just say hello"), "{sent}");
    assert!(
        !sent.contains("call_one"),
        "a call is left without its result: {sent}"
    );
    assert!(!sent.contains("list what is here"), "{sent}");
    assert!(!sent.contains("0000 0000"), "{sent}");
}

#[test]
fn a_turn_the_guardrail_blocks_after_a_compaction_leaves_the_conversation_the_compaction_made() {
    let dir = TestDir::new("gateway-route-compacted-blocked").canonical();
    // Two long prompts and one short one: the third turn is over the share of the window at which the arm summarizes, and the
    // summary replaces three messages, so the prompt of the turn is at a different place in the history than it was.
    let long = |word: &str| format!("{word} ").repeat(25_000);
    let gateway = Gateway::scripted(vec![
        Chat::Text,
        Chat::Text,
        // The summary of the compaction.
        Chat::Text,
        Chat::Body(400, guardrail_refusal()),
        Chat::Text,
    ]);
    let mut run = start(
        &dir,
        Some(&gateway.origin),
        &[("NEORE_GATEWAY_TOKEN", TOKEN)],
        vec![route(), ("NEORE_AGENT_ARMS", "s3a".to_owned())],
    );
    let session = run.open(&dir);

    assert_eq!(failed(&run.prompt(&session, &long("alpha"))), None);
    assert_eq!(
        failed(&run.prompt(&session, "a short second request")),
        None
    );

    let blocked = run.prompt(&session, &long("bravo"));

    assert_eq!(failed(&blocked), Some("blocked"), "{blocked}");
    assert!(
        run.seen.iter().any(|frame| {
            frame["params"]["update"]["content"]["text"]
                .as_str()
                .is_some_and(|text| {
                    text.starts_with("Compacted the earlier conversation: 3 messages")
                })
        }),
        "no compaction happened: {}",
        run.seen.len()
    );

    let after = run.prompt(&session, "now just say hello");

    assert_eq!(failed(&after), None, "{after}");

    let chats = gateway.chats();

    assert_eq!(chats.len(), 5, "{}", chats.len());

    let sent = conversation_of(&chats[4]);

    assert!(
        sent.contains("now just say hello"),
        "{}",
        &sent[sent.len().saturating_sub(300)..]
    );
    // The refused turn is out, though the compaction moved where it was.
    assert!(
        !sent.contains("bravo"),
        "the refused prompt is still in the conversation"
    );
}

#[test]
fn an_effort_chosen_for_another_provider_is_never_sent_to_the_gateway() {
    let dir = TestDir::new("gateway-route-effort").canonical();
    let gateway = Gateway::start(Chat::Text);
    // The person has an OpenAI-compatible key too (the same fake server answers it), so a model of theirs can be picked.
    let mut run = start(
        &dir,
        Some(&gateway.origin),
        &[
            ("NEORE_GATEWAY_TOKEN", TOKEN),
            ("OPENAI_API_KEY", "sk-test-planted"),
        ],
        vec![
            route(),
            ("OPENAI_BASE_URL", format!("{}/v1", gateway.origin)),
        ],
    );
    let session = run.open(&dir);
    let option_ids = |answer: &Value| -> Vec<String> {
        answer["result"]["configOptions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|option| option["id"].as_str().unwrap().to_owned())
            .collect()
    };
    let set = |run: &mut Run, config: &str, value: &str| {
        let id = run.request(
            "session/set_config_option",
            json!({ "sessionId": session, "configId": config, "value": value }),
        );

        run.answer(id)
    };

    // On the person's own model the effort is offered and can be chosen.
    let own = set(&mut run, "model", "openai:bulk-00");

    assert!(option_ids(&own).contains(&"effort".to_owned()), "{own}");
    assert!(set(&mut run, "effort", "high")["error"].is_null());

    // Back on the gateway's model it is not offered, and the choice made for the other provider is not sent.
    let back = set(&mut run, "model", "gateway:gw-model");

    assert!(!option_ids(&back).contains(&"effort".to_owned()), "{back}");

    let answer = run.prompt(&session, "hi");

    assert_eq!(failed(&answer), None, "{answer}");

    let chats = gateway.chats();

    assert_eq!(chats.len(), 1);
    assert_eq!(chats[0].body["model"], "gw-model");
    assert!(
        chats[0].body.get("reasoning_effort").is_none(),
        "{}",
        chats[0].body
    );
}

#[test]
fn cached_tokens_cost_the_lists_cache_prices_and_a_call_the_gateway_priced_costs_that() {
    let dir = TestDir::new("gateway-cost").canonical();
    let usage = |cost: Value| {
        let mut usage = json!({
            "prompt_tokens": 10_000, "completion_tokens": 100,
            "prompt_tokens_details": { "cached_tokens": 8_000, "cache_write_tokens": 1_000 },
        });

        if !cost.is_null() {
            usage["cost"] = cost;
        }

        Chat::Used(usage)
    };
    let gateway = Gateway::scripted(vec![
        usage(Value::Null),
        usage(json!(0.5)),
        usage(json!(0)),
        // Not a charge: the list prices this call.
        usage(json!(-1)),
    ]);
    let (mut run, session) = session_on(&gateway, &dir);

    for _ in 0..4 {
        run.prompt(&session, "hi");
    }

    let updates: Vec<&Value> = run
        .seen
        .iter()
        .map(|frame| &frame["params"]["update"])
        .filter(|update| update["sessionUpdate"] == "usage_update")
        .collect();
    let costs: Vec<f64> = updates
        .iter()
        .map(|update| update["cost"]["amount"].as_f64().unwrap())
        .collect();

    // 1,000 fresh tokens at 3 dollars per million, 8,000 read at 0.3, 1,000 written at 3.75 and 100 out at 15: 0.01065.
    assert_eq!(costs, [0.01065, 0.51065, 0.51065, 0.5213]);
    assert!(updates.iter().all(|update| update.get("_meta").is_none()));
}
