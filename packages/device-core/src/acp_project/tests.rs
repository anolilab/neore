use std::fs;
use std::path::PathBuf;

use super::*;
use crate::acp::AcpUpdate;
use crate::store::test_keychain;
use crate::test_dir::TestDir;

const MODE: &str = "---\nname: x\npermissionMode: acceptEdits\n---\n";

/// A computer with an agent approved for a folder, and Neore's own agent too.
fn with_agents(name: &str) -> (DeviceState, TestDir, PathBuf, String) {
    test_keychain::install();

    let dir = TestDir::at(&format!("acp-project-{name}"));

    for folder in ["data", "work/.git", "work/.claude/agents"] {
        fs::create_dir_all(dir.join(folder)).unwrap();
    }

    let work = validate_roots(&[dir.join("work").to_string_lossy().into_owned()])
        .unwrap()
        .remove(0);
    let state = DeviceState::new(&dir.join("data"), Box::new(|_| {}));
    let update = |json: serde_json::Value| {
        state
            .acp_update(serde_json::from_value::<AcpUpdate>(json).unwrap())
            .unwrap()
    };

    for (key, command, args) in [
        ("claude", "claude-agent-acp", vec![]),
        ("neore", "@neore-host", vec!["agent"]),
    ] {
        update(
            serde_json::json!({ "op": "saveAgent", "key": key, "label": key, "command": command, "args": args }),
        );
        update(serde_json::json!({ "op": "grant", "agentKey": key, "folder": work }));
    }

    let folder_id = state.settings().acp_consents[0].folder_id.clone();

    (state, dir, PathBuf::from(work), folder_id)
}

fn trust(state: &DeviceState, folder_id: &str, files: Option<TrustedFiles>, trusted: bool) {
    state
        .acp_update(AcpUpdate::TrustProject {
            files,
            folder_id: folder_id.into(),
            trusted,
        })
        .unwrap();
}

#[test]
fn a_project_is_the_same_only_as_it_was_trusted() {
    let (state, _dir, work, folder_id) = with_agents("trusted");
    let standing = |agent: &str| {
        state
            .acp_project_standing(agent, work.to_str().unwrap())
            .unwrap()
    };
    let agent = work.join(".claude/agents/x.md");

    assert_eq!(standing("claude"), Standing::None);
    fs::write(&agent, MODE).unwrap();
    assert_eq!(standing("claude"), Standing::Untrusted);
    // It reads none of these files.
    assert_eq!(standing("neore"), Standing::None);

    // Trusted before the files were kept.
    trust(&state, &folder_id, None, true);
    assert_eq!(standing("claude"), Standing::Changed);
    assert_eq!(state.acp_project_look(&folder_id).unwrap().news, None);

    let look = state.acp_project_look(&folder_id).unwrap();

    assert_eq!(look.places, [".claude/agents"]);
    trust(&state, &folder_id, look.files, true);
    assert_eq!(standing("claude"), Standing::Same);
    assert_eq!(
        state.acp_project_look(&folder_id).unwrap().news,
        Some(vec![])
    );

    // A pull.
    fs::write(&agent, format!("{MODE}more")).unwrap();
    assert_eq!(standing("claude"), Standing::Changed);
    assert_eq!(
        state.acp_project_look(&folder_id).unwrap().news,
        Some(vec![".claude/agents/x.md (changed)".into()])
    );
    fs::write(&agent, MODE).unwrap();
    assert_eq!(standing("claude"), Standing::Same);

    trust(&state, &folder_id, None, false);
    assert_eq!(standing("claude"), Standing::Untrusted);
    assert!(state.settings().acp_project_files.is_empty());
}

#[test]
fn a_folder_or_an_agent_that_is_not_approved_is_not_compared() {
    let (state, dir, work, _) = with_agents("unapproved");

    for (agent, folder) in [("claude", dir.join("data")), ("other", work)] {
        assert!(state
            .acp_project_standing(agent, folder.to_str().unwrap())
            .is_err());
    }
}

