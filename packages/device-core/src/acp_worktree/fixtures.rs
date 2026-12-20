//! A real repository with a linked worktree, for the tests that run a command in one.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::json;

use super::*;
use crate::acp::AcpUpdate;
use crate::engine::SettingsUpdate;
use crate::test_dir::TestDir;

pub(crate) const ID: &str = "0a1b2c3d";
pub(crate) const BRANCH: &str = "neore/0a1b2c3d";

/// Runs git in `folder` with the user's own configuration out of the way.
pub(crate) fn git(folder: &Path, args: &[&str]) {
    let output = Command::new("git")
        .args(args)
        .current_dir(folder)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.com")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.com")
        .output()
        .expect("git runs");

    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

pub(crate) struct World {
    pub container: PathBuf,
    pub dir: TestDir,
    pub folder_id: String,
    pub repo: PathBuf,
    pub state: DeviceState,
    pub worktree: PathBuf,
}

/// An approved repository `<dir>/shared/repo` with one commit, a device with one agent approved for it, and (when
/// `switch_on`) its worktrees switch on. The worktree is made by git at the path the core derives, not yet registered.
pub(crate) fn world(name: &str, switch_on: bool) -> World {
    let dir = TestDir::at(&format!("acp-wt-{name}"));
    let shared = dir.join("shared");
    let repo = shared.join("repo");

    std::fs::create_dir_all(&repo).unwrap();

    let shared = std::fs::canonicalize(shared).unwrap();
    let repo = std::fs::canonicalize(repo).unwrap();

    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-q", "-m", "first"]);

    let state = DeviceState::new(&dir.join("data"), Box::new(|_| {}));

    state
        .acp_update(AcpUpdate::SaveAgent {
            args: Vec::new(),
            command: "/bin/agent".into(),
            key: "agent".into(),
            label: "Agent".into(),
        })
        .unwrap();

    let view = state
        .acp_update(AcpUpdate::Grant {
            agent_key: "agent".into(),
            folder: repo.to_string_lossy().into_owned(),
        })
        .unwrap();
    let folder_id = view.consents[0].folder_id.clone();

    state
        .settings_update(
            serde_json::from_value(json!({ "roots": [shared.to_string_lossy()] })).unwrap(),
        )
        .unwrap();

    if switch_on {
        switch(&state, &folder_id, true);
    }

    let worktree = worktree_path(repo.to_str().unwrap(), ID).unwrap();
    let container = worktree.parent().unwrap().to_path_buf();

    std::fs::create_dir(&container).unwrap();
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            BRANCH,
            worktree.to_str().unwrap(),
        ],
    );

    let worktree = std::fs::canonicalize(worktree).unwrap();

    World {
        container,
        dir,
        folder_id,
        repo,
        state,
        worktree,
    }
}

/// Turns a folder's worktrees switch on or off the way the window does, naming the pairing epoch it read.
pub(crate) fn switch(state: &DeviceState, folder_id: &str, on: bool) {
    let epoch = state.settings_view().pairing_epoch;
    let update: SettingsUpdate = serde_json::from_value(json!({
        "expectPairingEpoch": epoch,
        "folderFeatures": { "folderId": folder_id, "worktrees": on },
    }))
    .unwrap();

    state.settings_update(update).unwrap();
}

pub(crate) fn registration(world: &World) -> String {
    use std::os::unix::fs::MetadataExt;

    let meta = std::fs::metadata(&world.container).unwrap();

    json!({
        "branch": BRANCH, "containerDev": meta.dev().to_string(), "containerIno": meta.ino().to_string(),
        "folderId": world.folder_id, "id": ID, "threadId": "thread-1",
    })
    .to_string()
}

/// The world with its worktree registered.
pub(crate) fn registered(name: &str) -> World {
    let world = world(name, true);

    world
        .state
        .acp_worktree_register(&registration(&world))
        .unwrap();

    world
}

/// The person's own git configuration is outside the sandbox, and git refuses to run when it cannot read it; a
/// terminal that runs git says where its configuration is, as an agent does.
pub(crate) fn git_env() -> Vec<(String, String)> {
    vec![
        ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()),
        ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
    ]
}
