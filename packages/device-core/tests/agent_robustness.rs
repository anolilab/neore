//! The agent against a model that misbehaves: busy, silent, too slow, too long, empty or cut off, and a stream that
//! never ends.
//!
//! `cargo test --no-default-features --features agent --test agent_robustness`
#![cfg(feature = "agent")]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/test_tools.rs"]
mod test_tools;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use acp_client::{stop_reason, told, Client};
use device_core::agent::{Config, OpenAi};
use model_mock::{
    a_nothing, a_text, a_tool, config, event, limits, the_start_of_a_reply, Mock, Reply,
};
use serde_json::json;
use test_tools::with_tool;

#[test]
fn tool_names_match_in_any_case() {
    let mock = Mock::start(vec![
        a_tool("t1", "ECHO", r#"{"text":"hi"}"#, "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "echo", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(*probe.ran.lock().unwrap(), [json!({ "text": "hi" })]);
}

#[test]
fn malformed_arguments_are_repaired_once_and_a_second_failure_goes_back_to_the_model() {
    let mock = Mock::start(vec![
        a_tool("t1", "echo", r#"{"text":"hi",}"#, "tool_use"),
        a_tool("t2", "echo", "this is not json", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "echo", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(
        *probe.ran.lock().unwrap(),
        [json!({ "text": "hi" })],
        "only the repairable call ran"
    );

    let result = &mock.posts()[2]["messages"][4]["content"][0];

    assert_eq!(result["is_error"], true);
    assert!(result["content"]
        .as_str()
        .unwrap()
        .contains("not valid JSON"));
}

#[test]
fn a_tool_call_cut_off_by_the_output_limit_is_recorded_as_never_run() {
    // Complete after a repair, but the model did not finish writing it: it must not run.
    let mock = Mock::start(vec![
        a_tool("t1", "echo", r#"{"text":"par"#, "max_tokens"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "echo", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert!(probe.ran.lock().unwrap().is_empty());

    let result = &mock.posts()[1]["messages"][2]["content"][0];

    assert_eq!(result["is_error"], true);
    assert!(result["content"].as_str().unwrap().contains("never run"));
}

#[test]
fn an_empty_reply_is_asked_again_five_times_and_then_an_error() {
    let mock = Mock::start((0..6).map(|_| a_nothing()).collect());
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(
        told(&client, id).contains("empty reply"),
        "never silent: {:?}",
        client.frames()
    );
    assert_eq!(mock.posts().len(), 6);

    let mock = Mock::start(vec![
        a_nothing(),
        a_nothing(),
        a_text("finally", "end_turn"),
    ]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(client.text(), "finally");
}

#[test]
fn a_reply_too_long_for_the_context_is_asked_again_with_less_of_it() {
    let mock = Mock::start(vec![
        a_tool("t1", "big", "{}", "tool_use"),
        Reply::Error(
            400,
            r#"{"error":{"message":"prompt is too long: 250000 tokens"}}"#,
        ),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);

    with_tool(&mut config, "big", false);

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");

    let sizes: Vec<usize> = mock
        .posts()
        .iter()
        .map(|post| post.to_string().len())
        .collect();

    assert!(
        sizes[1] > 90_000,
        "the request that was too long carried the whole result"
    );
    assert!(sizes[2] < 5_000, "the retry sends less: {sizes:?}");
    assert!(client.updates().iter().any(|u| {
        u["sessionUpdate"] == "agent_thought_chunk"
            && u["content"]["text"]
                .as_str()
                .is_some_and(|t| t.contains("too long for the model"))
    }));
}

#[test]
fn a_retry_that_would_send_no_less_than_the_refused_one_is_not_made() {
    let too_long = || {
        Reply::Error(
            400,
            r#"{"error":{"message":"prompt is too long: 250000 tokens"}}"#,
        )
    };
    let mock = Mock::start(vec![
        a_tool("t1", "big", "{}", "tool_use"),
        too_long(),
        too_long(),
        a_text("never asked for", "end_turn"),
    ]);
    let mut config = config(&mock);

    with_tool(&mut config, "big", false);

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert!(told(&client, id).contains("too long"));
    assert_eq!(
        mock.posts().len(),
        3,
        "the third try would have been the second again"
    );
}

#[test]
fn a_conversation_that_cannot_shrink_ends_with_an_error() {
    let mock = Mock::start(vec![Reply::Error(
        400,
        r#"{"error":{"message":"prompt is too long"}}"#,
    )]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(told(&client, id).contains("too long"));
    assert_eq!(mock.posts().len(), 1);
}

#[test]
fn a_busy_model_is_asked_again_after_a_pause_shown_as_progress() {
    let busy = || {
        Reply::Error(
            529,
            r#"{"error":{"type":"overloaded_error","message":"Overloaded"}}"#,
        )
    };
    let mock = Mock::start(vec![
        busy(),
        Reply::Error(429, r#"{"error":{"message":"slow down"}}"#),
        a_text("ok", "end_turn"),
    ]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(mock.posts().len(), 3);

    let thoughts: Vec<String> = client
        .updates()
        .iter()
        .filter(|update| update["sessionUpdate"] == "agent_thought_chunk")
        .filter_map(|update| update["content"]["text"].as_str().map(str::to_owned))
        .collect();

    assert_eq!(thoughts.len(), 2, "{thoughts:?}");
    assert!(
        thoughts[0].contains("trying again") && thoughts[0].contains("try 1 of 4"),
        "{thoughts:?}"
    );
    // A retry is not a tool call: a turn counts those.
    assert!(!client
        .updates()
        .iter()
        .any(|u| u["sessionUpdate"] == "tool_call"));

    let mock = Mock::start(vec![busy(), busy(), busy()]);
    let mut config = config(&mock);

    config.retries = 1;

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(told(&client, id).contains("busy"));
    assert_eq!(mock.posts().len(), 2, "one try and one retry");
}

#[test]
fn a_model_that_never_starts_answering_is_given_up_on() {
    let mock = Mock::start(vec![Reply::After(
        Duration::from_secs(3),
        Box::new(a_text("late", "end_turn")),
    )]);
    let mut config = config(&mock);

    config.first_byte = Duration::from_millis(200);
    config.retries = 0;

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(told(&client, id).contains("did not start answering"));
}

#[test]
fn a_stream_that_goes_quiet_is_given_up_on() {
    let mock = Mock::start(vec![Reply::Stall(the_start_of_a_reply())]);
    let mut config = config(&mock);

    config.idle = Duration::from_millis(200);
    config.retries = 0;

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(told(&client, id).contains("stopped sending"));
}

#[test]
fn a_stream_that_never_ends_is_cut_at_the_total_limit_even_while_it_is_alive() {
    let mock = Mock::start(vec![Reply::Drip]);
    let mut config = config(&mock);

    config.total = Duration::from_millis(400);
    config.retries = 0;

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(told(&client, id).contains("took too long"));
}

#[test]
fn a_reply_cut_off_after_part_of_it_was_shown_is_not_asked_again() {
    let partial = the_start_of_a_reply()
        + &event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
        )
        + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "Half an ans" } }),
        );
    let mock = Mock::start(vec![Reply::Stall(partial), a_text("duplicate", "end_turn")]);
    let mut config = config(&mock);

    config.idle = Duration::from_millis(200);

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(told(&client, id).contains("had already been shown"));
    assert_eq!(
        mock.posts().len(),
        1,
        "asking again would show the first words twice"
    );
}

#[test]
fn a_stream_that_never_ends_its_line_is_refused_at_a_limit_and_the_turn_ends() {
    let sent = Arc::new(AtomicU64::new(0));
    let mock = Mock::start(vec![Reply::Endless(Arc::clone(&sent))]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(told(&client, id).contains("too large"));
    assert_eq!(
        mock.posts().len(),
        1,
        "a stream over its limits is not asked for again"
    );

    // The server stopped being read at the limit (8 MiB) and the socket buffers; it was not read to its end.
    std::thread::sleep(Duration::from_millis(300));
    assert!(
        sent.load(Ordering::SeqCst) < 64 * 1024 * 1024,
        "the agent read {} bytes of a line that never ended",
        sent.load(Ordering::SeqCst)
    );
}

#[test]
fn a_busy_model_after_a_shrink_is_asked_again_and_the_turn_goes_on() {
    let mock = Mock::start(vec![
        a_tool("t1", "big", "{}", "tool_use"),
        Reply::Error(
            400,
            r#"{"error":{"message":"prompt is too long: 250000 tokens"}}"#,
        ),
        Reply::Error(429, r#"{"error":{"message":"slow down"}}"#),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);

    with_tool(&mut config, "big", false);

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(client.text(), "ok");
    assert_eq!(mock.posts().len(), 4);
}

#[test]
fn an_overloaded_chat_completions_server_is_asked_again_after_it_said_so_in_the_stream() {
    let overloaded = format!(
        "data: {}\n\n",
        json!({ "error": { "type": "server_error", "message": "the engine is overloaded" } })
    );
    let done = format!(
        "data: {}\n\ndata: [DONE]\n\n",
        json!({ "choices": [{ "delta": { "content": "ok" }, "finish_reason": "stop" }] })
    );
    let mock = Mock::start(vec![Reply::Sse(overloaded), Reply::Sse(done)]);
    let mut config = Config::new(vec![Arc::new(
        OpenAi::new(&mock.url, None, limits()).unwrap(),
    )]);

    config.backoff = Duration::from_millis(5);

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(client.text(), "ok");
    assert_eq!(mock.posts().len(), 2);
}
