use super::*;
use serde_json::{json, Value};

fn row(path: &str) -> Value {
    json!({ "change": "changed", "fate": "copied", "path": path })
}

fn stay(path: &str, why: &str) -> Value {
    json!({ "change": "new", "fate": "stays", "path": path, "why": why })
}

fn totals() -> Value {
    json!({
        "copied": { "changed": 1, "deleted": 0, "new": 0 },
        "stays": { "changed": 0, "deleted": 0, "new": 1 }
    })
}

fn planned(rows: &[Value]) -> String {
    json!({
        "hooks": false, "more": false, "phrase": "planned", "rows": rows,
        "terminals": 0, "token": "a".repeat(64), "totals": totals(), "unnamed": 0
    })
    .to_string()
}

#[test]
fn a_plan_signs_as_a_closed_document() {
    let signed = output(&planned(&[row("src/a.ts"), stay(".env", "secret")])).unwrap();
    let back: Value = serde_json::from_str(&signed).unwrap();

    assert_eq!(back["phrase"], "planned");
    assert_eq!(back["rows"].as_array().unwrap().len(), 2);
    assert_eq!(back["rows"][0]["fate"], "copied");
    assert_eq!(back["rows"][1]["why"], "secret");
}

#[test]
fn a_ready_answer_carries_totals_and_the_branch_and_nothing_else() {
    let ready = |extra: Value| {
        let mut document =
            json!({ "branch": "neore/0a1b2c3d", "phrase": "ready", "totals": totals() });

        for (key, value) in extra.as_object().unwrap() {
            document[key] = value.clone();
        }

        document.to_string()
    };

    assert!(output(&ready(json!({}))).is_ok());
    assert!(output(&ready(json!({ "token": "a".repeat(64) }))).is_err());
    assert!(output(&ready(json!({ "rows": [] }))).is_err());
    assert!(output(&ready(json!({ "branch": "bad branch" }))).is_err());
    assert!(output(&ready(json!({ "branch": "-x" }))).is_err());
    assert!(output(&ready(json!({ "extra": "a path" }))).is_err());
    assert!(output(&json!({ "phrase": "ready", "totals": totals() }).to_string()).is_err());
}

#[test]
fn anything_that_is_not_the_closed_shape_is_refused() {
    for body in [
        "",
        "[]",
        "not json",
        r#"{"phrase":"made up"}"#,
        r#"{"phrase":"planned","totals":{"copied":{"changed":0,"deleted":0,"new":0},"stays":{"changed":0,"deleted":0,"new":0}}}"#,
        // A refusal is a refusal of the call, never a signed document.
        r#"{"phrase":"changed_since","totals":{"copied":{"changed":0,"deleted":0,"new":0},"stays":{"changed":0,"deleted":0,"new":0}}}"#,
    ] {
        assert!(output(body).is_err(), "{body}");
    }
}

#[test]
fn a_plan_refuses_a_bad_token_a_git_path_and_a_path_that_is_not_plain() {
    for bad in [
        "",
        "../x",
        "/abs",
        "a//b",
        "a\\b",
        "a:b",
        ".git/config",
        "sub/.GIT/x",
        "a\0b",
    ] {
        assert!(
            output(&planned(&[row("ok.txt"), row(bad)])).is_err(),
            "{bad:?}"
        );
        assert!(
            output(&planned(&[stay(bad, "secret")])).is_err(),
            "secret {bad:?}"
        );
        assert!(
            output(&planned(&[stay(bad, "ignored")])).is_err(),
            "ignored {bad:?}"
        );
    }

    let short = json!({
        "hooks": false, "more": false, "phrase": "planned", "rows": [], "terminals": 0,
        "token": "abc", "totals": totals(), "unnamed": 0
    })
    .to_string();

    assert!(output(&short).is_err());
}

#[test]
fn a_credential_file_is_named_only_as_one_that_stays() {
    // Copied rows are judged as a restore's: a credential name can never be one.
    for name in [".env", "k/server.pem", ".npmrc", "sub/.ssh/id_rsa"] {
        assert!(output(&planned(&[row(name)])).is_err(), "{name}");
        assert!(output(&planned(&[stay(name, "secret")])).is_ok(), "{name}");
    }

    // A stay marked secret must really be one, and every other stay is judged in full.
    assert!(output(&planned(&[stay("plain.txt", "secret")])).is_err());
    assert!(output(&planned(&[stay(".env", "ignored")])).is_err());
    // A copied row has no reason, a stay has one.
    assert!(output(&planned(&[
        json!({ "change": "new", "fate": "copied", "path": "a", "why": "ignored" })
    ]))
    .is_err());
    assert!(output(&planned(&[
        json!({ "change": "new", "fate": "stays", "path": "a" })
    ]))
    .is_err());
}

