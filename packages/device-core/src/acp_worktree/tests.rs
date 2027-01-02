use serde_json::{json, Value};

use super::fixtures::*;
use super::*;

fn refusal(world: &World, request: &str) -> String {
    world
        .state
        .acp_worktree_register(request)
        .expect_err("registered")
}

#[test]
fn the_path_is_the_one_the_desktop_makes() {
    // `apps/desktop/src/acp/worktree-paths.test.ts` reads the same file.
    let vectors: Vec<Value> =
        serde_json::from_str(include_str!("../../tests/common/worktree_paths.json")).unwrap();

    assert!(!vectors.is_empty());

    for vector in vectors {
        let path = worktree_path(
            vector["folder"].as_str().unwrap(),
            vector["id"].as_str().unwrap(),
        );

        match vector["path"].as_str() {
            Some(expected) => assert_eq!(path.unwrap().to_str().unwrap(), expected),
            None => assert!(path.is_err(), "{vector}"),
        }
    }
}

#[test]
fn a_folder_with_no_name_has_no_container() {
    for folder in ["/", ""] {
        assert!(worktree_path(folder, "0a1b2c3d").is_err(), "{folder:?}");
    }
}

#[test]
fn an_id_is_eight_lower_case_hex_digits() {
    assert!(valid_id("0a1b2c3d"));

    for id in [
        "",
        "0A1B2C3D",
        "0a1b2c3",
        "0a1b2c3de",
        "0a1b2c3g",
        "../../ab",
        "0a1b2c3/",
    ] {
        assert!(!valid_id(id), "{id:?}");
    }
}

#[test]
fn a_branch_name_is_one_git_takes() {
    for good in ["neore/0a1b2c3d", "neore/0a1b2c3d-2", "feature/x"] {
        assert!(valid_branch(good), "{good}");
    }

    for bad in [
        "",
        "-x",
        "/x",
        ".x",
        "x/",
        "x.",
        "x.lock",
        "a..b",
        "a//b",
        "a b",
        "a~b",
        "a^b",
        "a:b",
        "a?b",
        "a*b",
        "a[b",
        "a\\b",
        "a@{b",
        "@",
        "a/.b",
        "a\nb",
        &"x".repeat(101),
    ] {
        assert!(!valid_branch(bad), "{bad:?}");
    }
}

#[test]
fn a_worktree_registers_and_is_covered_only_through_its_folder() {
    let world = registered("covers");
    let settings = world.state.settings();
    let path = world.worktree.to_str().unwrap();

    let root = consent_for(&settings, "agent", path).expect("covered");

    assert_eq!(root.path(), path);
    assert_eq!(root.worktree.as_ref().map(|w| w.id.as_str()), Some(ID));
    assert_eq!(root.consent.folder_id, world.folder_id);
    assert_eq!(
        consent_for(&settings, "agent", world.repo.to_str().unwrap())
            .unwrap()
            .path(),
        world.repo.to_str().unwrap()
    );
    assert_eq!(
        world
            .state
            .acp_session_root("agent", &world.folder_id, Some(ID))
            .unwrap(),
        path
    );
    assert_eq!(
        world
            .state
            .acp_session_root("agent", &world.folder_id, None)
            .unwrap(),
        world.repo.to_str().unwrap()
    );
}

#[test]
fn the_rule_gives_the_answers_the_desktop_reads_it_to_give() {
    // `apps/desktop/src/acp/session-root.test.ts` reads the same file and asks `coveringFor`.
    let rows: Vec<Value> =
        serde_json::from_str(include_str!("../../tests/common/worktree_cover.json")).unwrap();

    for row in rows {
        let mut settings = Settings::default();

        if row["approved"] == true {
            settings.acp_consents.push(AcpConsent {
                agent_key: "claude".into(),
                folder_id: "f1".into(),
                folder_label: "repo".into(),
                folder_path: "/code/repo".into(),
                starts_from_others: None,
                starts_unattended: None,
                unattended_rules: crate::request_rules::Rules::default(),
            });
        }

        if row["switch"] == true {
            settings.folder_features.insert(
                "f1".into(),
                FolderFeatures {
                    worktrees: true,
                    ..Default::default()
                },
            );
        }

        if row["registered"] == true {
            settings.acp_worktrees.push(AcpWorktree {
                branch: "neore/0a1b2c3d".into(),
                container_dev: "1".into(),
                container_ino: "2".into(),
                created_at: 1,
                folder_id: "f1".into(),
                id: "0a1b2c3d".into(),
                path: "/code/repo.neore-worktrees/0a1b2c3d".into(),
                removing: row["removing"] == true,
                run_id: None,
                thread_id: "t".into(),
                unattended: None,
                work: None,
            });
        }

        let root = consent_for(
            &settings,
            row["agent"].as_str().unwrap(),
            row["path"].as_str().unwrap(),
        );
        let got = root.as_ref().map(|root| {
            if root.worktree.is_some() {
                "worktree"
            } else {
                "folder"
            }
        });

        assert_eq!(got, row["expect"].as_str(), "{}", row["name"]);
    }
}

