use super::*;
use crate::acp_call::{AcpCommand, CommitWorktree};
use crate::acp_sessions::SessionIdentity;
use crate::acp_worktree::fixtures::{registered, World};
use serde_json::{json, Value};

const WORKTREE: &str = "0a1b2c3d";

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

fn planned(rows: &[Value]) -> Value {
    json!({
        "commits": 2, "more": false, "phrase": "planned", "rows": rows,
        "token": "a".repeat(64), "totals": totals(), "unnamed": 0
    })
}

fn captured() -> Value {
    json!({ "commits": 2, "phrase": "captured", "seal": "b".repeat(32), "totals": totals() })
}

fn with(mut document: Value, key: &str, value: Value) -> String {
    document[key] = value;

    document.to_string()
}

#[test]
fn each_answer_signs_as_its_own_closed_document() {
    let plan = planned(&[
        row("src/a.ts"),
        stay(".env", "secret"),
        stay("notes.txt", "looks_secret"),
        stay("vault/key.txt", "filtered"),
        stay("film.mov", "too_large"),
    ]);

    assert!(output(&plan.to_string()).unwrap().contains("looks_secret"));
    assert!(output(&captured().to_string()).is_ok());
    assert!(output(r#"{"phrase":"deleted"}"#).is_ok());

    for body in [
        "".to_owned(),
        "[]".to_owned(),
        r#"{"phrase":"push_failed"}"#.to_owned(),
        r#"{"phrase":"planned"}"#.to_owned(),
        // A commit id, a branch or an address has no key to ride in.
        with(captured(), "commit", json!("c".repeat(40))),
        with(captured(), "branch", json!("neore/handoff/0a1b2c3d")),
        with(captured(), "seal", json!("c".repeat(40))),
        with(captured(), "rows", json!([])),
        with(captured(), "token", json!("a".repeat(64))),
        with(planned(&[]), "seal", json!("b".repeat(32))),
        with(planned(&[]), "token", json!("abc")),
        r#"{"phrase":"deleted","commits":1}"#.to_owned(),
    ] {
        assert!(output(&body).is_err(), "{body}");
    }
}

#[test]
fn a_credential_file_is_never_a_carried_row_and_no_path_leaves_the_folder() {
    assert!(output(&planned(&[row(".env")]).to_string()).is_err());
    assert!(output(&planned(&[stay("plain.txt", "secret")]).to_string()).is_err());
    assert!(output(&planned(&[stay(".env", "looks_secret")]).to_string()).is_err());

    for bad in ["../x", "/abs", "a//b", ".git/config", "a\0b"] {
        assert!(
            output(&planned(&[row(bad)]).to_string()).is_err(),
            "{bad:?}"
        );
        assert!(
            output(&planned(&[stay(bad, "secret")]).to_string()).is_err(),
            "{bad:?}"
        );
    }
}

#[test]
fn the_list_is_bounded_by_count_and_by_bytes() {
    let rows = |count: usize, prefix: &str| -> Vec<Value> {
        (0..count).map(|n| row(&format!("{prefix}{n}"))).collect()
    };

    assert!(output(&planned(&rows(LIST_MAX_PATHS, "f")).to_string()).is_ok());
    assert!(output(&planned(&rows(LIST_MAX_PATHS + 1, "f")).to_string()).is_err());
    assert!(output(&planned(&rows(LIST_MAX_PATHS, &"d".repeat(900))).to_string()).is_err());
}

#[test]
fn the_refusal_list_is_sorted_and_has_no_duplicates() {
    assert!(REFUSALS.windows(2).all(|pair| pair[0] < pair[1]));
}

fn open(world: &World, session: &str, worktree: Option<&str>) {
    let sessions = &world.state.acp_sessions;

    sessions.expect(
        sessions.generation(),
        session,
        SessionIdentity {
            agent_key: world.state.settings().acp_consents[0].agent_key.clone(),
            device_id: "dev1".into(),
            folder_id: world.folder_id.clone(),
            worktree_id: worktree.map(str::to_owned),
        },
    );
    assert!(sessions.opened(session));
}

fn plan(session: &str) -> Value {
    json!({ "mode": "plan", "repoKey": "a".repeat(32), "sessionId": session })
}

fn capture(session: &str) -> Value {
    json!({
        "handoffId": "11223344", "mode": "capture", "repoKey": "a".repeat(32),
        "sessionId": session, "token": "b".repeat(64)
    })
}

fn delete(folder: &str) -> Value {
    json!({
        "folderId": folder, "handoffId": "11223344", "mode": "delete",
        "repoKey": "a".repeat(32), "seal": "c".repeat(32)
    })
}

#[test]
fn a_handoff_takes_its_folder_and_worktree_from_the_open_session() {
    let world = registered("handoff-session");

    open(&world, "s1", None);
    open(&world, "s2", Some(WORKTREE));

    let folder = world
        .state
        .acp_handoff_command(&capture("s1"), None)
        .unwrap();
    let AcpCommand::Handoff {
        folder_path,
        handoff_id,
        mode,
        token,
        worktree,
        ..
    } = folder
    else {
        panic!("not a handoff")
    };

    assert_eq!(folder_path, world.repo.to_str().unwrap());
    assert_eq!(handoff_id.as_deref(), Some("11223344"));
    assert_eq!(mode, HandoffMode::Capture);
    assert_eq!(token, Some("b".repeat(64)));
    assert_eq!(worktree, None);

    let inside = world.state.acp_handoff_command(&plan("s2"), None).unwrap();

    assert!(matches!(
        inside,
        AcpCommand::Handoff { worktree: Some(CommitWorktree { ref id, ref path }), .. }
            if id == WORKTREE && path == world.worktree.to_str().unwrap()
    ));

    assert_eq!(
        world.state.acp_handoff_command(&plan("s3"), None),
        Err("session_not_open".to_owned())
    );
}

#[test]
fn a_delete_names_an_approved_folder_and_the_seal_of_what_was_pushed() {
    let world = registered("handoff-delete");

    assert!(matches!(
        world
            .state
            .acp_handoff_command(&delete(&world.folder_id), None),
        Ok(AcpCommand::Handoff {
            mode: HandoffMode::Delete,
            seal: Some(_),
            session_id: None,
            worktree: None,
            ..
        })
    ));

    // A push nobody heard the end of has no seal: the computer that made it knows the commit by its own note.
    let mut unsealed = delete(&world.folder_id);

    unsealed.as_object_mut().unwrap().remove("seal");
    assert!(matches!(
        world.state.acp_handoff_command(&unsealed, None),
        Ok(AcpCommand::Handoff { seal: None, .. })
    ));
    assert_eq!(
        world
            .state
            .acp_handoff_command(&delete("another-folder"), None),
        Err("not approved on this computer".to_owned())
    );
}

#[test]
fn a_handoff_is_refused_for_anything_but_the_ids_of_its_mode() {
    let world = registered("handoff-refused");

    open(&world, "s1", None);

    let changed = |mut input: Value, key: &str, value: Option<Value>| {
        match value {
            Some(value) => input[key] = value,
            None => {
                input.as_object_mut().unwrap().remove(key);
            }
        }

        input
    };

    for input in [
        json!([]),
        changed(plan("s1"), "mode", Some(json!("push"))),
        changed(plan("s1"), "path", Some(json!("/etc"))),
        changed(plan("s1"), "token", Some(json!("b".repeat(64)))),
        changed(plan("s1"), "repoKey", Some(json!("github.com/a/b"))),
        changed(plan("s1"), "repoKey", None),
        // Nothing is pushed without the plan's token.
        changed(capture("s1"), "token", None),
        changed(capture("s1"), "token", Some(json!("B".repeat(64)))),
        changed(capture("s1"), "handoffId", Some(json!("../../main"))),
        changed(capture("s1"), "handoffId", None),
        changed(capture("s1"), "branch", Some(json!("main"))),
        changed(delete(&world.folder_id), "seal", Some(json!("short"))),
        changed(delete(&world.folder_id), "handoffId", None),
        changed(delete(&world.folder_id), "sessionId", Some(json!("s1"))),
    ] {
        assert!(
            world.state.acp_handoff_command(&input, None).is_err(),
            "{input}"
        );
    }

    let server: crate::store::Host = serde_json::from_value(json!({
        "address": "build-box", "deviceId": "dev2", "name": "build-box", "port": 22, "roots": [], "user": "me"
    }))
    .unwrap();

    assert_eq!(
        world.state.acp_handoff_command(&plan("s1"), Some(&server)),
        Err("a handoff runs on this computer, not on a server".to_owned())
    );
}

#[test]
fn an_offer_carries_the_repository_only_as_a_keyed_hash() {
    let world = registered("handoff-offer");
    let keys = |value: &str| [(world.folder_id.clone(), value.to_owned())].into();

    assert!(world.state.acp_offers()[0].get("repoKey").is_none());

    assert!(world
        .state
        .acp_set_repo_keys(keys(&"a".repeat(32)))
        .unwrap());
    // Any number of folders is taken, and the same ones again are no change.
    let mut many: std::collections::BTreeMap<String, String> = (0..60)
        .map(|at| (format!("f{at}"), "b".repeat(32)))
        .collect();

    many.insert(world.folder_id.clone(), "a".repeat(32));
    assert!(world.state.acp_set_repo_keys(many.clone()).unwrap());
    assert!(!world.state.acp_set_repo_keys(many).unwrap());
    assert_eq!(world.state.acp_offers()[0]["repoKey"], "a".repeat(32));
    assert_eq!(world.state.acp_offers()[0]["worktrees"], true);

    assert!(world
        .state
        .acp_set_repo_keys(keys("https://github.com/a/b"))
        .is_err());
    assert_eq!(world.state.acp_offers()[0]["repoKey"], "a".repeat(32));
}
