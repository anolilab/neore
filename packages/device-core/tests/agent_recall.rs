//! Arm `s3a` and the `recall` tool over ACP: a result that is folded or summarised away is still in the session's record, its
//! note and the list after a summary give its handle, and `recall` reads the original back; with no record, no tool or no
//! arm nothing changes.
//!
//! `cargo test --no-default-features --features agent --test agent_recall`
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

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use acp_client::{stop_reason, Client};
use device_core::agent::{Config, ContextPolicy, Recall, Scrubber};
use device_core::agent_sessions::Folder;
use model_mock::{a_text, a_tool, Mock};
use serde_json::Value;
use toolkit::{agent, folder, kit};

const SUMMARY: &str = "SUMMARY: the person asked to read big.txt again and again.";

fn is_summary_request(body: &Value) -> bool {
    body.get("tools").is_none()
}

/// The text of every message of a request, and of each tool result in it.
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

/// A folder with a file whose reads are about 2,000 tokens each.
fn workspace(name: &str) -> device_core::test_dir::TestDir {
    let dir = folder(name);
    let text: String = (0..300)
        .map(|n| format!("line {n:04} of the file\n"))
        .collect();

    std::fs::write(dir.join("big.txt"), text).unwrap();

    dir
}

/// A model that reads `big.txt` for `reads` replies, then calls `recall` with `handle` (if any) and then finishes. A request for
/// a summary is answered with [`SUMMARY`].
fn model(reads: usize, handle: Option<&'static str>) -> Mock {
    let step = Arc::new(AtomicUsize::new(0));

    Mock::start_with(move |body| {
        if is_summary_request(body) {
            return a_text(SUMMARY, "end_turn");
        }

        let at = step.fetch_add(1, Ordering::SeqCst);

        match (at.cmp(&reads), handle) {
            (std::cmp::Ordering::Less, _) => a_tool(
                &format!("t{at}"),
                "read_file",
                r#"{"path":"big.txt"}"#,
                "tool_use",
            ),
            (std::cmp::Ordering::Equal, Some(handle)) => a_tool(
                "r1",
                "recall",
                &format!(r#"{{"handle":"{handle}"}}"#),
                "tool_use",
            ),
            _ => a_text("finished", "end_turn"),
        }
    })
}

struct Run {
    _client: Client,
    sessions: Folder,
}

fn run(mock: &Mock, dir: &std::path::Path, policy: Option<ContextPolicy>, recall: bool) -> Run {
    let sessions = Folder::at(dir.join("saved"));
    let kit = kit(dir);
    let mut config: Config = agent(mock, &kit, Scrubber::default());

    config.step_cap = 500;
    config.sessions = Some(sessions.clone());
    config.cache = policy.is_some();
    config.context_policy = policy;

    if recall {
        config
            .tools
            .push(Arc::new(Recall::new(sessions.clone(), Scrubber::default())));
    }

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());
    let answer = client.drive(&session, "read it", true);

    assert_eq!(stop_reason(&answer), "end_turn", "{answer}");
    assert!(answer["result"].get("_meta").is_none(), "{answer}");

    Run {
        _client: client,
        sessions,
    }
}

/// The record of the one session, as lines of text.
fn record(run: &Run) -> String {
    let ids = run.sessions.ids();

    assert_eq!(ids.len(), 1);

    std::fs::read_to_string(run.sessions.path().join(format!("{}.jsonl", ids[0]))).unwrap()
}

/// What the `recall` call of the last request got back.
fn recalled(mock: &Mock) -> String {
    let posts = mock.posts();

    posts
        .iter()
        .rev()
        .flat_map(texts_of_results)
        .find(|(id, _)| id == "r1")
        .map(|(_, text)| text)
        .expect("a result for the recall call")
}

fn texts_of_results(body: &Value) -> Vec<(String, String)> {
    body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|message| message["content"].as_array().cloned().unwrap_or_default())
        .filter(|block| block["type"] == "tool_result")
        .map(|block| {
            (
                block["tool_use_id"].as_str().unwrap_or("").to_owned(),
                block["content"].as_str().unwrap_or("").to_owned(),
            )
        })
        .collect()
}