#[test]
fn a_path_that_is_neither_a_consent_nor_a_registered_worktree_is_refused() {
    let world = registered("refuses");
    let settings = world.state.settings();
    let inside = world.worktree.join("sub");
    let sibling = world.container.join("ffffffff");

    for path in [
        inside.to_str().unwrap(),
        sibling.to_str().unwrap(),
        world.container.to_str().unwrap(),
        world.repo.parent().unwrap().to_str().unwrap(),
        "",
    ] {
        assert!(consent_for(&settings, "agent", path).is_none(), "{path}");
    }

    // Another agent has no approval for the folder, so the worktree is not its either.
    assert!(consent_for(&settings, "someone-else", world.worktree.to_str().unwrap()).is_none());
    assert!(world
        .state
        .acp_session_root("agent", &world.folder_id, Some("ffffffff"))
        .is_err());
    assert!(world
        .state
        .acp_session_root("agent", "nope", Some(ID))
        .is_err());
}

#[test]
fn a_registered_worktree_is_not_covered_while_its_switch_is_off() {
    let world = registered("off");

    switch(&world.state, &world.folder_id, false);

    let settings = world.state.settings();

    assert!(consent_for(&settings, "agent", world.worktree.to_str().unwrap()).is_none());
    assert!(world
        .state
        .acp_session_root("agent", &world.folder_id, Some(ID))
        .is_err());
    // Still listed, so the person can remove it from the window.
    assert_eq!(settings.acp_worktrees.len(), 1);
    // The folder itself is unaffected.
    assert!(consent_for(&settings, "agent", world.repo.to_str().unwrap()).is_some());
}

#[test]
fn nothing_registers_while_the_switch_is_off() {
    let world = world("register-off", false);

    assert!(refusal(&world, &registration(&world)).contains("off"));
}

#[test]
fn a_registration_names_no_path_and_is_checked_against_the_disk() {
    let world = world("register-checks", true);
    let good = registration(&world);
    let mut value: Value = serde_json::from_str(&good).unwrap();

    // A path in the request is not a field.
    value["path"] = json!("/tmp/elsewhere");
    assert!(refusal(&world, &value.to_string()).contains("not a worktree registration"));

    for (field, bad) in [
        ("id", json!("../../x")),
        ("id", json!("0A1B2C3D")),
        ("branch", json!("-x")),
        ("threadId", json!("")),
        ("containerIno", json!("12 ")),
    ] {
        let mut value: Value = serde_json::from_str(&good).unwrap();

        value[field] = bad;
        assert_eq!(refusal(&world, &value.to_string()), REFUSED, "{field}");
    }

    // A container that is not the one this app made.
    let mut value: Value = serde_json::from_str(&good).unwrap();

    value["containerIno"] = json!("1");
    assert_eq!(refusal(&world, &value.to_string()), "container_foreign");

    // A folder that is no registered folder.
    let mut value: Value = serde_json::from_str(&good).unwrap();

    value["folderId"] = json!("0000000000000000");
    assert!(refusal(&world, &value.to_string()).contains("not approved"));

    assert!(world.state.settings().acp_worktrees.is_empty());
    assert!(world.state.acp_worktree_register(&good).is_ok());
}

#[test]
fn a_folder_that_git_did_not_make_as_a_worktree_is_refused() {
    let world = world("not-linked", true);

    // The folder is there, but its `.git` points nowhere.
    std::fs::write(world.worktree.join(".git"), "gitdir: /nonexistent/place\n").unwrap();
    assert!(refusal(&world, &registration(&world)).contains("not one this computer can register"));

    // A worktree of ANOTHER repository.
    let other = world.dir.join("shared").join("other");

    std::fs::create_dir_all(&other).unwrap();
    git(&other, &["init", "-q", "-b", "main"]);
    std::fs::write(other.join("b"), "b").unwrap();
    git(&other, &["add", "b"]);
    git(&other, &["commit", "-q", "-m", "x"]);
    git(
        &other,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "x",
            world.dir.join("elsewhere").to_str().unwrap(),
        ],
    );
    std::fs::copy(
        world.dir.join("elsewhere").join(".git"),
        world.worktree.join(".git"),
    )
    .unwrap();
    assert!(refusal(&world, &registration(&world)).contains("not one this computer can register"));
}

