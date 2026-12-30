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
use device_core::agent::{Catalog, Config, ContextPolicy, Scrubber};
use device_core::agent_sessions::Folder;
use model_mock::{a_text, a_tool, config, event, tool_text, Mock, Reply};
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
    assert!(
        text.iter().any(|text| text == "first: read it"),
        "the opening request is kept whole, though the cut took its message"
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

#[test]
fn after_two_compactions_every_prompt_is_still_there_once_and_the_opening_one_leads() {
    let dir = workspace("ctx-twice");
    let model = model(vec![30, 60, 90], Summary::Written);
    let policy = ContextPolicy {
        keep_recent: 200,
        ..ContextPolicy::default()
    };
    let _client = run(
        &model,
        &dir,
        Some(policy),
        &[
            "OPENING: the task is to read big.txt",
            "RULE: keep reading it",
            "LAST: and again",
        ],
    );
    let posts = model.mock.posts();
    let summaries = posts.iter().filter(|body| is_summary_request(body)).count();

    assert!(summaries >= 2, "two compactions: {summaries}");
    assert_eq!(model.overflows.load(Ordering::SeqCst), 0);

    let text = texts(posts.last().unwrap());
    let count = |wanted: &str| text.iter().filter(|text| text.as_str() == wanted).count();

    for prompt in [
        "OPENING: the task is to read big.txt",
        "RULE: keep reading it",
        "LAST: and again",
    ] {
        assert_eq!(count(prompt), 1, "{prompt}: {text:?}");
    }

    // One list of the person's prompts, not one inside another; the summary of the first round is not taken for a prompt.
    assert_eq!(
        text.iter()
            .filter(|text| text.starts_with("[What the person asked"))
            .count(),
        1
    );
    assert!(
        text.iter()
            .position(|text| text == "OPENING: the task is to read big.txt")
            < text.iter().position(|text| text == "RULE: keep reading it")
    );
}

#[test]
fn the_request_the_work_is_on_is_restated_whole_however_long_it_is() {
    let dir = workspace("ctx-live");
    let model = model(vec![5, 70], Summary::Written);
    // Instructions at the very end of a request far longer than any earlier one may be.
    let live = format!(
        "{} AND FINALLY: never touch tests/",
        "make it faster. ".repeat(700)
    );
    let policy = ContextPolicy {
        keep_recent: 200,
        ..ContextPolicy::default()
    };
    let _client = run(&model, &dir, Some(policy), &["OPENING: read it", &live]);
    let posts = model.mock.posts();

    assert!(live.len() > 10_000);
    assert!(
        posts.iter().filter(|body| is_summary_request(body)).count() >= 1,
        "the live request was taken out of the history by a compaction"
    );

    let text = texts(posts.last().unwrap());

    assert_eq!(
        text.iter().filter(|text| **text == live).count(),
        1,
        "the whole request is there once"
    );
}

/// A session in which one read returns about 120,000 bytes, as the model saw it.
fn a_big_read(arm: Option<ContextPolicy>, name: &str) -> String {
    let dir = folder(name);
    let text: String = (0..4000)
        .map(|n| format!("row {n:05} of a big file\n"))
        .collect();

    std::fs::write(dir.join("huge.txt"), text).unwrap();

    let mock = Mock::start(vec![
        a_tool(
            "t0",
            "read_file",
            r#"{"path":"huge.txt","limit":2000}"#,
            "tool_use",
        ),
        a_text("done", "end_turn"),
    ]);
    let kit = kit(&dir);
    let mut config: Config = agent(&mock, &kit, Scrubber::default());

    config.context_policy = arm;

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());
    let answer = client.drive(&session, "read it", true);

    assert_eq!(stop_reason(&answer), "end_turn", "{answer}");

    tool_text(&mock)
}

#[test]
fn only_the_arm_caps_what_a_tool_gives_back() {
    let off = a_big_read(None, "ctx-cap-off");
    let on = a_big_read(Some(ContextPolicy::default()), "ctx-cap-on");

    assert!(
        off.len() > 50_000 && !off.contains("left out of the middle"),
        "{}",
        off.len()
    );
    // The window the mock list reports is 100,000 tokens: a cap of 10% of it, three bytes to a token, is under the floor.
    let cap = ContextPolicy::default().result_cap(WINDOW);

    assert!(on.len() <= cap, "{} over {cap}", on.len());
    assert!(on.contains("bytes left out of the middle") && on.contains("is in "));
}

