//! `neore-host agent` against a scripted model, in the process: the handshake, a turn, the options, the cap, cancel and
//! permission.
//!
//! `cargo test --no-default-features --features agent --test agent`
#![cfg(feature = "agent")]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/test_tools.rs"]
mod test_tools;

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use acp_client::{error_text, settle, stop_reason, told, Client};
use device_core::agent::{read_outcome, Config, OpenAi, Outcome};
use model_mock::{a_text, a_tool, config, event, limits, the_start_of_a_reply, Mock, Reply, KEY};
use serde_json::{json, Value};
use test_tools::with_tool;

#[test]
fn a_text_turn_streams_and_reports_usage_without_a_cost() {
    let mock = Mock::start(vec![a_text("Hello there", "end_turn")]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let init = client
        .frames()
        .into_iter()
        .find(|frame| frame["result"]["agentInfo"].is_object())
        .unwrap();
    let new = client
        .frames()
        .into_iter()
        .find(|frame| frame["result"]["sessionId"].is_string())
        .unwrap();
    let options = new["result"]["configOptions"].as_array().unwrap();

    // The agent loads no saved session and asks the client for no file or terminal.
    assert_eq!(init["result"]["agentCapabilities"]["loadSession"], false);
    assert_eq!(
        options
            .iter()
            .map(|option| option["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["model", "effort", "mode"]
    );
    assert_eq!(options[0]["currentValue"], "anthropic:m1");
    assert_eq!(new["result"]["modes"]["currentModeId"], "default");

    let id = client.prompt(&session, "say hi");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(client.text(), "Hello there");

    let usage = client
        .updates()
        .into_iter()
        .find(|update| update["sessionUpdate"] == "usage_update")
        .unwrap();

    assert_eq!(
        (usage["used"].clone(), usage["size"].clone()),
        (json!(15), json!(100_000))
    );
    assert!(
        usage.get("cost").is_none(),
        "no price is known, so no cost is claimed"
    );
    assert_eq!(
        mock.posts()[0]["messages"][0]["content"][0]["text"],
        "say hi"
    );
    assert_eq!(mock.posts()[0]["stream"], true);
}

#[test]
fn a_known_price_gives_a_cost() {
    let mock = Mock::start(vec![a_text("ok", "end_turn")]);
    let mut config = config(&mock);

    config.price = Some((2.0 / 1_000_000.0, 10.0 / 1_000_000.0));

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "hi");

    client.response(id);

    let usage = client
        .updates()
        .into_iter()
        .find(|update| update["sessionUpdate"] == "usage_update")
        .unwrap();

    assert_eq!(usage["cost"]["currency"], "USD");
    assert!((usage["cost"]["amount"].as_f64().unwrap() - 0.00007).abs() < 1e-9);
}

#[test]
fn options_change_and_a_bad_value_is_refused() {
    let mock = Mock::start(vec![]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let set = |client: &mut Client, config: &str, value: &str| {
        let id = client.request(
            "session/set_config_option",
            json!({ "sessionId": session, "configId": config, "value": value }),
        );

        client.response(id)
    };

    let answer = set(&mut client, "effort", "high");

    assert_eq!(answer["result"]["configOptions"][1]["currentValue"], "high");
    assert_eq!(
        set(&mut client, "mode", "plan")["result"]["configOptions"][2]["currentValue"],
        "plan"
    );
    assert_eq!(
        set(&mut client, "model", "anthropic:other")["error"]["code"],
        -32602
    );
    assert_eq!(
        set(&mut client, "effort", "extreme")["error"]["code"],
        -32602
    );

    let load = client.request(
        "session/load",
        json!({ "sessionId": "x", "cwd": "/work", "mcpServers": [] }),
    );

    assert_eq!(client.response(load)["error"]["code"], -32601);
}

#[test]
fn a_chat_completions_server_streams_text_reasoning_and_usage() {
    let chunk = |delta: Value, finish: Value| {
        format!(
            "data: {}\n\n",
            json!({ "choices": [{ "delta": delta, "finish_reason": finish }] })
        )
    };
    let body = chunk(json!({ "reasoning_content": "hmm" }), Value::Null)
        + &chunk(json!({ "content": "Hel" }), Value::Null)
        + &chunk(json!({ "content": "lo" }), json!("stop"))
        + &format!(
            "data: {}\n\n",
            json!({ "choices": [], "usage": { "prompt_tokens": 7, "completion_tokens": 3 } })
        )
        + "data: [DONE]\n\n";
    let mock = Mock::start(vec![Reply::Sse(body)]);
    let provider = OpenAi::new(&mock.url, None, limits()).unwrap();
    let mut client = Client::start(Config::new(vec![Arc::new(provider)]));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(client.text(), "Hello");
    assert!(client
        .updates()
        .iter()
        .any(|update| update["sessionUpdate"] == "agent_thought_chunk"
            && update["content"]["text"] == "hmm"));
    assert_eq!(
        client
            .updates()
            .into_iter()
            .find(|u| u["sessionUpdate"] == "usage_update")
            .unwrap()["used"],
        10
    );
    assert_eq!(mock.posts()[0]["messages"][0]["role"], "system");
}

#[test]
fn without_a_key_a_session_is_refused_as_signed_out() {
    let mut config = Config::new(vec![]);

    config.setup_hint = "set the provider's key".into();

    let mut client = Client::start(config);
    let init = client.request("initialize", json!({ "protocolVersion": 1 }));

    client.response(init);

    let new = client.request("session/new", json!({ "cwd": "/work", "mcpServers": [] }));
    let answer = client.response(new);

    assert_eq!(answer["error"]["code"], -32000);
    assert!(error_text(&answer).contains("authentication required: set the provider's key"));
}

#[test]
fn a_provider_error_never_carries_the_key() {
    let mock = Mock::start(vec![Reply::Error(
        401,
        r#"{"error":{"message":"invalid x-api-key sk-test-secret-key"}}"#,
    )]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(told(&client, id).contains("refused the key"));
    assert!(!client.output_text().contains(KEY));
}

#[test]
fn the_fifty_first_model_call_of_a_prompt_does_not_happen_and_the_cap_is_per_prompt() {
    let mut replies: Vec<Reply> = (0..50)
        .map(|n| a_tool(&format!("t{n}"), "echo", "{}", "tool_use"))
        .collect();

    replies.push(a_text("fresh", "end_turn"));

    let mock = Mock::start(replies);
    let mut config = config(&mock);

    with_tool(&mut config, "echo", false);

    let mut client = Client::start(config);
    let session = client.open();
    let first = client.prompt(&session, "loop forever");

    assert_eq!(stop_reason(&client.response(first)), "max_turn_requests");
    assert_eq!(mock.posts().len(), 50, "the 51st call must not be made");
    // The reason is told once, by whoever shows the turn.
    assert!(!client.text().contains("limit"));

    // A second prompt in the same session has its own 50 calls.
    let second = client.prompt(&session, "again");

    assert_eq!(stop_reason(&client.response(second)), "end_turn");
    assert_eq!(mock.posts().len(), 51);
}

#[test]
fn a_cancel_with_a_permission_request_open_ends_cleanly_and_sends_nothing_after() {
    let mock = Mock::start(vec![
        a_tool("t1", "ask", "{}", "tool_use"),
        a_text("fine", "end_turn"),
    ]);
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "ask", true);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "do it");
    let request = client.permission_request();
    let kinds: Vec<&str> = request["params"]["options"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["kind"].as_str().unwrap())
        .collect();

    // Every request offers a refusal that does not end the turn, and never an "always".
    assert_eq!(kinds, ["allow_once", "reject_once"]);

    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    let answer = client.response(id);

    assert_eq!(stop_reason(&answer), "cancelled");
    assert!(answer.get("error").is_none(), "an abort is never an error");
    assert_eq!(probe.cancelled.load(Ordering::SeqCst), 1);

    let at = client
        .frames()
        .iter()
        .position(|frame| frame.get("id") == Some(&json!(id)))
        .unwrap();

    // The person's answer arrives late: it is ignored, and nothing is sent after the prompt's answer.
    client.write(json!({ "id": request["id"], "result": { "outcome": { "outcome": "selected", "optionId": "allow" } } }));

    assert_eq!(settle(&client), at + 1);
    assert!(
        probe.ran.lock().unwrap().is_empty(),
        "a call whose permission was cancelled never runs"
    );

    // The next prompt works, and the model is not shown a tool call without a result.
    let next = client.prompt(&session, "carry on");

    assert_eq!(stop_reason(&client.response(next)), "end_turn");

    let history = &mock.posts()[1]["messages"];

    assert_eq!(history[2]["content"][0]["type"], "tool_result");
    assert_eq!(history[2]["content"][0]["is_error"], true);
}

#[test]
fn a_cancel_right_after_a_session_opens_changes_nothing() {
    let mock = Mock::start(vec![a_text("hi", "end_turn")]);
    let mut client = Client::start(config(&mock));
    let session = client.open();

    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    let id = client.prompt(&session, "hello");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(client.text(), "hi");
}

#[test]
fn a_cancel_ends_a_stalled_model_call_without_an_error() {
    let mock = Mock::start(vec![Reply::Stall(the_start_of_a_reply())]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    std::thread::sleep(Duration::from_millis(200));
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    let answer = client.response(id);

    assert_eq!(stop_reason(&answer), "cancelled");

    let count = client.frames().len();

    assert_eq!(settle(&client), count);
}

/// Polls for up to ten seconds.
fn wait_until(what: &str, condition: impl Fn() -> bool) {
    let until = std::time::Instant::now() + Duration::from_secs(10);

    while !condition() {
        assert!(std::time::Instant::now() < until, "{what}: not within 10 s");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn the_agent_ends_when_its_input_ends_in_the_middle_of_a_model_call() {
    let mock = Mock::start(vec![Reply::Stall(the_start_of_a_reply())]);
    let mut client = Client::start(config(&mock));
    let session = client.open();

    client.prompt(&session, "hi");
    std::thread::sleep(Duration::from_millis(200));
    client.close_input();

    assert!(
        client.has_stopped(Duration::from_secs(5)),
        "the agent kept running after its input ended"
    );
}

#[test]
fn the_agent_ends_a_running_tool_when_its_input_ends_in_the_middle_of_a_turn() {
    let mock = Mock::start(vec![a_tool("t1", "block", "{}", "tool_use")]);
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "block", false);
    let mut client = Client::start(config);
    let session = client.open();

    client.prompt(&session, "run it");
    client.wait("a running tool", |frame| {
        frame["params"]["update"]["status"] == "in_progress"
    });
    client.close_input();

    assert!(client.has_stopped(Duration::from_secs(10)));
    assert_eq!(
        probe.cancelled.load(Ordering::SeqCst),
        1,
        "its processes were ended"
    );
    assert_ne!(
        probe.saw_cancel.load(Ordering::SeqCst),
        0,
        "and it was handed the cancel signal"
    );
}

#[test]
fn a_cancel_kills_the_running_tool_first_and_closes_its_call() {
    let mock = Mock::start(vec![a_tool("t1", "block", "{}", "tool_use")]);
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "block", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "run it");

    client.wait("a running tool", |frame| {
        frame["params"]["update"]["status"] == "in_progress"
    });
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    assert_eq!(stop_reason(&client.response(id)), "cancelled");
    assert_eq!(probe.cancelled.load(Ordering::SeqCst), 1);

    // The tool is told to end its processes before anything else is done, and is then handed the cancel signal.
    wait_until("the tool saw the cancel", || {
        probe.saw_cancel.load(Ordering::SeqCst) != 0
    });
    assert!(
        probe.told_to_stop.load(Ordering::SeqCst) < probe.saw_cancel.load(Ordering::SeqCst),
        "cancel_session comes first"
    );

    let frames = client.frames();
    let closed = frames.iter().position(|f| {
        f["params"]["update"]["toolCallId"] == "t1" && f["params"]["update"]["status"] == "failed"
    });
    let answered = frames
        .iter()
        .position(|f| f.get("id") == Some(&json!(id)))
        .unwrap();

    assert!(
        closed.is_some_and(|at| at < answered),
        "pending updates are flushed before the answer"
    );
    assert_eq!(settle(&client), answered + 1);
}

#[test]
fn only_the_allow_option_is_approval() {
    let answer = |outcome: Value| json!({ "result": { "outcome": outcome } });

    assert_eq!(
        read_outcome(
            &answer(json!({ "outcome": "selected", "optionId": "allow" })),
            "allow"
        ),
        Outcome::Allow
    );
    assert_eq!(
        read_outcome(
            &answer(json!({ "outcome": "selected", "optionId": "reject" })),
            "allow"
        ),
        Outcome::Reject
    );
    assert_eq!(
        read_outcome(
            &answer(json!({ "outcome": "selected", "optionId": "allow_always" })),
            "allow"
        ),
        Outcome::Reject
    );
    assert_eq!(
        read_outcome(&answer(json!({ "outcome": "selected" })), "allow"),
        Outcome::Reject
    );
    assert_eq!(
        read_outcome(&answer(json!({ "outcome": "something new" })), "allow"),
        Outcome::Reject
    );
    assert_eq!(
        read_outcome(&answer(json!("allow")), "allow"),
        Outcome::Reject
    );
    assert_eq!(
        read_outcome(
            &json!({ "error": { "code": -1, "message": "no" } }),
            "allow"
        ),
        Outcome::Reject
    );
    assert_eq!(
        read_outcome(&json!({ "result": {} }), "allow"),
        Outcome::Reject
    );
    assert_eq!(
        read_outcome(&answer(json!({ "outcome": "cancelled" })), "allow"),
        Outcome::Cancelled
    );
}

#[test]
fn a_call_runs_only_when_the_person_allows_it() {
    for (outcome, runs) in [
        (json!({ "outcome": "selected", "optionId": "allow" }), true),
        (
            json!({ "outcome": "selected", "optionId": "reject" }),
            false,
        ),
        (json!({ "outcome": "selected", "optionId": "bogus" }), false),
    ] {
        let mock = Mock::start(vec![
            a_tool("t1", "ask", r#"{"n":1}"#, "tool_use"),
            a_text("done", "end_turn"),
        ]);
        let mut config = config(&mock);
        let probe = with_tool(&mut config, "ask", true);
        let mut client = Client::start(config);
        let session = client.open();
        let id = client.prompt(&session, "go");
        let request = client.permission_request();

        client.write(json!({ "id": request["id"], "result": { "outcome": outcome } }));

        assert_eq!(stop_reason(&client.response(id)), "end_turn");
        assert_eq!(probe.ran.lock().unwrap().len(), usize::from(runs));
        assert_eq!(
            mock.posts()[1]["messages"][2]["content"][0]["is_error"],
            !runs,
            "the model hears that a refused call was refused"
        );
    }
}

#[test]
fn a_typed_model_id_with_a_colon_of_its_own_is_sent_whole() {
    let mock = Mock::start(vec![a_text("ok", "end_turn")]);
    let mut config = config(&mock);

    config.typed_model = Some("llama3:8b".into());

    let mut client = Client::start(config);
    let session = client.open();
    let new = client
        .frames()
        .into_iter()
        .find(|frame| frame["result"]["sessionId"].is_string())
        .unwrap();

    assert_eq!(
        new["result"]["configOptions"][0]["currentValue"],
        "anthropic:llama3:8b"
    );

    let id = client.prompt(&session, "hi");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(mock.posts()[0]["model"], "llama3:8b");
}

#[test]
fn a_model_id_that_names_no_provider_is_refused_when_the_session_opens() {
    let mock = Mock::start(vec![]);
    let mut config = config(&mock);

    config
        .providers
        .push(Arc::new(OpenAi::new(&mock.url, None, limits()).unwrap()));
    config.typed_model = Some("gpt-x".into());

    let mut client = Client::start(config);
    let init = client.request("initialize", json!({ "protocolVersion": 1 }));

    client.response(init);

    let new = client.request("session/new", json!({ "cwd": "/work", "mcpServers": [] }));
    let answer = client.response(new);

    assert_eq!(answer["error"]["code"], -32603);
    assert!(error_text(&answer).contains("must start with"));
}

#[test]
fn reasoning_goes_back_unchanged_beside_a_tool_call_and_an_effort_asks_for_adaptive_thinking() {
    let thought = the_start_of_a_reply()
        + &event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "thinking", "thinking": "" } }),
        )
        + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "thinking_delta", "thinking": "hmm" } }),
        )
        + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "signature_delta", "signature": "sig-1" } }),
        )
        + &event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": 1, "content_block": { "type": "tool_use", "id": "t1", "name": "echo" } }),
        )
        + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "input_json_delta", "partial_json": "{}" } }),
        )
        + &event(
            "message_delta",
            json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 5 } }),
        );
    let mock = Mock::start(vec![Reply::Sse(thought), a_text("ok", "end_turn")]);
    let mut config = config(&mock);

    with_tool(&mut config, "echo", false);

    let mut client = Client::start(config);
    let session = client.open();
    let set = client.request(
        "session/set_config_option",
        json!({ "sessionId": session, "configId": "effort", "value": "high" }),
    );

    client.response(set);

    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");

    let posts = mock.posts();

    assert_eq!(
        posts[0]["thinking"],
        json!({ "type": "adaptive", "display": "summarized" })
    );
    assert_eq!(posts[0]["output_config"]["effort"], "high");
    assert_eq!(
        posts[1]["messages"][1]["content"][0],
        json!({ "type": "thinking", "thinking": "hmm", "signature": "sig-1" })
    );
    assert_eq!(posts[1]["messages"][1]["content"][1]["type"], "tool_use");
}

