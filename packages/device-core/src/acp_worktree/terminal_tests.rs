//! A coding agent's terminal in a registered worktree, run in the real sandbox: what it may write, and when it starts.

use std::path::Path;
use std::time::Duration;

use serde_json::json;

use super::fixtures::{self, World};
use crate::acp::AcpUpdate;
use crate::acp_terminal::pin;
use crate::acp_terminal::TerminalRequest;
use crate::engine::DeviceState;
use crate::sandbox;
use crate::shell::Terminal;

/// A terminal in the registered worktree, or `None` (said aloud) where this computer has no sandbox.
fn worktree_world(name: &str) -> Option<World> {
    if !matches!(sandbox::support(), sandbox::Support::Available(_)) {
        eprintln!("skipping: no sandbox here");
        return None;
    }

    Some(fixtures::registered(name))
}

fn request(folder: &Path, line: &str) -> TerminalRequest {
    TerminalRequest {
        agent_key: "agent".into(),
        cwd: None,
        env: Vec::new(),
        folder: folder.to_string_lossy().into_owned(),
        line: line.into(),
        output_byte_limit: None,
    }
}

fn refusal(state: &DeviceState, request: &TerminalRequest) -> String {
    match state.acp_terminal_start(request) {
        Ok(_) => panic!("the terminal started"),
        Err(error) => error,
    }
}

/// Runs `line` in the worktree and answers whether it exited 0, with the output.
fn in_worktree(world: &World, line: &str) -> (bool, String) {
    let terminal = world
        .state
        .acp_terminal_start(&TerminalRequest {
            env: fixtures::git_env(),
            ..request(&world.worktree, line)
        })
        .unwrap_or_else(|error| panic!("the terminal did not start: {error}"));
    let exit = terminal.wait(Duration::from_secs(30)).expect("ended");

    (exit.exit_code == Some(0), terminal.output().output)
}

#[test]
fn a_terminal_in_a_registered_worktree_commits_to_its_branch_and_writes_nothing_else_of_the_repository(
) {
    let Some(world) = worktree_world("terminal-commit") else {
        return;
    };
    let (done, output) = in_worktree(
        &world,
        "echo b > b.txt && git add b.txt && git -c user.name=t -c user.email=t@e commit -q -m two && git log --oneline | wc -l",
    );

    assert!(done, "{output}");
    assert!(output.trim().ends_with('2'), "{output}");

    let git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(["-C", world.repo.to_str().unwrap()])
            .args(args)
            .output()
            .unwrap();

        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    };

    assert_eq!(git(&["rev-list", "--count", fixtures::BRANCH]), "2");
    // The parent's own branch, working tree and index are as they were.
    assert_eq!(git(&["rev-list", "--count", "main"]), "1");
    assert_eq!(git(&["status", "--porcelain"]), "");
    assert!(!world.repo.join("b.txt").exists());
}

#[test]
fn a_terminal_in_a_registered_worktree_cannot_write_the_parents_tree_hooks_config_or_head() {
    let Some(world) = worktree_world("terminal-refuses") else {
        return;
    };
    let repo = world.repo.display();

    for target in [
        format!("{repo}/x"),
        format!("{repo}/a.txt"),
        format!("{repo}/.git/hooks/pre-commit"),
        format!("{repo}/.git/config"),
        format!("{repo}/.git/HEAD"),
        format!("{repo}/.git/packed-refs"),
        format!("{repo}/.git/info/exclude"),
        format!("{repo}/../x"),
        format!("{}/ffffffff", world.container.display()),
        format!("{}/../x", world.worktree.display()),
    ] {
        let (done, output) = in_worktree(&world, &format!("echo x > '{target}'"));

        assert!(!done, "{target} was written: {output}");
    }

    let git = |args: &[&str]| {
        std::process::Command::new("git")
            .args(["-C", world.repo.to_str().unwrap()])
            .args(args)
            .output()
            .unwrap()
    };

    assert!(!world.repo.join("x").exists());
    assert!(!world.repo.join(".git/hooks/pre-commit").exists());
    assert_eq!(
        std::fs::read_to_string(world.repo.join("a.txt")).unwrap(),
        "a\n"
    );
    assert!(git(&["status", "--porcelain"]).stdout.is_empty());
    // The branches are the worktree's own to move: refs are writable, and the toggle's text says so.
    assert!(in_worktree(&world, &format!("echo x > '{repo}/.git/refs/heads/mine'")).0);
}