#[test]
fn a_git_file_rewritten_to_name_another_worktrees_folder_is_refused() {
    let world = registered("other-admin");
    let other = worktree_path(world.repo.to_str().unwrap(), "00000001").unwrap();

    git(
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
    world
        .state
        .acp_worktree_register(
            &registration(&world)
                .replace(ID, "00000001")
                .replace("thread-1", "thread-2"),
        )
        .unwrap();

    // The agent owns this file. The folder it names is the other worktree's, whose own `gitdir` does not point back here.
    std::fs::copy(other.join(".git"), world.worktree.join(".git")).unwrap();

    let consent = world.repo.to_str().unwrap();

    assert!(git_dirs(consent, &world.worktree).is_err());
    assert!(git_dirs(consent, &other).is_ok());
}

#[test]
fn a_relative_git_file_is_read_from_the_worktrees_own_folder() {
    let world = registered("relative");
    let path = worktree_path(world.repo.to_str().unwrap(), "00000002").unwrap();

    git(
        &world.repo,
        &[
            "-c",
            "worktree.useRelativePaths=true",
            "worktree",
            "add",
            "-q",
            "-b",
            "relative",
            path.to_str().unwrap(),
        ],
    );

    let text = std::fs::read_to_string(path.join(".git")).unwrap();

    // Git of this version writes relative paths with the setting; an older one writes absolute ones, which the test then
    // does not exercise, and says so.
    if !text.trim().starts_with("gitdir: ..") {
        eprintln!("skipping: this git writes no relative paths");
    }

    world
        .state
        .acp_worktree_register(
            &registration(&world)
                .replace(ID, "00000002")
                .replace("thread-1", "thread-3"),
        )
        .unwrap();
}

#[test]
fn a_worktree_that_is_a_link_is_refused() {
    let world = world("link", true);
    let moved = world.container.join("moved");

    std::fs::rename(&world.worktree, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &world.worktree).unwrap();

    assert!(refusal(&world, &registration(&world)).contains("not one this computer can register"));
}

#[test]
fn another_thread_cannot_take_a_registered_worktree_and_the_same_one_can_register_again() {
    let world = registered("again");
    let mut value: Value = serde_json::from_str(&registration(&world)).unwrap();

    assert!(world
        .state
        .acp_worktree_register(&value.to_string())
        .is_ok());
    assert_eq!(world.state.settings().acp_worktrees.len(), 1);

    value["threadId"] = json!("thread-2");
    assert!(refusal(&world, &value.to_string()).contains("another thread"));
}

#[test]
fn the_run_a_worktree_was_made_for_is_kept_and_never_changed() {
    const RUN: &str = "11111111-2222-4333-8444-555555555555";
    let world = registered("run");
    let state = &world.state;
    let with = |run: Option<&str>| {
        let mut request: Value = serde_json::from_str(&registration(&world)).unwrap();

        if let Some(run) = run {
            request["runId"] = json!(run);
        }

        request.to_string()
    };

    assert_eq!(
        state.acp_worktree_register(&with(None)).unwrap().run_id,
        None
    );
    assert!(state
        .acp_worktree_register(&with(Some("not a run")))
        .is_err());
    // The chat started again on an app that keeps it: from now on it is known.
    state.acp_worktree_register(&with(Some(RUN))).unwrap();
    assert_eq!(
        state.settings().acp_worktrees[0].run_id.as_deref(),
        Some(RUN)
    );

    for later in [None, Some("99999999-2222-4333-8444-555555555555")] {
        state.acp_worktree_register(&with(later)).unwrap();
        assert_eq!(
            state.settings().acp_worktrees[0].run_id.as_deref(),
            Some(RUN)
        );
    }
}

#[test]
fn a_worktree_of_a_run_knows_its_last_sign_of_life_until_somebody_writes_in_its_chat() {
    let world = registered("unattended");
    let state = &world.state;
    let run = || state.settings().acp_worktrees[0].unattended;
    let mut request: Value = serde_json::from_str(&registration(&world)).unwrap();

    // One of the person's own chats stays that.
    assert_eq!(
        state.acp_worktree_run("thread-1", RunEvent::Begins),
        Ok(false)
    );
    assert_eq!(run(), None);

    request["unattended"] = json!(true);
    state.acp_worktree_register(&request.to_string()).unwrap();

    // An app that stops before it says more leaves a time that is late enough.
    let made = run().unwrap();

    assert!(made.alive_at >= now_ms() + RUN_MAX_MS - 60_000);
    assert_eq!(made.began_at, None);
    assert_eq!(
        state.acp_worktree_run("thread-1", RunEvent::Begins),
        Ok(true)
    );
    assert!(run().unwrap().began_at.is_some());
    assert!(run().unwrap().alive_at > now_ms() + RUN_MAX_MS - 60_000);
    assert_eq!(
        state.acp_worktree_run("thread-1", RunEvent::Rests),
        Ok(true)
    );
    assert!(run().unwrap().alive_at <= now_ms());
    assert!(run().unwrap().began_at.is_some());
    // A later start of the chat comes without it, and another chat has no say.
    state.acp_worktree_register(&registration(&world)).unwrap();
    assert_eq!(
        state.acp_worktree_run("thread-2", RunEvent::Taken),
        Ok(false)
    );
    assert!(run().is_some());

    assert_eq!(
        state.acp_worktree_run("thread-1", RunEvent::Taken),
        Ok(true)
    );
    assert_eq!(run(), None);
    assert_eq!(
        state.acp_worktree_run("thread-1", RunEvent::Rests),
        Ok(false)
    );
}

#[test]
fn where_the_work_is_comes_and_goes_with_the_mark_of_a_removal() {
    let world = registered("work");
    let work = WorktreeWork {
        branch: "feature/mine".into(),
        commit: "0123456789abcdef0123456789abcdef01234567".into(),
    };
    let mark = |removing: bool, work: Option<WorktreeWork>| {
        world
            .state
            .acp_worktree_removing(&world.folder_id, ID, removing, work)
    };
    let kept = || world.state.settings().acp_worktrees[0].work.clone();

    assert_eq!(mark(true, Some(work.clone())), Ok(true));
    assert_eq!(kept(), Some(work.clone()));
    // Whole again, the worktree is the person's, and what was on its branch then says nothing any more.
    assert_eq!(mark(false, Some(work.clone())), Ok(true));
    assert_eq!(kept(), None);

    for bad in [("", work.commit.as_str()), ("feature/mine", "HEAD")] {
        assert!(mark(
            true,
            Some(WorktreeWork {
                branch: bad.0.into(),
                commit: bad.1.into(),
            })
        )
        .is_err());
        assert!(!world.state.settings().acp_worktrees[0].removing);
    }
}

#[test]
fn unregistering_forgets_the_entry_and_nothing_else() {
    let world = registered("unregister");

    assert!(!world
        .state
        .acp_worktree_unregister(&world.folder_id, "ffffffff")
        .unwrap());
    assert_eq!(world.state.settings().acp_worktrees.len(), 1);
    assert!(world
        .state
        .acp_worktree_unregister(&world.folder_id, ID)
        .unwrap());
    assert!(world.state.settings().acp_worktrees.is_empty());
    assert!(world.worktree.exists());
}

#[test]
fn a_worktree_that_is_being_removed_covers_no_session_until_the_mark_is_taken_back() {
    let world = registered("removing");
    let root = |state: &DeviceState| state.acp_session_root("agent", &world.folder_id, Some(ID));

    assert!(root(&world.state).is_ok());
    assert!(!world
        .state
        .acp_worktree_removing(&world.folder_id, "ffffffff", true, None)
        .unwrap());
    assert!(world
        .state
        .acp_worktree_removing(&world.folder_id, ID, true, None)
        .unwrap());
    assert!(root(&world.state).is_err());
    assert!(root(&DeviceState::new(&world.dir.join("data"), Box::new(|_| {}))).is_err());
    assert!(world
        .state
        .acp_worktree_removing(&world.folder_id, ID, false, None)
        .unwrap());
    assert!(root(&world.state).is_ok());
}

#[test]
fn a_folder_holds_at_most_ten_worktrees() {
    let world = registered("cap");

    // The first is registered; nine more fill the folder.
    for n in 1..MAX_PER_FOLDER {
        let id = format!("{n:08x}");
        let path = worktree_path(world.repo.to_str().unwrap(), &id).unwrap();

        git(
            &world.repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                &format!("b{n}"),
                path.to_str().unwrap(),
            ],
        );
        world
            .state
            .acp_worktree_register(&registration(&world).replace(ID, &id))
            .unwrap_or_else(|error| panic!("{id}: {error}"));
    }

    assert_eq!(world.state.settings().acp_worktrees.len(), MAX_PER_FOLDER);

    let id = "ffffffff";
    let path = worktree_path(world.repo.to_str().unwrap(), id).unwrap();

    git(
        &world.repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "extra",
            path.to_str().unwrap(),
        ],
    );
    assert!(refusal(&world, &registration(&world).replace(ID, id)).contains("too many"));
    assert_eq!(world.state.settings().acp_worktrees.len(), MAX_PER_FOLDER);

    // One whose removal stopped halfway takes no place.
    assert!(world
        .state
        .acp_worktree_removing(&world.folder_id, ID, true, None)
        .unwrap());

    // That place is one of the last, which a start that brings text others wrote does not get: the folder can have filled while git made its worktree.
    let mut others: Value = serde_json::from_str(&registration(&world).replace(ID, id)).unwrap();

    others["bringsOthersText"] = json!(true);
    assert_eq!(refusal(&world, &others.to_string()), START_TOO_MANY);
    assert!(world
        .state
        .acp_worktree_register(&registration(&world).replace(ID, id))
        .is_ok());
}