#[test]
fn a_chat_completions_tool_call_arrives_in_pieces_and_its_result_goes_back_as_a_tool_message() {
    let chunk = |delta: Value, finish: Value| {
        format!(
            "data: {}\n\n",
            json!({ "choices": [{ "delta": delta, "finish_reason": finish }] })
        )
    };
    let call = chunk(
        json!({ "tool_calls": [{ "index": 0, "id": "c1", "function": { "name": "echo", "arguments": "" } }] }),
        Value::Null,
    ) + &chunk(
        json!({ "tool_calls": [{ "index": 0, "function": { "arguments": "{\"text\":" } }] }),
        Value::Null,
    ) + &chunk(
        json!({ "tool_calls": [{ "index": 0, "function": { "arguments": "\"hi\"}" } }] }),
        json!("tool_calls"),
    ) + "data: [DONE]\n\n";
    let done = chunk(json!({ "content": "ok" }), json!("stop")) + "data: [DONE]\n\n";
    let mock = Mock::start(vec![Reply::Sse(call), Reply::Sse(done)]);
    let mut config = Config::new(vec![Arc::new(
        OpenAi::new(&mock.url, None, limits()).unwrap(),
    )]);

    let probe = with_tool(&mut config, "echo", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(*probe.ran.lock().unwrap(), [json!({ "text": "hi" })]);

    let messages = &mock.posts()[1]["messages"];

    assert_eq!(
        messages[2]["tool_calls"][0]["function"]["arguments"],
        "{\"text\":\"hi\"}"
    );
    assert_eq!(
        messages[3],
        json!({ "role": "tool", "tool_call_id": "c1", "content": "done" })
    );
    assert!(mock.posts()[0].get("max_completion_tokens").is_some());
}