/// A catalog that prices one model and gives another a window the provider's own list contradicts.
fn catalog() -> Arc<Catalog> {
    Arc::new(
        Catalog::parse(
            r#"{"schema":1,"generatedAt":"2026-01-02","models":[
            {"id":"vendor/claude-x","modelApiId":"vendor/claude-x","context_window":200000,
             "pricing":{"input_per_million":3,"output_per_million":15,"cached_input_per_million":0.3,"cache_write_per_million":3.75}},
            {"id":"vendor/m1","modelApiId":"vendor/m1","context_window":1047576,
             "pricing":{"input_per_million":3,"output_per_million":15}}]}"#,
        )
        .unwrap(),
    )
}

/// The usage update of one turn that used 10 tokens in, 1,000 read from the cache, 500 written to it and 5 out (`cached`), or
/// 10 in and 5 out, for the model the agent was started with, as `start` sets the agent up.
fn usage_of(cached: bool, arm: bool, start: impl FnOnce(&mut Config)) -> Value {
    let mock = Mock::start(vec![if cached {
        a_cached_text()
    } else {
        a_text("ok", "end_turn")
    }]);
    let mut config = config(&mock);

    config.catalog = catalog();
    config.context_policy = arm.then(ContextPolicy::default);
    start(&mut config);

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "hi");

    client.response(id);

    client
        .updates()
        .into_iter()
        .find(|update| update["sessionUpdate"] == "usage_update")
        .unwrap()
}

fn amount(update: &Value) -> f64 {
    update["cost"]["amount"].as_f64().expect("a cost")
}

#[test]
fn the_catalog_fills_what_the_list_and_the_starter_left_out_and_nothing_else() {
    let typed =
        |name: &'static str| move |config: &mut Config| config.typed_model = Some(name.into());

    // Not listed by the provider: the catalog's window and price (10 in, 5 out at 3 and 15 dollars per million).
    let unlisted = usage_of(false, true, typed("anthropic:claude-x"));

    assert_eq!(unlisted["size"], 200_000);
    assert!((amount(&unlisted) - (10.0 * 3e-6 + 5.0 * 15e-6)).abs() < 1e-12);

    // Listed by the provider (the mock lists `m1` with 100,000): its own window stays, whatever the catalog says of it.
    let listed = usage_of(false, true, typed("anthropic:m1"));

    assert_eq!(listed["size"], 100_000);

    // Without the arm the typed model replaces its list entry as it always did: the default window.
    assert_eq!(
        usage_of(false, false, typed("anthropic:m1"))["size"],
        128_000
    );

    // A window the starter named goes before the catalog's; without one the catalog's holds.
    let named = usage_of(false, true, |config| {
        config.typed_model = Some("anthropic:claude-x".into());
        config.default_context = 50_000;
        config.default_context_named = true;
    });

    assert_eq!(named["size"], 50_000);

    // It also goes before the provider's own figure for a listed model (the mock lists `m1` with 100,000), with the arm and
    // without it, and a window that was not named leaves the provider's figure as it was.
    for arm in [true, false] {
        let named_listed = usage_of(false, arm, |config| {
            config.typed_model = Some("anthropic:m1".into());
            config.default_context = 50_000;
            config.default_context_named = true;
        });

        assert_eq!(named_listed["size"], 50_000);
    }

    // The route's price is the price that ran, and it is exactly its own, not the catalog's.
    let routed = usage_of(false, true, |config| {
        config.typed_model = Some("anthropic:claude-x".into());
        config.price = Some((1e-6, 4e-6));
    });

    assert!((amount(&routed) - (10.0 * 1e-6 + 5.0 * 4e-6)).abs() < 1e-12);

    // A model the catalog does not list: the default window and no cost line. Without the arm the catalog is not read.
    let unknown = usage_of(false, true, typed("anthropic:nobody-listed-this"));

    assert_eq!(unknown["size"], 128_000);
    assert!(unknown.get("cost").is_none());

    let off = usage_of(false, false, typed("anthropic:claude-x"));

    assert_eq!(off["size"], 128_000);
    assert!(off.get("cost").is_none());
}

#[test]
fn the_catalogs_cache_prices_price_a_cached_turn_unless_the_starter_named_them() {
    let typed = |config: &mut Config| config.typed_model = Some("anthropic:claude-x".into());
    // 10 fresh tokens, 1,000 read at 0.3 dollars per million, 500 written at 3.75, 5 out.
    let from_catalog = usage_of(true, true, typed);

    assert!(
        (amount(&from_catalog) - (10.0 * 3e-6 + 1_000.0 * 0.3e-6 + 500.0 * 3.75e-6 + 5.0 * 15e-6))
            .abs()
            < 1e-12
    );
    assert!(from_catalog.get("_meta").is_none());

    let named = usage_of(true, true, |config| {
        config.typed_model = Some("anthropic:claude-x".into());
        config.cache_price = Some((0.1e-6, 9e-6));
    });

    assert!(
        (amount(&named) - (10.0 * 3e-6 + 1_000.0 * 0.1e-6 + 500.0 * 9e-6 + 5.0 * 15e-6)).abs()
            < 1e-12
    );

    // A route price is not the catalog's: its cache price does not go with it, so cached tokens cost the input rate.
    let routed = usage_of(true, true, |config| {
        config.typed_model = Some("anthropic:claude-x".into());
        config.price = Some((1e-6, 4e-6));
    });

    assert!((amount(&routed) - (1_510.0 * 1e-6 + 5.0 * 4e-6)).abs() < 1e-12);
    assert!(routed["_meta"]["neore/costApproximate"].is_string());
}