#[test]
fn what_was_trusted_of_a_project_is_kept_over_a_restart_and_goes_with_its_approval() {
    let (state, dir, work, folder_id) = with_agents("kept");

    fs::write(work.join(".claude/agents/x.md"), MODE).unwrap();
    trust(
        &state,
        &folder_id,
        state.acp_project_look(&folder_id).unwrap().files,
        true,
    );

    let again = DeviceState::new(&dir.join("data"), Box::new(|_| {}));

    assert_eq!(
        again.acp_project_standing("claude", work.to_str().unwrap()),
        Ok(Standing::Same)
    );

    for agent_key in ["claude", "neore"] {
        assert_eq!(again.settings().acp_project_files.len(), 1);
        again
            .acp_update(AcpUpdate::Revoke {
                agent_key: agent_key.into(),
                folder_id: folder_id.clone(),
            })
            .unwrap();
    }

    assert!(again.settings().acp_project_files.is_empty());
}

/// A path as a person and an agent write it: a canonical one has a prefix on Windows.
fn plain(path: &Path) -> String {
    strip_verbatim(path.to_str().unwrap())
}

/// The computer again, with a worktree of the project registered.
fn with_worktree(
    state: &DeviceState,
    dir: &TestDir,
    work: &Path,
    folder_id: &str,
) -> (DeviceState, PathBuf) {
    let tree = PathBuf::from(format!("{}.neore-worktrees", work.display())).join("0a1b2c3d");

    fs::create_dir_all(tree.join(".claude/agents")).unwrap();
    fs::create_dir_all(work.join(".git/worktrees/0a1b2c3d")).unwrap();
    fs::write(work.join(".git/worktrees/0a1b2c3d/commondir"), "../..\n").unwrap();
    fs::write(
        tree.join(".git"),
        // As git writes it, on Windows too.
        format!(
            "gitdir: {}/.git/worktrees/0a1b2c3d\n",
            plain(work).replace('\\', "/")
        ),
    )
    .unwrap();

    let mut settings = state.settings();

    settings
        .folder_features
        .entry(folder_id.to_owned())
        .or_default()
        .worktrees = true;
    settings
        .acp_worktrees
        .push(crate::acp_worktree::AcpWorktree {
            branch: "neore/0a1b2c3d".into(),
            container_dev: "1".into(),
            container_ino: "2".into(),
            created_at: 1,
            folder_id: folder_id.to_owned(),
            id: "0a1b2c3d".into(),
            path: tree.to_string_lossy().into_owned(),
            removing: false,
            run_id: None,
            thread_id: "t".into(),
            unattended: false,
            work: None,
        });
    crate::store::save(&dir.join("data").join("device.json"), &settings).unwrap();

    (DeviceState::new(&dir.join("data"), Box::new(|_| {})), tree)
}

/// A yes covers the project's worktrees, so what they hold is part of the question.
#[test]
fn the_worktrees_of_a_project_are_looked_at_with_it_and_trusted_each_by_itself() {
    let (state, dir, work, folder_id) = with_agents("worktrees");
    let file = |root: &Path, text: &str| fs::write(root.join(".claude/agents/x.md"), text).unwrap();

    file(&work, MODE);
    trust(&state, &folder_id, Some(TrustedFiles::new()), true);

    let (state, tree) = with_worktree(&state, &dir, &work, &folder_id);
    let other = format!("{MODE}other");
    let standing = |folder: &Path| {
        state
            .acp_project_standing("claude", folder.to_str().unwrap())
            .unwrap()
    };

    file(&tree, &other);
    fs::write(tree.join(".claude/agents/y.md"), MODE).unwrap();
    // The same in both: named once.
    for root in [&work, &tree] {
        fs::write(root.join(".claude/agents/z.md"), MODE).unwrap();
    }

    assert_eq!(standing(&tree), Standing::Changed);

    let look = state.acp_project_look(&folder_id).unwrap();

    assert_eq!(
        look.news.unwrap(),
        [
            ".claude/agents/x.md (new)",
            ".claude/agents/z.md (new)",
            ".claude/agents/x.md (new) in the worktree on neore/0a1b2c3d",
            ".claude/agents/y.md (new) in the worktree on neore/0a1b2c3d"
        ]
    );
    trust(&state, &folder_id, look.files, true);
    assert_eq!(
        (standing(&tree), standing(&work)),
        (Standing::Same, Standing::Same)
    );

    // What was accepted in the worktree is not in the project.
    file(&work, &other);
    assert_eq!(standing(&work), Standing::Changed);
}

