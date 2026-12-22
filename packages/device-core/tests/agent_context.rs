//! Arm `s3a` over ACP, against a model that refuses a request larger than its window: a session of sixty tool calls fits
//! with the arm and needs the overflow retries without it, a failed compaction changes nothing, and with no arm the
//! conversation sent is only ever the one before it with the new messages added.
//!
//! `cargo test --no-default-features --features agent --test agent_context`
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

use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use acp_client::{stop_reason, Client};
use device_core::agent::{Config, ContextPolicy, Scrubber};
use model_mock::{a_text, a_tool, event, Mock, Reply};
use serde_json::{json, Value};
use toolkit::{agent, folder, kit};

/// The window the mock list reports (`max_input_tokens`) and the size over which this model refuses a request.
const WINDOW: usize = 100_000;
const SUMMARY: &str =
    "SUMMARY: the person asked to read big.txt again and again; nothing was changed.";

/// Characters of text in a request, over three: the agent's own estimate.
fn tokens(body: &Value) -> usize {
    fn length(value: &Value) -> usize {
        match value {
            Value::String(text) => text.len(),
            Value::Array(items) => items.iter().map(length).sum(),
            Value::Object(map) => map.values().map(length).sum(),
            _ => 0,
        }
    }

    (length(&body["messages"]) + length(&body["system"])) / 3
}

fn is_summary_request(body: &Value) -> bool {
    body.get("tools").is_none()
}

/// A scripted model and how many requests it refused for their size.
struct Model {
    mock: Mock,
    overflows: Arc<AtomicUsize>,
}

/// How the model answers the request for a summary.
#[derive(Clone, Copy)]
enum Summary {
    Written,
    Refused,
    /// Half a summary, then the output limit.
    CutOff,
    /// A summary the model stopped writing because it declined to go on.
    Refusal,
}

/// An Anthropic reply of `words` characters of text and then one call to `read_file`.
fn a_chatty_read(id: &str, words: usize) -> Reply {
    let at = |index: u64, start: Value, delta: Value| {
        event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": index, "content_block": start }),
        ) + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": index, "delta": delta }),
        ) + &event(
            "content_block_stop",
            json!({ "type": "content_block_stop", "index": index }),
        )
    };

    Reply::Sse(
        event(
            "message_start",
            json!({ "type": "message_start", "message": { "usage": { "input_tokens": 10 } } }),
        ) + &at(
            0,
            json!({ "type": "text", "text": "" }),
            json!({ "type": "text_delta", "text": "w".repeat(words) }),
        ) + &at(
            1,
            json!({ "type": "tool_use", "id": id, "name": "read_file" }),
            json!({ "type": "input_json_delta", "partial_json": r#"{"path":"big.txt"}"# }),
        ) + &event(
            "message_delta",
            json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 5 } }),
        ) + &event("message_stop", json!({ "type": "message_stop" })),
    )
}

/// `ends` are the accepted-request numbers that answer with text (a prompt's end); every other one reads `big.txt`. The
/// summary of a compaction is answered as `summary` says.
fn model(ends: Vec<usize>, summary: Summary) -> Model {
    chatty_model(ends, summary, 0)
}

/// [`model`] where every call is preceded by `words` characters of the model's own text, which no fold takes back.
fn chatty_model(ends: Vec<usize>, summary: Summary, words: usize) -> Model {
    let accepted = Arc::new(AtomicUsize::new(0));
    let overflows = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&overflows);
    let mock = Mock::start_with(move |body| {
        if is_summary_request(body) {
            return match summary {
                Summary::Written => a_text(SUMMARY, "end_turn"),
                Summary::Refused => {
                    Reply::Error(400, r#"{"error":{"message":"no summaries today"}}"#)
                }
                Summary::CutOff => a_text(SUMMARY, "max_tokens"),
                Summary::Refusal => a_text(SUMMARY, "refusal"),
            };
        }

        // A server that holds the prompt and the reply it may write to the window together.
        let reply = body["max_tokens"].as_u64().unwrap_or(0) as usize;

        if tokens(body) + reply > WINDOW {
            counted.fetch_add(1, Ordering::SeqCst);

            return Reply::Error(
                400,
                r#"{"error":{"message":"prompt is too long: over the window"}}"#,
            );
        }

        let step = accepted.fetch_add(1, Ordering::SeqCst);

        if ends.contains(&step) {
            a_text("finished", "end_turn")
        } else if words > 0 {
            a_chatty_read(&format!("t{step}"), words)
        } else {
            a_tool(
                &format!("t{step}"),
                "read_file",
                r#"{"path":"big.txt"}"#,
                "tool_use",
            )
        }
    });

    Model { mock, overflows }
}