#[test]
fn a_folded_result_names_its_handle_and_recall_gives_the_original_back() {
    let dir = workspace("recall-fold");
    let mock = model(60, Some("T1"));
    let run = run(&mock, &dir, Some(ContextPolicy::default()), true);
    let posts = mock.posts();
    let notes: Vec<String> = posts
        .iter()
        .flat_map(texts)
        .filter(|text| text.starts_with("[folded: Read big.txt"))
        .collect();

    assert!(!notes.is_empty(), "old results were folded");
    assert!(
        notes
            .iter()
            .any(|note| note.contains("Call recall with T1 to read it again.")),
        "{notes:?}"
    );
    // A note that names a handle does not tell the model to run the tool again.
    assert!(notes
        .iter()
        .all(|note| !note.contains("Run the tool again")));

    // The original of the first result: whole, as the tool first returned it.
    let first = recalled(&mock);

    assert!(first.contains("line 0000 of the file") && first.contains("line 0299 of the file"));
    assert!(!first.starts_with("[folded"));

    // Nothing was written twice: the handle is one number on the line the record already had.
    let record = record(&run);

    assert_eq!(
        record.matches(r#""h":1,"#).count(),
        1,
        "one line carries T1"
    );
    assert_eq!(record.matches(r#""t":"result""#).count(), 61);

    // What `recall` itself returned is a copy of a result that has its handle: it gets none of its own.
    let own: Value = record
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|line| line["t"] == "result" && line["id"] == "r1")
        .expect("the recall call's result line");

    assert!(own.get("h").is_none(), "{own}");
}

#[test]
fn a_summary_lists_the_results_it_took_out_and_they_can_still_be_read() {
    let dir = workspace("recall-compact");
    let mock = model(60, Some("T2"));
    // No folding, a compaction early: the summary replaces the oldest results.
    let policy = ContextPolicy {
        fold_at: 10.0,
        compact_at: 0.5,
        ..ContextPolicy::default()
    };
    let run = run(&mock, &dir, Some(policy), true);
    let posts = mock.posts();
    let listed: Vec<String> = posts
        .iter()
        .filter(|body| !is_summary_request(body))
        .flat_map(texts)
        .filter(|text| text.contains("read one again with the recall tool"))
        .collect();

    assert!(
        !listed.is_empty(),
        "a compaction happened and listed what it took"
    );
    assert!(
        listed
            .iter()
            .any(|text| text.contains("T1 Read big.txt (") && text.contains("T2 Read big.txt (")),
        "{listed:?}"
    );
    assert!(listed.iter().all(|text| text.contains(SUMMARY)));

    // The original of a result the summary replaced is still there to read.
    assert!(recalled(&mock).contains("line 0150 of the file"));
    assert!(record(&run).contains(r#""t":"splice""#));
}

#[test]
fn a_result_with_no_record_to_read_it_from_says_its_output_is_gone() {
    let dir = workspace("recall-none");
    let mock = model(60, None);
    let kit = kit(&dir);
    let mut config: Config = agent(&mock, &kit, Scrubber::default());

    // The arm is on, and nothing is saved and there is no tool: the notes cannot name a handle.
    config.step_cap = 500;
    config.cache = true;
    config.context_policy = Some(ContextPolicy::default());

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());
    let answer = client.drive(&session, "read it", true);

    assert_eq!(stop_reason(&answer), "end_turn", "{answer}");

    let notes: Vec<String> = mock
        .posts()
        .iter()
        .flat_map(texts)
        .filter(|text| text.starts_with("[folded: Read big.txt"))
        .collect();

    assert!(!notes.is_empty());
    assert!(notes.iter().all(|note| note
        .contains("The output is gone; running it again may differ or repeat its effect.")));
    assert!(notes.iter().all(|note| !note.contains("recall")));
}

#[test]
fn without_the_arm_the_record_and_the_tools_are_as_they_were() {
    let dir = workspace("recall-off");
    let mock = model(3, None);
    let run = run(&mock, &dir, None, false);
    let posts = mock.posts();

    assert!(!record(&run).contains(r#""h":"#));

    for body in &posts {
        let names: Vec<&str> = body["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();

        assert!(!names.contains(&"recall"), "{names:?}");
    }
}

#[test]
fn the_recall_tool_refuses_a_handle_that_was_never_given() {
    let dir = workspace("recall-unknown");
    let mock = model(1, Some("T9"));
    let _run = run(&mock, &dir, Some(ContextPolicy::default()), true);

    assert!(recalled(&mock).contains("no result is kept under T9"));
}
