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

/// The reasoning lines the agent showed: its retry notices are among them.
fn thoughts(client: &Client) -> Vec<String> {
    client
        .updates()
        .iter()
        .filter(|update| update["sessionUpdate"] == "agent_thought_chunk")
        .filter_map(|update| update["content"]["text"].as_str().map(str::to_owned))
        .collect()
}

/// An Anthropic reply as the connection would leave it if it dropped before the stop reason arrived.
fn dropped_before_the_stop(reply: Reply) -> Reply {
    let Reply::Sse(body) = reply else {
        panic!("only a stream can be cut")
    };

    Reply::Sse(
        body.split("event: message_delta")
            .next()
            .unwrap()
            .to_owned(),
    )
}

fn openai_config(mock: &Mock) -> Config {
    let mut config = Config::new(vec![Arc::new(
        OpenAi::new(&mock.url, None, limits()).unwrap(),
    )]);

    config.backoff = Duration::from_millis(5);
    config
}

/// A chat-completions reply of one call; with no `finish`, the stream ends before it says it is over.
fn openai_call(name: &str, finish: Option<&str>) -> Reply {
    let chunk = json!({ "choices": [{
        "delta": { "tool_calls": [{ "index": 0, "id": "c1", "function": { "name": name, "arguments": "{}" } }] },
        "finish_reason": finish,
    }] });

    Reply::Sse(format!(
        "data: {chunk}\n\n{}",
        if finish.is_some() {
            "data: [DONE]\n\n"
        } else {
            ""
        }
    ))
}

fn openai_text(text: &str, finish: Option<&str>) -> Reply {
    let chunk = json!({ "choices": [{ "delta": { "content": text }, "finish_reason": finish }] });

    Reply::Sse(format!(
        "data: {chunk}\n\n{}",
        if finish.is_some() {
            "data: [DONE]\n\n"
        } else {
            ""
        }
    ))
}

fn text_so_far() -> String {
    the_start_of_a_reply()
        + &event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
        )
        + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "Half an ans" } }),
        )
}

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

    // A provider rejects a result whose call is not in the conversation.
    let sent = &mock.posts()[2]["messages"];
    let (call, result) = (&sent[3]["content"][0], &sent[4]["content"][0]);

    assert_eq!(call["type"], "tool_use");
    assert_eq!(call["id"], "t2");
    assert_eq!(result["tool_use_id"], "t2");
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

    let thoughts = thoughts(&client);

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

/// The notice of the first retry, once it is shown.
fn first_retry_notice(client: &Client) -> String {
    client.wait("a retry notice", |frame| {
        frame["params"]["update"]["content"]["text"]
            .as_str()
            .is_some_and(|text| text.contains("trying again"))
    })["params"]["update"]["content"]["text"]
        .as_str()
        .unwrap()
        .trim_end()
        .to_owned()
}