/// A folder with a file whose reads are about 2,000 tokens each.
fn workspace(name: &str) -> device_core::test_dir::TestDir {
    let dir = folder(name);
    let text: String = (0..300)
        .map(|n| format!("line {n:04} of the file\n"))
        .collect();

    std::fs::write(dir.join("big.txt"), text).unwrap();

    dir
}

fn run(
    model: &Model,
    dir: &std::path::Path,
    arm: Option<ContextPolicy>,
    prompts: &[&str],
) -> Client {
    run_replying(model, dir, arm, prompts, 16_384)
}

/// [`run`] with each request asking for `reply` tokens of output at most.
fn run_replying(
    model: &Model,
    dir: &std::path::Path,
    arm: Option<ContextPolicy>,
    prompts: &[&str],
    reply: u32,
) -> Client {
    let kit = kit(dir);
    let mut config: Config = agent(&model.mock, &kit, Scrubber::default());

    config.step_cap = 500;
    config.max_tokens = reply;
    config.cache = arm.is_some();
    config.context_policy = arm;

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());

    for prompt in prompts {
        let answer = client.drive(&session, prompt, true);

        assert_eq!(stop_reason(&answer), "end_turn", "{answer}");
        assert!(
            answer["result"].get("_meta").is_none(),
            "the turn failed: {answer}"
        );
    }

    client
}

/// A message list without the cache markers, which move to the newest messages from one request to the next.
fn unmarked(messages: &Value) -> Vec<Value> {
    fn strip(value: &mut Value) {
        match value {
            Value::Array(items) => items.iter_mut().for_each(strip),
            Value::Object(map) => {
                map.remove("cache_control");
                map.values_mut().for_each(strip);
            }
            _ => {}
        }
    }

    let mut copy = messages.clone();

    strip(&mut copy);

    copy.as_array().unwrap().clone()
}

/// The texts of a request's messages, with a tool result's text too.
fn texts(body: &Value) -> Vec<String> {
    body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| {
            let blocks = message["content"].as_array().cloned().unwrap_or_default();

            blocks.into_iter().filter_map(|block| {
                block["text"]
                    .as_str()
                    .or_else(|| block["content"].as_str())
                    .map(str::to_owned)
            })
        })
        .collect()
}

/// Every call has its result in the next message and every result its call, in a request as it was sent.
fn pairs(body: &Value) -> Result<(), String> {
    let mut open: HashSet<String> = HashSet::new();
    let messages = body["messages"].as_array().unwrap();

    if messages[0]["role"] != "user" {
        return Err("the first message is not the person's".into());
    }

    for message in messages {
        let blocks = message["content"].as_array().cloned().unwrap_or_default();
        let ids = |kind: &str, key: &str| -> HashSet<String> {
            blocks
                .iter()
                .filter(|block| block["type"] == kind)
                .filter_map(|block| block[key].as_str().map(str::to_owned))
                .collect()
        };

        if message["role"] == "user" {
            let results = ids("tool_result", "tool_use_id");

            if results != open {
                return Err(format!("results {results:?} do not answer {open:?}"));
            }

            open.clear();
        } else {
            if !open.is_empty() {
                return Err("calls with no result".into());
            }

            open = ids("tool_use", "id");
        }
    }

    Ok(())
}

