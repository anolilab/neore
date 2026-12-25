//! Arm `s10` over ACP: the project's instruction files are read again at the start of a turn when one of them changed, and
//! without the arm (or without a change) the system prompt is exactly what the session opened with.
//!
//! `cargo test --no-default-features --features agent --test agent_instructions`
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

use acp_client::{stop_reason, Client};
use device_core::agent::Scrubber;
use model_mock::{a_text, Mock};
use serde_json::Value;
use toolkit::{agent, folder, kit, put};

fn system_text(request: &Value) -> String {
    match &request["system"] {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| block["text"].as_str())
            .collect(),
        _ => String::new(),
    }
}

/// Prompts a session twice-or-more in `dir`; `between[n]` runs before prompt `n + 1`. Returns the system prompt of each request.
fn run(dir: &std::path::Path, cwd: &str, armed: bool, between: &[&dyn Fn()]) -> Vec<String> {
    let mock = Mock::start(
        (0..=between.len())
            .map(|_| a_text("ok", "end_turn"))
            .collect(),
    );
    let kit = kit(dir);
    let mut config = agent(&mock, &kit, Scrubber::default());

    config.instruction_stamp = armed.then(|| kit.instruction_stamp_fn());

    let mut client = Client::start(config);
    let session = client.open_in(cwd);

    for turn in 0..=between.len() {
        if turn > 0 {
            between[turn - 1]();
        }

        let answer = client.drive(&session, "go", true);

        assert_eq!(stop_reason(&answer), "end_turn");
    }

    mock.posts().iter().map(system_text).collect()
}

#[test]
fn an_edited_file_is_read_again_and_the_prompt_says_so_once() {
    let dir = folder("instr-edit");

    put(&dir, "AGENTS.md", "rule: version one");

    let edit = || put(&dir, "AGENTS.md", "rule: version two, longer");
    let prompts = run(&dir, &dir.to_string_lossy(), true, &[&edit, &|| {}]);

    assert!(prompts[0].contains("version one") && !prompts[0].contains("Note:"));
    assert!(
        prompts[1].contains("version two, longer") && !prompts[1].contains("version one"),
        "{}",
        prompts[1]
    );
    assert!(
        prompts[1]
            .contains("instruction files changed since this session opened (AGENTS.md edited)"),
        "{}",
        prompts[1]
    );
    // No further change: the third turn sends the second's prompt byte for byte, with no new bytes.
    assert_eq!(prompts[1], prompts[2]);
}

#[test]
fn nothing_changed_means_the_prompt_is_the_one_the_session_opened_with() {
    let dir = folder("instr-same");

    put(&dir, "AGENTS.md", "rule: stay");

    let armed = run(&dir, &dir.to_string_lossy(), true, &[&|| {}, &|| {}]);
    let plain = run(&dir, &dir.to_string_lossy(), false, &[&|| {}, &|| {}]);

    assert_eq!(armed[0], armed[1]);
    assert_eq!(armed[1], armed[2]);
    // The arm leaves the unchanged prompt exactly as the baseline's.
    assert_eq!(armed, plain);
}

#[test]
fn without_the_arm_an_edit_is_not_noticed() {
    let dir = folder("instr-off");

    put(&dir, "AGENTS.md", "rule: version one");

    let edit = || put(&dir, "AGENTS.md", "rule: version two, longer");
    let prompts = run(&dir, &dir.to_string_lossy(), false, &[&edit]);

    assert!(prompts[1].contains("version one") && !prompts[1].contains("version two"));
    assert!(!prompts[1].contains("changed since"));
}

#[test]
fn a_file_that_appears_in_the_chain_is_picked_up() {
    let dir = folder("instr-new");
    let sub = dir.join("pkg");

    std::fs::create_dir_all(&sub).unwrap();
    put(&dir, "AGENTS.md", "rule: root");

    let add = || put(&dir, "pkg/CLAUDE.md", "rule: package only");
    let prompts = run(&dir, &sub.to_string_lossy(), true, &[&add]);

    assert!(!prompts[0].contains("package only"));
    assert!(prompts[1].contains("package only") && prompts[1].contains("rule: root"));
    assert!(
        prompts[1].contains("(pkg/CLAUDE.md added)"),
        "{}",
        prompts[1]
    );
}

#[test]
fn a_removed_file_leaves_the_prompt() {
    let dir = folder("instr-gone");

    put(&dir, "AGENTS.md", "rule: soon gone");

    let remove = || std::fs::remove_file(dir.join("AGENTS.md")).unwrap();
    let prompts = run(&dir, &dir.to_string_lossy(), true, &[&remove]);

    assert!(prompts[0].contains("soon gone"));
    assert!(!prompts[1].contains("soon gone") && prompts[1].contains("(AGENTS.md removed)"));
}

#[test]
fn a_file_over_the_limit_is_cut_as_at_open_and_a_file_nothing_reads_stays_silent() {
    let dir = folder("instr-limits");

    put(&dir, "AGENTS.md", "rule: small");

    // A CLAUDE.md beside an AGENTS.md is never read: its change alters no text, so nothing is said.
    let beside = || put(&dir, "CLAUDE.md", "never read");
    let big = || put(&dir, "AGENTS.md", &format!("{}END", "x".repeat(40 * 1024)));
    let prompts = run(&dir, &dir.to_string_lossy(), true, &[&beside, &big]);

    assert_eq!(prompts[0], prompts[1]);
    assert!(!prompts[2].contains("END"), "the 32 KiB limit holds");
    assert!(prompts[2].contains("(AGENTS.md edited)"));
    assert!(prompts[2].len() < 40 * 1024);
}

#[test]
fn a_file_that_becomes_a_link_to_a_secret_is_not_read() {
    let dir = folder("instr-secret");

    put(&dir, "AGENTS.md", "rule: plain");
    put(&dir, ".env", "TOKEN=in-the-prompt");

    let relink = || {
        std::fs::remove_file(dir.join("AGENTS.md")).unwrap();
        std::os::unix::fs::symlink(dir.join(".env"), dir.join("AGENTS.md")).unwrap();
    };
    let prompts = run(&dir, &dir.to_string_lossy(), true, &[&relink]);

    assert!(!prompts[1].contains("in-the-prompt"), "{}", prompts[1]);
}