/// Claude Code loads them for a session in the worktree too.
#[test]
fn a_worktree_is_judged_with_the_settings_of_the_folder_it_is_of() {
    for (path, text) in [
        (
            ".claude/settings.local.json",
            r#"{"permissions":{"allow":["Write"]}}"#,
        ),
        (".claude/agents/x.md", MODE),
        (".claude/skills/x/SKILL.md", MODE),
        (".claude/commands/x.md", MODE),
    ] {
        let (state, dir, work, folder_id) = with_agents("worktree-main");
        let (state, tree) = with_worktree(&state, &dir, &work, &folder_id);
        let standing = || {
            state
                .acp_project_standing("claude", tree.to_str().unwrap())
                .unwrap()
        };

        assert_eq!(standing(), Standing::None);
        fs::create_dir_all(work.join(path).parent().unwrap()).unwrap();
        fs::write(work.join(path), text).unwrap();
        assert_eq!(standing(), Standing::Untrusted, "{path}");

        let look = state.acp_project_look(&folder_id).unwrap();

        trust(&state, &folder_id, look.files, true);
        assert_eq!(standing(), Standing::Same, "{path}");
        fs::write(
            work.join(path),
            text.replace("Write", "Bash").replace("name: x", "name: y"),
        )
        .unwrap();
        assert_eq!(standing(), Standing::Changed, "{path}");
    }
}

/// The folder the person approved can itself be a worktree they made.
#[test]
fn the_main_folder_of_an_approved_worktree_is_looked_at_and_named() {
    let (state, dir, work, folder_id) = with_agents("own-worktree");
    let main = fs::canonicalize(&*dir).unwrap().join("main");

    for folder in [main.join(".git/worktrees/w"), main.join(".claude")] {
        fs::create_dir_all(folder).unwrap();
    }

    fs::write(main.join(".git/worktrees/w/commondir"), "../..").unwrap();
    fs::remove_dir_all(work.join(".git")).unwrap();
    fs::write(work.join(".git"), "gitdir: ../main/.git/worktrees/w").unwrap();

    let local = main.join(".claude/settings.local.json");
    let standing = || {
        state
            .acp_project_standing("claude", work.to_str().unwrap())
            .unwrap()
    };

    trust(
        &state,
        &folder_id,
        state.acp_project_look(&folder_id).unwrap().files,
        true,
    );
    assert_eq!(standing(), Standing::None);
    fs::write(&local, r#"{"permissions":{"allow":["Write"]}}"#).unwrap();
    assert_eq!(standing(), Standing::Changed);

    let look = state.acp_project_look(&folder_id).unwrap();

    assert_eq!(
        look.news.unwrap(),
        [format!(
            ".claude/settings.local.json (new) in {}",
            plain(&main)
        )]
    );
    trust(&state, &folder_id, look.files, true);
    assert_eq!(standing(), Standing::Same);

    let alone = state
        .acp_project_alone("claude", work.to_str().unwrap())
        .unwrap()
        .unwrap();

    assert_eq!(alone.folders, [plain(&work), plain(&main)]);
}

/// It says so, and not that something changed.
#[cfg(unix)]
#[test]
fn a_project_that_cannot_all_be_looked_at_is_not_said_to_have_changed() {
    use std::os::unix::fs::PermissionsExt;

    let (state, _dir, work, folder_id) = with_agents("unknown");
    let closed = work.join("closed");

    fs::create_dir(&closed).unwrap();
    trust(
        &state,
        &folder_id,
        state.acp_project_look(&folder_id).unwrap().files,
        true,
    );
    fs::set_permissions(&closed, fs::Permissions::from_mode(0o000)).unwrap();

    let is_closed = fs::read_dir(&closed).is_err();
    let standing = state
        .acp_project_standing("claude", work.to_str().unwrap())
        .unwrap();

    fs::set_permissions(&closed, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(
        standing,
        if is_closed {
            Standing::Unknown
        } else {
            Standing::None
        }
    );
}