/// A busy answer with headers, then a cancel as soon as its retry notice is shown: what the notice says is the wait the agent
/// chose, and no test sleeps through it. With a wait of a second or less the next try may be made before the cancel arrives.
fn wait_chosen_for(reply: Reply, config: impl FnOnce(&Mock) -> Config) -> (String, usize) {
    let mock = Mock::start(vec![reply, a_text("ok", "end_turn")]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");
    let notice = first_retry_notice(&client);

    client.write(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    assert!(["cancelled", "end_turn"].contains(&stop_reason(&client.response(id))));

    (notice, mock.posts().len())
}

const BUSY_BODY: &str = r#"{"error":{"message":"slow down"}}"#;

#[test]
fn a_retry_after_is_waited_for_and_the_ladder_is_kept_when_there_is_none() {
    let with = |headers: &'static [(&'static str, &'static str)], status| {
        wait_chosen_for(Reply::ErrorWith(status, headers, BUSY_BODY), config)
    };

    // The first rung of the ladder is the backoff; a header longer than it wins, one shorter does not.
    assert_eq!(
        with(&[("retry-after", "30")], 429),
        (
            "the model is busy (HTTP 429): slow down; trying again in 30 s (try 1 of 4)".into(),
            1
        )
    );
    assert!(with(&[("retry-after-ms", "45000")], 503)
        .0
        .contains("in 45 s"));
    assert!(with(&[("retry-after", "120")], 429).0.contains("in 120 s"));
    assert!(with(&[("retry-after", "0")], 429).0.contains("in 1 s"));
    assert!(with(&[], 429).0.contains("in 1 s"));
    // A date in the past asks for nothing.
    assert!(
        with(&[("retry-after", "Sun, 06 Nov 1994 08:49:37 GMT")], 429)
            .0
            .contains("in 1 s")
    );
    // The reset headers of the protocol, only when there is no `retry-after`.
    assert!(with(
        &[
            ("x-ratelimit-reset-requests", "1m0s"),
            ("x-ratelimit-reset-tokens", "17s")
        ],
        429
    )
    .0
    .contains("in 17 s"));
    assert!(with(
        &[
            ("retry-after", "20"),
            ("x-ratelimit-reset-requests", "1m0s")
        ],
        429
    )
    .0
    .contains("in 20 s"));
}

#[test]
fn only_a_429_and_a_503_are_read_by_their_retry_after() {
    for status in [500, 502, 529] {
        let (notice, _) = wait_chosen_for(
            Reply::ErrorWith(status, &[("retry-after", "60")], BUSY_BODY),
            config,
        );

        assert!(notice.contains("in 1 s"), "{status}: {notice}");
    }
}

#[test]
fn a_retry_after_longer_than_the_agent_waits_is_reported_and_never_slept() {
    let mock = Mock::start(vec![
        Reply::ErrorWith(429, &[("retry-after", "3600")], BUSY_BODY),
        a_text("ok", "end_turn"),
    ]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");
    let answer = client.response(id);

    assert_eq!(
        answer["result"]["_meta"]["neore/turnFailed"]["reason"],
        "rate_limited"
    );

    let said = told(&client, id);

    assert!(said.contains("asks to wait 1 h"), "{said}");
    assert!(said.contains("at most 2 min"), "{said}");
    assert_eq!(mock.posts().len(), 1, "no second try was made");
    assert!(thoughts(&client).is_empty(), "no pause was announced");

    // Just over the ceiling.
    for reply in [
        Reply::ErrorWith(503, &[("retry-after", "121")], BUSY_BODY),
        Reply::ErrorWith(503, &[("retry-after-ms", "120001")], BUSY_BODY),
    ] {
        let mock = Mock::start(vec![reply]);
        let mut client = Client::start(config(&mock));
        let session = client.open();
        let id = client.prompt(&session, "hi");

        assert!(told(&client, id).contains("asks to wait"));
        assert_eq!(mock.posts().len(), 1);
    }
}

#[test]
fn a_throttled_call_is_asked_again_and_the_turn_goes_on() {
    let mock = Mock::start(vec![
        Reply::ErrorWith(429, &[("retry-after-ms", "40")], BUSY_BODY),
        a_text("ok", "end_turn"),
    ]);
    let mut client = Client::start(config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(mock.posts().len(), 2);
    assert!(thoughts(&client)[0].contains("trying again"));
}

#[test]
fn an_ask_over_the_ceiling_is_reported_on_the_last_try_too_and_a_reset_header_never_ends_a_turn() {
    let mock = Mock::start(vec![Reply::ErrorWith(
        429,
        &[("retry-after", "3600")],
        BUSY_BODY,
    )]);
    let mut last_try = config(&mock);

    last_try.retries = 0;

    let mut client = Client::start(last_try);
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert!(told(&client, id).contains("asks to wait 1 h"));

    // A reset header names when a bucket is full again: the agent waits the most it waits and asks again.
    let (notice, posts) = wait_chosen_for(
        Reply::ErrorWith(429, &[("x-ratelimit-reset-tokens", "6m0s")], BUSY_BODY),
        config,
    );

    assert!(notice.contains("in 120 s"), "{notice}");
    assert_eq!(posts, 1);
}

#[test]
fn a_chat_completions_server_is_read_the_same_way() {
    let (notice, posts) = wait_chosen_for(
        Reply::ErrorWith(429, &[("retry-after", "25")], BUSY_BODY),
        openai_config,
    );

    assert!(notice.contains("in 25 s"), "{notice}");
    assert_eq!(posts, 1);
}

#[test]
fn a_refused_key_or_request_is_never_asked_again_whatever_it_says_about_waiting() {
    for status in [400, 401, 403, 404, 422] {
        let mock = Mock::start(vec![
            Reply::ErrorWith(status, &[("retry-after", "1")], BUSY_BODY),
            a_text("ok", "end_turn"),
        ]);
        let mut client = Client::start(config(&mock));
        let session = client.open();
        let id = client.prompt(&session, "hi");

        assert!(told(&client, id).contains("could not answer"), "{status}");
        assert_eq!(mock.posts().len(), 1, "{status}");
    }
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
    let mock = Mock::start(vec![
        Reply::Sse(overloaded),
        openai_text("ok", Some("stop")),
    ]);
    let mut client = Client::start(openai_config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(client.text(), "ok");
    assert_eq!(mock.posts().len(), 2);
}

#[test]
fn a_reply_that_drops_or_fails_after_its_text_was_shown_is_never_asked_again() {
    let overloaded = text_so_far()
        + &event(
            "error",
            json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } }),
        );

    // The connection is lost, the stream goes quiet, or the server says it is busy: each leaves the words already shown
    // on the screen.
    let rows = [
        (Reply::Cut(text_so_far()), false),
        (Reply::Stall(text_so_far()), true),
        (Reply::Sse(overloaded), false),
    ];

    for (broken, stalls) in rows {
        let mock = Mock::start(vec![broken, a_text("duplicate", "end_turn")]);
        let mut config = config(&mock);

        if stalls {
            config.idle = Duration::from_millis(200);
        }

        let mut client = Client::start(config);
        let session = client.open();
        let id = client.prompt(&session, "hi");
        let said = told(&client, id);

        assert!(said.contains("had already been shown"), "{said}");
        assert_eq!(
            said.matches("Half an ans").count(),
            1,
            "shown twice: {said}"
        );
        assert!(!said.contains("duplicate"));
        assert_eq!(mock.posts().len(), 1);
    }

    let mock = Mock::start(vec![
        Reply::Cut(format!(
            "data: {}\n\n",
            json!({ "choices": [{ "delta": { "content": "Half an ans" } }] })
        )),
        openai_text("duplicate", Some("stop")),
    ]);
    let mut client = Client::start(openai_config(&mock));
    let session = client.open();
    let id = client.prompt(&session, "hi");
    let said = told(&client, id);

    assert!(said.contains("had already been shown"), "{said}");
    assert!(!said.contains("duplicate"));
    assert_eq!(mock.posts().len(), 1);
}

#[test]
fn a_call_in_a_stream_that_ended_early_never_runs_and_is_asked_for_again() {
    // The call is whole, but the reply never said it was over: nothing was shown and nothing ran, so asking again is safe.
    let mock = Mock::start(vec![
        dropped_before_the_stop(a_tool("t1", "echo", r#"{"text":"cut"}"#, "tool_use")),
        a_tool("t2", "echo", r#"{"text":"whole"}"#, "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "echo", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(*probe.ran.lock().unwrap(), [json!({ "text": "whole" })]);
    assert_eq!(mock.posts().len(), 3);
    assert!(
        thoughts(&client)
            .iter()
            .any(|line| line.contains("ended before it was complete")),
        "the retry is shown, and is not taken for an empty reply: {:?}",
        thoughts(&client)
    );
    assert_eq!(client.text(), "ok");

    // The same for a server that speaks chat completions.
    let mock = Mock::start(vec![
        openai_call("echo", None),
        openai_text("ok", Some("stop")),
    ]);
    let mut config = openai_config(&mock);
    let probe = with_tool(&mut config, "echo", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert!(probe.ran.lock().unwrap().is_empty());
    assert_eq!(mock.posts().len(), 2);
    assert_eq!(client.text(), "ok");
}

#[test]
fn a_reset_after_tool_results_goes_on_with_them_and_runs_nothing_twice() {
    let mock = Mock::start(vec![
        a_tool("t1", "echo", r#"{"text":"hi"}"#, "tool_use"),
        Reply::Cut(the_start_of_a_reply()),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "echo", false);
    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert_eq!(client.text(), "ok");
    assert_eq!(probe.ran.lock().unwrap().len(), 1, "the tool ran again");

    let posts = mock.posts();

    assert_eq!(posts.len(), 3);
    assert_eq!(posts[1], posts[2], "the retry asks the same question again");
    assert_eq!(
        posts[2]["messages"][2]["content"][0]["type"], "tool_result",
        "the result of the finished call is in what is sent"
    );
    assert_eq!(
        client
            .updates()
            .iter()
            .filter(|update| update["sessionUpdate"] == "tool_call")
            .count(),
        1
    );
}

#[test]
fn an_empty_tool_result_is_sent_as_an_empty_string() {
    let mock = Mock::start(vec![
        a_tool("t1", "empty", "{}", "tool_use"),
        a_text("ok", "end_turn"),
    ]);
    let mut config = config(&mock);

    with_tool(&mut config, "empty", false);

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");

    let result = &mock.posts()[1]["messages"][2]["content"][0];

    assert_eq!(result["type"], "tool_result");
    assert_eq!(result["content"], "", "{result}");
    assert_eq!(result["is_error"], false);

    let mock = Mock::start(vec![
        openai_call("empty", Some("tool_calls")),
        openai_text("ok", Some("stop")),
    ]);
    let mut config = openai_config(&mock);

    with_tool(&mut config, "empty", false);

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");

    let posts = mock.posts();
    let result = posts[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["role"] == "tool")
        .unwrap_or_else(|| panic!("no tool message: {}", posts[1]));

    assert_eq!(result["tool_call_id"], "c1");
    assert_eq!(result["content"], "", "{result}");
}

#[test]
fn a_host_that_wants_nine_character_ids_is_sent_them_and_the_result_still_names_its_call() {
    // The ids of the call and of its result in the second request, for a provider given a host profile or none.
    let ids_sent = |profile: Option<&str>| {
        let mock = Mock::start(vec![
            openai_call("echo", Some("tool_calls")),
            openai_text("ok", Some("stop")),
        ]);
        let mut provider = OpenAi::new(&mock.url, None, limits()).unwrap();

        if let Some(name) = profile {
            provider = provider.with_profile(name).unwrap();
        }

        let mut config = Config::new(vec![Arc::new(provider)]);

        config.backoff = Duration::from_millis(5);
        with_tool(&mut config, "echo", false);

        let mut client = Client::start(config);
        let session = client.open();
        let id = client.prompt(&session, "go");

        assert_eq!(stop_reason(&client.response(id)), "end_turn");

        let second = mock.posts()[1]["messages"].clone();
        let text = |value: &serde_json::Value| value.as_str().unwrap().to_owned();

        (
            text(&second[2]["tool_calls"][0]["id"]),
            text(&second[3]["tool_call_id"]),
        )
    };

    let (call, result) = ids_sent(Some("mistral"));

    assert_eq!(call, result);
    assert!(
        call.len() == 9 && call.bytes().all(|byte| byte.is_ascii_alphanumeric()),
        "{call}"
    );
    // With no profile, and a host the table does not name, the id goes back as the model sent it.
    assert_eq!(ids_sent(None), ("c1".to_owned(), "c1".to_owned()));
}