#[test]
fn a_compaction_is_in_the_record_and_a_new_agent_loads_the_history_the_live_one_had() {
    let dir = workspace("ctx-saved");
    let record = folder("ctx-saved-record");
    let (live_record, loaded_record) = (
        Folder::at(record.join("live")),
        Folder::at(record.join("loaded")),
    );
    // Two compactions' worth of reads, and then a prompt that is answered at once.
    let model = model(vec![40, 80, 82], Summary::Written);
    let policy = ContextPolicy {
        keep_recent: 40,
        ..ContextPolicy::default()
    };
    let kit = kit(&dir);
    let mut config: Config = agent(&model.mock, &kit, Scrubber::default());

    config.step_cap = 500;
    config.cache = true;
    config.price = Some((3e-6, 15e-6));
    config.context_policy = Some(policy.clone());
    config.sessions = Some(live_record.clone());

    let mut live = Client::start(config);
    let session = live.open_in(&dir.to_string_lossy());

    for prompt in ["first: read it", "latest request: read it forty more times"] {
        assert_eq!(stop_reason(&live.drive(&session, prompt, true)), "end_turn");
    }

    assert!(
        model.mock.posts().iter().any(is_summary_request),
        "the session was compacted"
    );

    // The record holds the splice, as a line of its own.
    let file =
        std::fs::read_to_string(live_record.path().join(format!("{session}.jsonl"))).unwrap();

    assert!(
        file.lines().any(|line| line.contains(r#""t":"splice""#)),
        "no splice in the record"
    );

    let paid_before = model.mock.posts().len();

    // A copy of the record as it is now is what a new agent loads; the live one goes on with the next prompt.
    std::fs::create_dir_all(loaded_record.path()).unwrap();
    std::fs::copy(
        live_record.path().join(format!("{session}.jsonl")),
        loaded_record.path().join(format!("{session}.jsonl")),
    )
    .unwrap();
    assert_eq!(
        stop_reason(&live.drive(&session, "and now say done", true)),
        "end_turn"
    );

    let first_after = |model: &Model| {
        model
            .mock
            .posts()
            .into_iter()
            .find(|body| {
                !is_summary_request(body)
                    && texts(body).last().map(String::as_str) == Some("and now say done")
            })
            .expect("a request with the next prompt")
    };
    let live_next = first_after(&model);

    // The new agent is given the copy and the same prompt: it sends the model what the live one did.
    let again = self::model(vec![0], Summary::Written);
    let kit = self::kit(&dir);
    let mut config: Config = agent(&again.mock, &kit, Scrubber::default());

    config.step_cap = 500;
    config.cache = true;
    config.price = Some((3e-6, 15e-6));
    config.context_policy = Some(policy);
    config.sessions = Some(loaded_record);

    let mut loaded = Client::start(config);
    let id = loaded.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    loaded.response(id);

    let id = loaded.request(
        "session/load",
        json!({ "sessionId": session, "cwd": dir.to_string_lossy(), "mcpServers": [] }),
    );

    assert!(loaded.response(id)["result"].is_object());
    assert_eq!(
        stop_reason(&loaded.drive(&session, "and now say done", true)),
        "end_turn"
    );

    let loaded_next = first_after(&again);

    assert_eq!(pairs(&loaded_next), Ok(()));
    assert_eq!(
        unmarked(&loaded_next["messages"]),
        unmarked(&live_next["messages"]),
        "what a new agent sends is what the live one sent"
    );

    // Its cost goes on from the live one's: every request so far, the summaries' too, at 10 tokens in and 5 out.
    let requests = paid_before + again.mock.posts().len();
    let cost = loaded
        .updates()
        .iter()
        .rev()
        .find(|update| update["sessionUpdate"] == "usage_update")
        .map(amount)
        .unwrap();

    assert!((cost - requests as f64 * (10.0 * 3e-6 + 5.0 * 15e-6)).abs() < 1e-12);
}