#[test]
fn a_spawn_plan_and_a_media_read_work_in_the_worktree_and_only_while_it_is_covered() {
    let world = registered("spawn-media");
    let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0];
    let tree = world.worktree.to_str().unwrap();

    std::fs::write(world.worktree.join("chart.png"), png).unwrap();

    assert_eq!(
        world.state.acp_spawn_plan("agent", Some(tree)).unwrap().cwd,
        tree
    );
    assert!(matches!(
        world.state.acp_read_media("agent", tree, "chart.png"),
        crate::fs::MediaRead::Read(_)
    ));
    // Another agent is not approved for the folder, so neither is its worktree.
    assert!(world.state.acp_spawn_plan("other", Some(tree)).is_err());
    assert!(matches!(
        world.state.acp_read_media("other", tree, "chart.png"),
        crate::fs::MediaRead::Refused
    ));
    // A path inside the worktree, or beside it, is neither an approval nor a worktree.
    let inside = world.worktree.join("sub");

    std::fs::create_dir(&inside).unwrap();
    assert!(world
        .state
        .acp_spawn_plan("agent", Some(inside.to_str().unwrap()))
        .is_err());

    switch(&world.state, &world.folder_id, false);
    assert!(world
        .state
        .acp_spawn_plan("agent", Some(tree))
        .unwrap_err()
        .contains("not approved"));
    assert!(matches!(
        world.state.acp_read_media("agent", tree, "chart.png"),
        crate::fs::MediaRead::Refused
    ));
    // The folder itself still starts.
    assert_eq!(
        world
            .state
            .acp_spawn_plan("agent", Some(world.repo.to_str().unwrap()))
            .unwrap()
            .cwd,
        world.repo.to_str().unwrap()
    );
}