#[test]
fn without_the_arm_a_sixty_call_session_runs_into_the_overflow_retries() {
    let dir = workspace("ctx-off");
    let model = model(vec![60], Summary::Written);
    let _client = run(&model, &dir, None, &["read it sixty times"]);

    assert!(
        model.overflows.load(Ordering::SeqCst) >= 1,
        "the window is real: the baseline needs the retries"
    );
}

#[test]
fn with_the_arm_a_sixty_call_session_folds_and_fits_without_a_provider_error() {
    let dir = workspace("ctx-fold");
    let model = model(vec![60], Summary::Written);
    let _client = run(
        &model,
        &dir,
        Some(ContextPolicy::default()),
        &["read it sixty times"],
    );
    let posts = model.mock.posts();

    assert_eq!(
        model.overflows.load(Ordering::SeqCst),
        0,
        "no request was too large"
    );
    assert!(posts.iter().all(|body| tokens(body) <= WINDOW));
    assert!(
        posts.iter().any(|body| texts(body)
            .iter()
            .any(|text| text.starts_with("[folded: Read big.txt"))),
        "old results were folded"
    );

    for body in posts.iter().filter(|body| !is_summary_request(body)) {
        assert_eq!(
            pairs(body),
            Ok(()),
            "a request that does not pair its calls"
        );
    }

    // The same fold in the same bytes from one request to the next: what was folded stays folded.
    let mut folded_before: Vec<String> = Vec::new();

    for body in posts.iter().filter(|body| !is_summary_request(body)) {
        let folded: Vec<String> = texts(body)
            .into_iter()
            .filter(|text| text.starts_with("[folded:"))
            .collect();

        assert!(
            folded.starts_with(&folded_before),
            "a note changed or went away"
        );

        folded_before = folded;
    }
}

#[test]
fn compaction_replaces_the_oldest_messages_by_a_summary_and_keeps_the_latest_request() {
    let dir = workspace("ctx-compact");
    let model = model(vec![40, 80], Summary::Written);
    // Folding has nothing to take (the last forty results are kept), so the context fills until it is compacted.
    let policy = ContextPolicy {
        keep_recent: 40,
        ..ContextPolicy::default()
    };
    let client = run(
        &model,
        &dir,
        Some(policy),
        &["first: read it", "latest request: read it forty more times"],
    );
    let posts = model.mock.posts();
    let summaries = posts.iter().filter(|body| is_summary_request(body)).count();

    assert!(summaries >= 1, "a summary was asked for");
    assert_eq!(model.overflows.load(Ordering::SeqCst), 0);

    let last = posts.last().unwrap();
    let text = texts(last);

    assert!(
        text.iter().any(|text| text.contains(SUMMARY)),
        "the summary leads the conversation"
    );
    assert!(
        text.iter()
            .any(|text| text == "latest request: read it forty more times"),
        "the latest request is kept whole"
    );

    for body in posts.iter().filter(|body| !is_summary_request(body)) {
        assert_eq!(pairs(body), Ok(()));
    }

    // The summary was asked quietly: no tools, and nothing of it reached the person.
    let summary_request = posts.iter().find(|body| is_summary_request(body)).unwrap();

    assert!(summary_request.get("tools").is_none());
    assert!(
        !client.text().contains("SUMMARY:"),
        "the summary is not shown as a reply"
    );
    assert!(
        client
            .updates()
            .iter()
            .filter_map(|update| update["content"]["text"].as_str())
            .any(|text| text.contains("Compacted the earlier conversation")),
        "the splice is recorded in the transcript"
    );
}

