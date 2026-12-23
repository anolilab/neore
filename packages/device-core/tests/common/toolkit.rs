//! The first-party agent's tools as the tests use them: a folder, a policy for it, and the tools called directly.
#![allow(dead_code)]

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use device_core::agent::Scrubber;
use device_core::agent::{Arms, Config, Ctx, Tool, Toolkit};
use device_core::agent_policy::AgentPolicy;
use device_core::test_dir::TestDir;
use serde_json::{json, Value};

use crate::model_mock::{config, Mock};

/// A folder for a test, by its real path.
pub fn folder(name: &str) -> TestDir {
    TestDir::new(name).canonical()
}

/// The policy that approves `root` and nothing else, with no data folder (a host's).
pub fn policy(root: &Path) -> AgentPolicy {
    AgentPolicy::parse(&json!({ "roots": [root], "dataDir": null }).to_string()).unwrap()
}

pub fn kit(root: &Path) -> Arc<Toolkit> {
    Toolkit::new(policy(root).resolve(), Scrubber::default())
}

/// The tools with the `s4a` arm on (`apply_patch`, `search`, `find_files`, `outline`, `plan`).
pub fn armed(root: &Path) -> Arc<Toolkit> {
    armed_with(root, Scrubber::default())
}

pub fn armed_with(root: &Path, scrubber: Scrubber) -> Arc<Toolkit> {
    Toolkit::with_arms(
        policy(root).resolve(),
        scrubber,
        Arms {
            s4a: true,
            ..Arms::default()
        },
    )
}

/// A file with `text` in it, its folders made.
pub fn put(dir: &Path, name: &str, text: &str) {
    let path = dir.join(name);

    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

/// A call made in the session `s1`, working in `root`.
pub fn ctx(root: &Path) -> Ctx {
    Ctx {
        session: "s1".into(),
        cwd: root.to_string_lossy().into_owned(),
        read_only: false,
        approved: None,
        result_cap: None,
    }
}

pub fn tool(kit: &Arc<Toolkit>, name: &str) -> Arc<dyn Tool> {
    kit.tools()
        .into_iter()
        .find(|tool| tool.spec().name == name)
        .unwrap_or_else(|| panic!("no tool {name}"))
}

pub fn call(kit: &Arc<Toolkit>, root: &Path, name: &str, input: Value) -> Result<String, String> {
    tool(kit, name).run(&ctx(root), input, &AtomicBool::new(false))
}

pub fn ok(result: Result<String, String>) -> String {
    result.unwrap_or_else(|error| panic!("a call that should work was refused: {error}"))
}

pub fn refused(result: Result<String, String>) -> String {
    match result {
        Ok(text) => panic!("a call that should be refused ran: {text}"),
        Err(error) => error,
    }
}

/// The agent's configuration over a scripted model, with the tools and what `main` adds: the scrubber and the project's
/// instructions for the folder a session opens in.
pub fn agent(mock: &Mock, kit: &Arc<Toolkit>, scrub: Scrubber) -> Config {
    let mut config = config(mock);

    config.tools = kit.tools();
    config.scrub = scrub;
    config.context = Some(kit.session_context_fn());

    config
}
