//! The agent started the way a starter starts it (S1c): the registered arguments with `--policy <json>` appended, and the
//! person's keys as the first line of standard input, none in the environment. On every platform, the Windows form of the
//! same claims included: the pipe is the same shape there.
//!
//! The starters themselves (the core's plan builder, the host's launch) are tested beside their code; this drives the real
//! binary with exactly what they produce.
//!
//! `cargo test --no-default-features --features agent --test agent_start`
#![cfg(feature = "agent")]

#[path = "common/acp_binary.rs"]
mod acp_binary;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use acp_binary::{Run, Start};
use device_core::agent_policy::{preamble_line, with_policy, AgentPolicy, Secrets, ShellPolicy};
use device_core::test_dir::TestDir;
use model_mock::{a_text, a_tool, tool_text, Mock};
use serde_json::{json, Value};

/// A key that is obviously fake.
const KEY: &str = "sk-test-planted";

/// The policy a host builds for itself: the working folder as the one root, no settings file (`dataDir` null), the keys on
/// the line.
fn host_policy(root: &Path) -> AgentPolicy {
    AgentPolicy {
        roots: vec![root.to_string_lossy().into_owned()],
        shell: ShellPolicy::default(),
        login_path: None,
        secrets: Some(Secrets::Stdin),
        data_dir: None,
        gateway_url: None,
    }
}

/// The arguments after `agent`, as the starters append them, as the JSON the harness passes to `--policy`.
fn policy_argument(policy: &AgentPolicy) -> Value {
    let args = with_policy(&["agent".to_owned()], policy).unwrap();

    assert_eq!(args[..2], ["agent", "--policy"]);

    serde_json::from_str(&args[2]).unwrap()
}

fn line_of(pairs: &[(&str, &str)]) -> String {
    let secrets: BTreeMap<String, String> = pairs
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();

    preamble_line(&secrets).unwrap().trim_end().to_owned()
}

#[test]
fn the_keys_come_on_the_first_line_and_the_tools_work_from_the_appended_policy() {
    let dir = TestDir::new("agent-start-line").canonical();

    std::fs::write(dir.join("present.txt"), "x").unwrap();

    let mock = Mock::start(vec![
        a_tool("t1", "list", "{}", "tool_use"),
        a_text("done", "end_turn"),
    ]);
    // The key is on the line and not in the environment (the environment holds the address, which is a setting).
    let mut run = Run::start(Start {
        policy: Some(policy_argument(&host_policy(&dir))),
        first_line: Some(line_of(&[("ANTHROPIC_API_KEY", KEY)])),
        env: vec![("ANTHROPIC_BASE_URL", mock.url.clone())],
    });
    let session = run.open(&dir);

    assert_eq!(
        run.prompt(&session, "list it")["result"]["stopReason"],
        "end_turn"
    );

    // The policy the starter appended reached the tools: they list the folder, with no settings file named.
    assert!(
        tool_text(&mock).contains("present.txt"),
        "{}",
        tool_text(&mock)
    );

    let (out, err) = run.finish();

    assert!(
        !out.contains(KEY) && !err.contains(KEY),
        "the key was echoed"
    );
}

#[test]
fn an_empty_first_line_is_still_a_line_and_a_missing_key_is_the_agents_own_refusal() {
    let dir = TestDir::new("agent-start-empty").canonical();
    let mut run = Run::start(Start {
        policy: Some(policy_argument(&host_policy(&dir))),
        first_line: Some(line_of(&[])),
        env: Vec::new(),
    });
    let init = run.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    // The `{}` line was read and thrown away; `initialize` was not taken for it.
    assert_eq!(run.answer(init)["result"]["protocolVersion"], 1);

    let new = run.request("session/new", json!({ "cwd": &*dir, "mcpServers": [] }));
    let answer = run.answer(new);

    assert_eq!(answer["error"]["code"], -32000, "{answer}");
}

#[test]
fn a_start_that_promised_the_line_and_sent_an_acp_frame_instead_ends_without_a_word() {
    let dir = TestDir::new("agent-start-noline").canonical();
    // The line that a starter forgot: the first thing on standard input is `initialize`.
    let mut run = Run::start(Start {
        policy: Some(policy_argument(&host_policy(&dir))),
        first_line: None,
        env: Vec::new(),
    });

    run.send(json!({
        "id": 1, "method": "initialize",
        "params": { "protocolVersion": 1, "clientCapabilities": {} },
    }));

    let status = run.close_and_wait(Duration::from_secs(20));

    assert!(status.is_some_and(|status| !status.success()), "{status:?}");
    assert!(
        run.frame(Duration::from_millis(200)).is_none(),
        "an answer was given"
    );
}