/// A compaction whose summary does not come leaves the history as it was and the turn goes on.
fn a_summary_that_fails(summary: Summary, name: &str) {
    let dir = workspace(name);
    // Compaction starts early and folding never does, so the only thing the arm can do is the summary that fails.
    // A read is about 3,000 tokens: thirty of them stay under the model's window, so nothing overflows.
    let model = model(vec![25], summary);
    let policy = ContextPolicy {
        keep_recent: 40,
        compact_at: 0.3,
        fold_at: 5.0,
        ..ContextPolicy::default()
    };
    let client = run(&model, &dir, Some(policy), &["read it twenty-five times"]);
    let posts = model.mock.posts();
    let real: Vec<&Value> = posts
        .iter()
        .filter(|body| !is_summary_request(body))
        .collect();
    let attempts = posts.len() - real.len();

    assert!(
        (1..=10).contains(&attempts),
        "tried again and again: {attempts}"
    );

    // Every request is the one before with the new messages added: nothing was replaced, folded or dropped.
    for pair in real.windows(2) {
        let (before, after) = (
            unmarked(&pair[0]["messages"]),
            unmarked(&pair[1]["messages"]),
        );

        assert_eq!(&after[..before.len()], &before[..], "the history changed");
    }

    assert!(
        client
            .updates()
            .iter()
            .filter_map(|update| update["content"]["text"].as_str())
            .any(|text| text.contains("could not be compacted")),
        "the person is told"
    );
}

#[test]
fn a_refused_summary_changes_nothing() {
    a_summary_that_fails(Summary::Refused, "ctx-refused");
}

#[test]
fn a_summary_cut_off_by_the_output_limit_is_not_used() {
    a_summary_that_fails(Summary::CutOff, "ctx-cutoff");
}

#[test]
fn a_summary_the_model_declined_to_finish_is_not_used() {
    a_summary_that_fails(Summary::Refusal, "ctx-refusal");
}

#[test]
fn the_arm_leaves_room_for_the_reply() {
    let dir = workspace("ctx-room");
    let model = model(vec![40], Summary::Written);
    let policy = ContextPolicy {
        keep_recent: 20,
        ..ContextPolicy::default()
    };
    // A reply of 40,000 tokens leaves 60,000 of the window for the prompt, and a model that holds the two to the window
    // refuses a prompt over that: judged against the whole window the arm would act at 80,000, too late.
    let _client = run_replying(&model, &dir, Some(policy), &["read it forty times"], 40_000);
    let posts = model.mock.posts();

    assert_eq!(model.overflows.load(Ordering::SeqCst), 0);
    assert!(posts.iter().any(is_summary_request), "it compacted");
    assert!(posts.iter().all(|body| tokens(body) + 40_000 <= WINDOW));
}

#[test]
fn the_summary_is_written_from_the_results_and_not_from_their_notes() {
    let dir = workspace("ctx-source");
    // Each call is preceded by 6,000 characters of the model's own text, which no fold takes back, so the context fills
    // after the folds have done what they can and a compaction finds notes in the history.
    let model = chatty_model(vec![40], Summary::Written, 6_000);
    let policy = ContextPolicy {
        fold_at: 0.2,
        compact_at: 0.6,
        keep_recent: 8,
        ..ContextPolicy::default()
    };
    let _client = run(&model, &dir, Some(policy), &["read it forty times"]);
    let posts = model.mock.posts();
    let asked: Vec<&Value> = posts
        .iter()
        .filter(|body| is_summary_request(body))
        .collect();

    assert!(!asked.is_empty(), "it compacted");
    assert!(
        posts
            .iter()
            .any(|body| texts(body).iter().any(|text| text.starts_with("[folded:"))),
        "and folded"
    );

    for body in asked {
        let told = texts(body).join("\n");

        assert!(!told.contains("[folded:"), "the summary was told of notes");
        assert!(
            told.contains("line 0000 of the file"),
            "and not of the results"
        );
    }
}