#[test]
fn the_list_is_bounded_by_count_and_by_bytes() {
    let rows: Vec<Value> = (0..LIST_MAX_PATHS)
        .map(|n| row(&format!("f{n}.txt")))
        .collect();

    assert!(output(&planned(&rows)).is_ok());

    let too_many: Vec<Value> = (0..=LIST_MAX_PATHS)
        .map(|n| row(&format!("f{n}.txt")))
        .collect();

    assert!(output(&planned(&too_many)).is_err());

    let long: Vec<Value> = (0..LIST_MAX_PATHS)
        .map(|n| row(&format!("{}/{n}.txt", "d".repeat(900))))
        .collect();

    assert!(output(&planned(&long)).is_err());
    assert!(output(&" ".repeat(LIST_MAX_BYTES + 1)).is_err());
}

#[test]
fn a_branch_prefix_is_short_plain_text() {
    for good in ["neore", "neore/", "team/neore", "a.b_c-d"] {
        assert!(prefix_ok(good), "{good}");
    }

    for bad in [
        "",
        "-x",
        "/x",
        ".x",
        "a//b",
        "a..b",
        "a b",
        "a~b",
        "a:b",
        "a\\b",
        "a@{b",
        "é",
        &"x".repeat(41),
    ] {
        assert!(!prefix_ok(bad), "{bad}");
    }
}

#[test]
fn the_refusal_list_is_sorted_and_has_no_duplicates() {
    assert!(REFUSALS.windows(2).all(|pair| pair[0] < pair[1]));
}

#[cfg(unix)]
mod roots {
    use crate::acp_worktree::fixtures::{registered, switch, world};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    /// The id the fixtures register their worktree under.
    const ID: &str = "0a1b2c3d";

    #[test]
    fn a_copy_goes_from_the_approved_folder_into_its_registered_worktree_only() {
        let world = registered("move-copy");

        fs::write(world.repo.join("a.txt"), "changed in the folder\n").unwrap();
        fs::write(world.repo.join("secret-to-be"), "private").unwrap();
        fs::set_permissions(
            world.repo.join("secret-to-be"),
            fs::Permissions::from_mode(0o600),
        )
        .unwrap();

        let seen = world
            .state
            .acp_move_copy(&world.folder_id, ID, "a.txt", None)
            .unwrap();

        assert!(seen.contains("\"kind\":\"file\""));
        assert_eq!(
            fs::read_to_string(world.worktree.join("a.txt")).unwrap(),
            "changed in the folder\n"
        );
        world
            .state
            .acp_move_copy(&world.folder_id, ID, "secret-to-be", None)
            .unwrap();
        assert_eq!(
            fs::metadata(world.worktree.join("secret-to-be"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        // The folder keeps its own copy, and what is observed in each root is that root's.
        assert_eq!(
            fs::read_to_string(world.repo.join("a.txt")).unwrap(),
            "changed in the folder\n"
        );

        let source = world
            .state
            .acp_move_observe(&world.folder_id, None, "a.txt")
            .unwrap();
        let copy = world
            .state
            .acp_move_observe(&world.folder_id, Some(ID), "a.txt")
            .unwrap();

        assert_eq!(source, copy);
        assert_eq!(
            world
                .state
                .acp_move_observe(&world.folder_id, Some(ID), "nothing.txt")
                .unwrap(),
            None
        );
    }

    #[test]
    fn removal_reaches_the_worktree_and_never_the_approved_folder() {
        let world = registered("move-remove");

        world
            .state
            .acp_move_remove(&world.folder_id, ID, "a.txt")
            .unwrap();
        assert!(!world.worktree.join("a.txt").exists());
        assert!(world.repo.join("a.txt").exists());

        fs::create_dir_all(world.worktree.join("d/e")).unwrap();
        world
            .state
            .acp_move_remove_empty_dir(&world.folder_id, ID, "d/e")
            .unwrap();
        assert!(!world.worktree.join("d/e").exists());
        assert!(world.worktree.join("d").exists());
    }

    #[test]
    fn nothing_is_copied_for_an_unregistered_worktree_a_foreign_folder_or_a_switch_that_is_off() {
        let unregistered = world("move-unregistered", true);

        assert_eq!(
            unregistered
                .state
                .acp_move_copy(&unregistered.folder_id, ID, "a.txt", None),
            Err("not approved on this computer".to_owned())
        );
        assert!(!unregistered.worktree.join("copied").exists());

        let off = registered("move-off");

        switch(&off.state, &off.folder_id, false);
        assert_eq!(
            off.state.acp_move_copy(&off.folder_id, ID, "a.txt", None),
            Err("not_enabled".to_owned())
        );
        assert_eq!(
            off.state.acp_move_observe(&off.folder_id, None, "a.txt"),
            Err("not_enabled".to_owned())
        );
        assert_eq!(
            off.state.acp_move_remove(&off.folder_id, ID, "a.txt"),
            Err("not_enabled".to_owned())
        );

        let on = registered("move-foreign");

        assert_eq!(
            on.state
                .acp_move_copy("someone-elses-folder", ID, "a.txt", None),
            Err("not approved on this computer".to_owned())
        );
        assert_eq!(
            on.state
                .acp_move_copy(&on.folder_id, "ffffffff", "a.txt", None),
            Err("not approved on this computer".to_owned())
        );
        // A path that is not plain never reaches the disk.
        assert_eq!(
            on.state.acp_move_copy(&on.folder_id, ID, "../x", None),
            Err("path".to_owned())
        );
    }
}