#[test]
fn a_registered_worktree_terminal_starts_where_the_repository_itself_is_the_shared_folder() {
    let Some(world) = worktree_world("terminal-shared-repo") else {
        return;
    };

    // The worktree is beside the repository, outside the one folder that is shared.
    world
        .state
        .settings_update(
            serde_json::from_value(json!({ "roots": [world.repo.to_string_lossy()] })).unwrap(),
        )
        .unwrap();

    assert!(world
        .state
        .acp_terminal_available(world.worktree.to_str().unwrap()));
    assert!(in_worktree(&world, "true").0);

    // A folder next to it that no one registered is not offered and is refused.
    let stranger = world.container.join("ffffffff");

    std::fs::create_dir(&stranger).unwrap();
    assert!(!world
        .state
        .acp_terminal_available(stranger.to_str().unwrap()));
    assert!(refusal(&world.state, &request(&stranger, "true")).contains("not approved"));
}

#[test]
fn a_terminal_refuses_a_worktree_while_its_switch_is_off_and_after_the_approval_is_gone() {
    let Some(world) = worktree_world("terminal-switch") else {
        return;
    };

    fixtures::switch(&world.state, &world.folder_id, false);
    assert!(refusal(&world.state, &request(&world.worktree, "true")).contains("not approved"));

    fixtures::switch(&world.state, &world.folder_id, true);
    assert!(in_worktree(&world, "true").0);

    world
        .state
        .acp_update(AcpUpdate::Revoke {
            agent_key: "agent".into(),
            folder_id: world.folder_id.clone(),
        })
        .unwrap();
    assert!(refusal(&world.state, &request(&world.worktree, "true")).contains("not approved"));
}

#[test]
fn a_terminal_refuses_a_worktree_whose_git_directory_was_swapped_for_a_link() {
    let Some(world) = worktree_world("terminal-gitdir-link") else {
        return;
    };
    let objects = world.repo.join(".git/objects");
    let moved = world.repo.join(".git/objects-moved");

    std::fs::rename(&objects, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &objects).unwrap();

    assert!(refusal(&world.state, &request(&world.worktree, "true")).contains("git directory"));
}

#[test]
fn a_terminal_pinned_to_a_worktree_alone_cannot_use_the_parents_git_directory() {
    // The state of things before the registry: a worktree as the only writable folder. Git cannot find the repository
    // it belongs to, let alone write its objects. This is why a registered worktree also gets the git directory.
    if !matches!(sandbox::support(), sandbox::Support::Available(_)) {
        eprintln!("skipping: no sandbox here");
        return;
    }

    let world = fixtures::world("alone", true);
    let (_pinned, writable) = pin(&world.worktree).unwrap();
    let policy = sandbox::policy_for_call(
        &sandbox::support(),
        false,
        sandbox::NetworkTier::Off,
        std::slice::from_ref(&writable),
        None,
    )
    .unwrap()
    .unwrap();
    let line = format!(
        "echo b > b.txt; git add b.txt && git -c user.name=t -c user.email=t@e commit -q -m two; \
         echo x > '{}/.git/objects/leak'",
        world.repo.display()
    );
    let terminal = Terminal::start(
        &line,
        &world.worktree,
        &policy,
        &fixtures::git_env(),
        4096,
        Duration::from_secs(30),
    )
    .unwrap();
    let exit = terminal.wait(Duration::from_secs(30)).expect("ended");
    let output = terminal.output().output;

    // Refused by the sandbox, not by a missing identity or a git setting. Landlock denies the read as well ("Permission
    // denied", or git finds no repository); Seatbelt lets the repository be read and denies the write with EPERM
    // ("Operation not permitted"). What is checked below is the same on both: nothing was written.
    assert_ne!(exit.exit_code, Some(0), "{output}");
    assert!(
        [
            "Permission denied",
            "Operation not permitted",
            "not a git repository"
        ]
        .iter()
        .any(|denial| output.contains(denial)),
        "{output}"
    );
    assert!(!world.repo.join(".git/objects/leak").exists());
    assert_eq!(
        std::process::Command::new("git")
            .args([
                "-C",
                world.repo.to_str().unwrap(),
                "rev-list",
                "--count",
                fixtures::BRANCH
            ])
            .output()
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
            .unwrap(),
        "1"
    );
}

#[test]
fn a_terminal_refuses_a_worktree_whose_git_file_was_rewritten_to_name_another_worktrees_folder() {
    let Some(world) = worktree_world("terminal-gitfile") else {
        return;
    };
    let other =
        crate::acp_worktree::worktree_path(world.repo.to_str().unwrap(), "00000001").unwrap();

    fixtures::git(
        &world.repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "other",
            other.to_str().unwrap(),
        ],
    );
    std::fs::copy(other.join(".git"), world.worktree.join(".git")).unwrap();

    assert!(refusal(&world.state, &request(&world.worktree, "true")).contains("git directory"));
}