#[test]
fn an_id_with_no_worktree_names_the_approved_folder_whatever_worktrees_exist() {
    let world = registered("id-sites");
    let repo = world.repo.to_str().unwrap();

    // What a start, a commit and a clone resolve to.
    let root = consent_for_id(&world.state.settings(), None, &world.folder_id, None).unwrap();

    assert!(root.worktree.is_none());
    assert_eq!(root.path(), repo);
}

fn commit_command(world: &World, extra: Value) -> Result<crate::acp_call::AcpCommand, String> {
    let mut input = json!({ "folderId": world.folder_id, "message": "fix: x", "paths": ["a.txt"] });

    if let (Some(into), Some(from)) = (input.as_object_mut(), extra.as_object()) {
        into.extend(from.clone());
    }

    world.state.acp_commit_command(&input, None)
}

#[test]
fn a_commit_names_the_registered_worktree_and_the_repository_it_belongs_to() {
    let world = registered("commit-worktree");

    match commit_command(&world, json!({ "worktreeId": ID })).unwrap() {
        crate::acp_call::AcpCommand::Commit {
            folder_path,
            worktree,
            ..
        } => {
            assert_eq!(folder_path, world.repo.to_str().unwrap());
            assert_eq!(
                worktree,
                Some(crate::acp_call::CommitWorktree {
                    id: ID.into(),
                    path: world.worktree.to_str().unwrap().into(),
                })
            );
        }
        other => panic!("not a commit: {other:?}"),
    }

    // What the desktop reads, by name: a renamed key would leave it reading no worktree and committing in the repository.
    let wire =
        serde_json::to_value(commit_command(&world, json!({ "worktreeId": ID })).unwrap()).unwrap();

    assert_eq!(wire["kind"], "commit");
    assert_eq!(wire["folderPath"], world.repo.to_str().unwrap());
    assert_eq!(wire["worktree"]["id"], ID);
    assert_eq!(wire["worktree"]["path"], world.worktree.to_str().unwrap());

    // No id: the approved folder, as before, with no worktree.
    match commit_command(&world, json!({})).unwrap() {
        crate::acp_call::AcpCommand::Commit { worktree, .. } => assert!(worktree.is_none()),
        other => panic!("not a commit: {other:?}"),
    }
}