#[test]
fn with_no_arm_each_request_is_the_one_before_with_the_new_messages_added() {
    let dir = workspace("ctx-pin");
    // A model that accepts everything: a tiny window would make the retries shrink a copy, which is not what this pins.
    let accepted = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&accepted);
    let mock = Mock::start_with(move |_| {
        let step = counted.fetch_add(1, Ordering::SeqCst);

        if step == 60 {
            a_text("finished", "end_turn")
        } else {
            a_tool(
                &format!("t{step}"),
                "read_file",
                r#"{"path":"big.txt"}"#,
                "tool_use",
            )
        }
    });
    let model = Model {
        mock,
        overflows: Arc::new(AtomicUsize::new(0)),
    };
    let _client = run(&model, &dir, None, &["read it sixty times"]);
    let posts = model.mock.posts();

    assert_eq!(posts.len(), 61);

    for pair in posts.windows(2) {
        let (before, after) = (
            pair[0]["messages"].as_array().unwrap(),
            pair[1]["messages"].as_array().unwrap(),
        );

        assert_eq!(after.len(), before.len() + 2);
        assert_eq!(&after[..before.len()], &before[..]);
    }

    for body in &posts {
        let text = body.to_string();

        assert!(!text.contains("cache_control") && !text.contains("[folded:"));
        assert!(body["system"].is_string());
    }

    assert!(posts.iter().all(|body| !is_summary_request(body)));
}

/// An Anthropic reply of text that read 1,000 tokens from the prompt cache and wrote 500 to it.
fn a_cached_text() -> Reply {
    Reply::Sse(
        event(
            "message_start",
            json!({ "type": "message_start", "message": { "usage": {
                "input_tokens": 10, "cache_read_input_tokens": 1000, "cache_creation_input_tokens": 500,
            } } }),
        ) + &event(
            "content_block_start",
            json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
        ) + &event(
            "content_block_delta",
            json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "ok" } }),
        ) + &event(
            "content_block_stop",
            json!({ "type": "content_block_stop", "index": 0 }),
        ) + &event(
            "message_delta",
            json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" }, "usage": { "output_tokens": 5 } }),
        ) + &event("message_stop", json!({ "type": "message_stop" })),
    )
}

/// The usage update a turn of [`a_cached_text`] sent, with the cache price the agent was given (if any).
fn usage_of_a_cached_turn(cache_price: Option<(f64, f64)>) -> Value {
    let dir = workspace("ctx-cost");
    let mock = Mock::start(vec![a_cached_text()]);
    let kit = kit(&dir);
    let mut config = agent(&mock, &kit, Scrubber::default());

    config.price = Some((3e-6, 15e-6));
    config.cache_price = cache_price;

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());

    client.drive(&session, "say ok", true);

    client
        .updates()
        .into_iter()
        .find(|update| update["sessionUpdate"] == "usage_update")
        .expect("a usage update")
}

#[test]
fn cached_tokens_are_priced_apart_and_the_update_says_when_they_are_not() {
    let cost = |update: &Value| update["cost"]["amount"].as_f64().unwrap();

    // With a cache price: 10 fresh tokens, 1,000 read, 500 written, 5 out. The context meter still counts all of them.
    let priced = usage_of_a_cached_turn(Some((0.3e-6, 3.75e-6)));

    assert_eq!(priced["used"], 1_515);
    assert!(
        (cost(&priced) - (10.0 * 3e-6 + 1_000.0 * 0.3e-6 + 500.0 * 3.75e-6 + 5.0 * 15e-6)).abs()
            < 1e-12
    );
    assert!(priced.get("_meta").is_none());

    // Without one they are priced at the input rate, and the update says so and what the counts were.
    let unpriced = usage_of_a_cached_turn(None);

    assert_eq!(unpriced["used"], 1_515);
    assert!((cost(&unpriced) - (1_510.0 * 3e-6 + 5.0 * 15e-6)).abs() < 1e-12);
    assert_eq!(unpriced["_meta"]["neore/cacheTokens"]["read"], 1_000);
    assert_eq!(unpriced["_meta"]["neore/cacheTokens"]["creation"], 500);
    assert!(unpriced["_meta"]["neore/costApproximate"].is_string());
}