#[test]
fn a_commit_that_names_a_worktree_never_runs_in_the_approved_folder_instead() {
    let world = registered("commit-never-parent");
    let refused = "not approved on this computer";

    // Not registered, another folder's, malformed, the wrong type, null: each is a refusal, never the parent's path.
    for id in [
        json!("ffffffff"),
        json!("0A1B2C3D"),
        json!("../etc"),
        json!(""),
        json!(7),
        json!(null),
        json!(["0a1b2c3d"]),
    ] {
        assert_eq!(
            commit_command(&world, json!({ "worktreeId": id.clone() })).unwrap_err(),
            refused,
            "{id}"
        );
    }

    // The folder's switch is off: the registry entry stays, and a commit there is refused.
    switch(&world.state, &world.folder_id, false);
    assert_eq!(
        commit_command(&world, json!({ "worktreeId": ID })).unwrap_err(),
        refused
    );
    // The folder itself is still committed in, by a call that names no worktree.
    assert!(commit_command(&world, json!({})).is_ok());
}

/// Every file of the core with its production text: what comes before its `mod tests`.
fn production_sources() -> Vec<(String, String)> {
    fn walk(dir: &std::path::Path, out: &mut Vec<(String, String)>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();

        entries.sort();

        for path in entries {
            if path.is_dir() {
                walk(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                let text = std::fs::read_to_string(&path).unwrap();
                let production = text.split("\nmod tests").next().unwrap().to_owned();
                let name = path
                    .strip_prefix(concat!(env!("CARGO_MANIFEST_DIR"), "/src"))
                    .unwrap();

                out.push((name.to_string_lossy().into_owned(), production));
            }
        }
    }

    let mut out = Vec::new();

    walk(
        &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut out,
    );
    out
}

fn count(text: &str, needles: &[&str]) -> usize {
    needles
        .iter()
        .map(|needle| text.matches(needle).count())
        .sum()
}

/// The site list. A session's folder becomes an approval in one function (`consent_for`, `consent_for_id`); a new place
/// that compares a folder path or id with an approval itself is a new site that would skip the worktree rules (the
/// switch, the registry, the writable set). This test fails until the new site is routed through the function, or is
/// listed here with the reason it need not be.
#[test]
fn every_place_that_turns_a_folder_into_an_approval_goes_through_one_function() {
    // Comparisons written out by hand, by file: the grant and the revoke of an approval (they manage the list, they
    // do not map a session onto it) and a SERVER's approvals, which are its own list matched by text (a server has no
    // worktrees here, so its sites stay exact).
    let by_hand: &[(&str, usize)] = &[
        // grant, revoke
        ("acp.rs", 2),
        // a server's start
        ("acp_call.rs", 1),
        // a files ticket's folder against its own open session's folder: the session was matched to an approval when it
        // started, and the root is then taken from `consent_for_id`
        ("engine/folder_files.rs", 1),
        // a server's grant, revoke, and its session's approval; the trust in one of its projects, which needs an approval of the folder and goes
        // with the last one; and the path of an approved folder, to look at its project
        ("engine/host_agents.rs", 6),
        // the switch of one approval, which manages the list as a grant does
        ("unattended.rs", 1),
    ];
    let compare = [
        "folder_path ==",
        "folder_path !=",
        "folder_id ==",
        "folder_id !=",
        "== consent.folder_path",
        "== c.folder_path",
        "folder_path.starts_with(",
        "starts_with(&consent.folder_path",
        "starts_with(&c.folder_path",
    ];
    let mut seen_by_hand = Vec::new();

    for (name, text) in production_sources() {
        if name.starts_with("acp_worktree") {
            continue;
        }

        let hand = count(&text, &compare);

        if hand > 0 {
            seen_by_hand.push((name, hand));
        }
    }

    let own = |list: &[(&str, usize)]| -> Vec<(String, usize)> {
        list.iter()
            .map(|(name, n)| ((*name).to_owned(), *n))
            .collect()
    };

    assert_eq!(
        seen_by_hand,
        own(by_hand),
        "a new comparison of a folder with an approval: route it through `consent_for`"
    );
}

#[test]
fn revoking_the_approval_drops_the_switch_and_the_worktrees() {
    let world = registered("revoke");

    world
        .state
        .acp_update(crate::acp::AcpUpdate::Revoke {
            agent_key: "agent".into(),
            folder_id: world.folder_id.clone(),
        })
        .unwrap();

    let settings = world.state.settings();

    assert!(settings.acp_worktrees.is_empty());
    assert!(settings.folder_features.is_empty());
}

#[test]
fn the_checkpoints_switch_is_its_own_and_follows_the_epoch_and_revoke_rules() {
    let world = registered("checkpoints");
    let folder = world.folder_id.clone();
    let update = |epoch: Option<u64>, on: bool| {
        world.state.settings_update(
            serde_json::from_value(json!({
                "expectPairingEpoch": epoch,
                "folderFeatures": { "folderId": folder, "checkpoints": on }
            }))
            .unwrap(),
        )
    };
    let epoch = world.state.settings_view().pairing_epoch;

    // On names the epoch the window read; a stale or missing one is refused and nothing changes.
    assert!(update(None, true).is_err());
    assert!(update(Some(epoch + 1), true).is_err());
    assert!(!crate::acp_worktree::checkpoints_on(
        &world.state.settings(),
        &folder
    ));

    update(Some(epoch), true).unwrap();

    let settings = world.state.settings();

    assert!(crate::acp_worktree::checkpoints_on(&settings, &folder));
    // The other two switches are the folder's own and were not touched.
    assert!(worktrees_on(&settings, &folder));
    assert!(!crate::acp_worktree::files_on(&settings, &folder));
    assert!(world.state.acp_view().folder_features[&folder].checkpoints);

    // Off needs nothing and leaves the others alone.
    update(None, false).unwrap();
    assert!(!crate::acp_worktree::checkpoints_on(
        &world.state.settings(),
        &folder
    ));
    assert!(worktrees_on(&world.state.settings(), &folder));

    // A pairing's end turns it off with the rest.
    update(Some(world.state.settings_view().pairing_epoch), true).unwrap();
    world
        .state
        .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
        .unwrap();
    assert!(!crate::acp_worktree::checkpoints_on(
        &world.state.settings(),
        &folder
    ));
}

#[test]
fn the_fetch_before_a_worktree_is_on_until_it_is_turned_off() {
    let world = registered("start-from-local");
    let folder = world.folder_id.clone();
    let update = |epoch: Option<u64>, local: bool| {
        world.state.settings_update(
            serde_json::from_value(json!({
                "expectPairingEpoch": epoch,
                "folderFeatures": { "folderId": folder, "startFromLocal": local }
            }))
            .unwrap(),
        )
    };
    let is_off = || world.state.acp_view().start_from_local.contains(&folder);

    assert!(!is_off());
    // Turning it off needs nothing; turning it on again lets the computer reach the remote, so it names the epoch the window read.
    update(None, true).unwrap();
    assert!(is_off());
    assert!(worktrees_on(&world.state.settings(), &folder));
    assert!(update(None, false).is_err());
    assert!(is_off());
    update(Some(world.state.settings_view().pairing_epoch), false).unwrap();
    assert!(!is_off());

    // It is no consent: neither the end of the pairing nor of the folder's last approval turns the fetch on again.
    update(None, true).unwrap();
    world
        .state
        .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
        .unwrap();
    assert!(is_off());
    world
        .state
        .acp_update(crate::acp::AcpUpdate::RemoveAgent {
            key: "agent".into(),
        })
        .unwrap();
    assert!(world.state.acp_view().consents.is_empty());
    assert!(is_off());
}

#[test]
fn removing_the_agent_or_changing_its_program_drops_them_too() {
    for change in ["remove", "program"] {
        let world = registered(&format!("agent-{change}"));
        let update = if change == "remove" {
            crate::acp::AcpUpdate::RemoveAgent {
                key: "agent".into(),
            }
        } else {
            crate::acp::AcpUpdate::SaveAgent {
                args: Vec::new(),
                command: "/bin/other".into(),
                key: "agent".into(),
                label: "Agent".into(),
            }
        };

        world.state.acp_update(update).unwrap();

        let settings = world.state.settings();

        assert!(settings.acp_worktrees.is_empty(), "{change}");
        assert!(settings.folder_features.is_empty(), "{change}");
    }
}

#[test]
fn a_second_approval_of_the_folder_keeps_the_worktrees_when_the_first_goes() {
    let world = registered("two-agents");

    world
        .state
        .acp_update(crate::acp::AcpUpdate::SaveAgent {
            args: Vec::new(),
            command: "/bin/second".into(),
            key: "second".into(),
            label: "Second".into(),
        })
        .unwrap();
    world
        .state
        .acp_update(crate::acp::AcpUpdate::Grant {
            agent_key: "second".into(),
            folder: world.repo.to_string_lossy().into_owned(),
        })
        .unwrap();
    world
        .state
        .acp_update(crate::acp::AcpUpdate::Revoke {
            agent_key: "agent".into(),
            folder_id: world.folder_id.clone(),
        })
        .unwrap();

    let settings = world.state.settings();

    // The toggle belongs to the folder, not to the agent that was revoked.
    assert_eq!(settings.acp_worktrees.len(), 1);
    assert!(worktrees_on(&settings, &world.folder_id));
    assert!(consent_for(&settings, "second", world.worktree.to_str().unwrap()).is_some());
    assert!(consent_for(&settings, "agent", world.worktree.to_str().unwrap()).is_none());
}

#[test]
fn the_switch_needs_an_approved_folder_and_the_pairing_epoch_the_window_read() {
    let world = world("epoch", false);
    let epoch = world.state.settings_view().pairing_epoch;
    let on = |folder: &str, epoch: Option<u64>| {
        let mut update = json!({ "folderFeatures": { "folderId": folder, "worktrees": true } });

        if let Some(epoch) = epoch {
            update["expectPairingEpoch"] = json!(epoch);
        }

        world
            .state
            .settings_update(serde_json::from_value(update).unwrap())
    };

    // Turning one on without naming the epoch the window read is refused: it cannot be told from a stale confirmation.
    assert!(on(&world.folder_id, None).is_err());
    assert!(on(&world.folder_id, Some(epoch + 1)).is_err());
    assert!(on("0000000000000000", Some(epoch)).is_err());
    assert!(!worktrees_on(&world.state.settings(), &world.folder_id));
    assert!(on(&world.folder_id, Some(epoch)).is_ok());
    assert!(worktrees_on(&world.state.settings(), &world.folder_id));

    // Turning one off needs nothing.
    world
        .state
        .settings_update(
            serde_json::from_value(
                json!({ "folderFeatures": { "folderId": world.folder_id, "worktrees": false } }),
            )
            .unwrap(),
        )
        .unwrap();
    assert!(!worktrees_on(&world.state.settings(), &world.folder_id));
}

#[test]
fn an_unpair_switches_every_folder_off_and_keeps_the_list() {
    // A pairing does the same (`engine.rs`, the re-pair test).
    let world = registered("unpair");

    world
        .state
        .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
        .unwrap();

    let settings = world.state.settings();

    assert!(!worktrees_on(&settings, &world.folder_id));
    // The folder stays on disk and in the list, for the window to remove.
    assert_eq!(settings.acp_worktrees.len(), 1);
}

#[test]
fn an_old_settings_file_loads_with_everything_off() {
    let dir = crate::test_dir::TestDir::at("acp-wt-old-file");
    let data = dir.join("data");

    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(
        data.join("device.json"),
        r#"{"acpAgents":[],"acpConsents":[{"agentKey":"a","folderId":"0011223344556677","folderLabel":"x","folderPath":"/x"}],"roots":[]}"#,
    )
    .unwrap();

    let state = DeviceState::new(&data, Box::new(|_| {}));
    let settings = state.settings();

    assert!(settings.folder_features.is_empty());
    assert!(settings.acp_worktrees.is_empty());
    assert!(!worktrees_on(&settings, "0011223344556677"));
    assert!(state.acp_view().folder_features.is_empty());
}

#[test]
fn the_view_lists_the_worktrees_and_the_switches() {
    let world = registered("view");
    let view = world.state.acp_view();

    assert_eq!(view.worktrees.len(), 1);
    assert_eq!(view.worktrees[0].path, world.worktree.to_str().unwrap());
    assert!(view.folder_features[&world.folder_id].worktrees);
}

#[test]
fn a_branch_name_is_judged_as_the_backend_judges_it() {
    // `backend/lunora/acp/worktree.test.ts` reads the same file.
    let names: Value =
        serde_json::from_str(include_str!("../../tests/common/worktree_branches.json")).unwrap();

    for name in names["accepted"].as_array().unwrap() {
        assert!(valid_branch(name.as_str().unwrap()), "{name}");
    }

    for name in names["refused"].as_array().unwrap() {
        assert!(!valid_branch(name.as_str().unwrap()), "{name}");
    }

    assert!(valid_branch(&"x".repeat(100)));
    assert!(!valid_branch(&"x".repeat(101)));
}

#[test]
fn a_worktree_git_is_deleting_takes_no_place_of_the_overall_limit_either() {
    let fill = |marked: usize| {
        let mut settings = Settings::default();

        // A hundred, spread over twenty folders, the first `marked` of them being deleted.
        for n in 0..MAX_WORKTREES {
            settings.acp_worktrees.push(AcpWorktree {
                branch: format!("neore/{n:08x}"),
                container_dev: "1".into(),
                container_ino: "2".into(),
                created_at: 1,
                folder_id: format!("f{}", n % 20),
                id: format!("{n:08x}"),
                path: format!("/code/repo{}.neore-worktrees/{n:08x}", n % 20),
                removing: n < marked,
                run_id: None,
                thread_id: "t".into(),
                unattended: None,
                work: None,
            });
        }

        settings
    };

    assert_eq!(
        admission(&fill(0), "fnew", "ffffffff", "t", false),
        Err(START_TOO_MANY)
    );
    assert_eq!(admission(&fill(1), "fnew", "ffffffff", "t", false), Ok(()));
}
