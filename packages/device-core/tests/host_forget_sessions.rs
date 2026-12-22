//! The host's `forget_sessions` request (S3b): the real `neore-host --stdio` deletes Neore's own agent's saved sessions, the ones
//! it is told by id or all of them, through `agent_sessions`, in the folder `NEORE_AGENT_SESSIONS_DIR` names. It is not a signed
//! call and has no path in either direction. (The unknown-op branch for an older host is pinned in `host_stdio.rs`.)

#[path = "common/host.rs"]
mod host;

use std::path::Path;

use device_core::agent_sessions::{new_session_id, Folder};
use device_core::test_dir::TestDir;
use host::Host;
use serde_json::{json, Value};

/// A host whose own `HOME` is somewhere else than the folder: the folder is the variable's, as the starters hand it on.
fn host_for(folder: &Path) -> Host {
    let home = folder.parent().unwrap().join("some-other-home");
    let host = Host::start_with(&[
        ("HOME", home.to_str().unwrap()),
        ("NEORE_AGENT_SESSIONS_DIR", folder.to_str().unwrap()),
    ]);

    // The handshake.
    host.next();

    host
}

fn ask(host: &mut Host, params: Value) -> Value {
    host.request(1, "forget_sessions", params);

    host.next()
}

fn sessions(label: &str, count: usize) -> (TestDir, Folder, Vec<String>) {
    let dir = TestDir::new(&format!("forget-sessions-{label}-{}", new_session_id()));
    let folder = Folder::at(dir.path().join("sessions"));
    let ids: Vec<String> = (0..count).map(|_| new_session_id()).collect();

    for id in &ids {
        folder.create(id, &json!({ "kind": "header" })).unwrap();
    }

    (dir, folder, ids)
}

#[test]
fn deleting_named_sessions_removes_exactly_their_files() {
    let (_dir, folder, ids) = sessions("named", 4);
    let mut host = host_for(folder.path());
    let answer = ask(&mut host, json!({ "sessions": [ids[1], ids[3]] }));

    assert_eq!(
        (answer["ok"].clone(), answer["result"].clone()),
        (json!(true), json!({ "removed": 2 }))
    );

    let mut left = folder.ids();

    left.sort();

    let mut wanted = vec![ids[0].clone(), ids[2].clone()];

    wanted.sort();

    assert_eq!(left, wanted);
    // Gone already: nothing is removed, and that is not an error.
    assert_eq!(
        ask(&mut host, json!({ "sessions": [ids[1]] }))["result"],
        json!({ "removed": 0 })
    );
}

#[test]
fn deleting_all_removes_only_this_agents_folder() {
    let (dir, folder, ids) = sessions("all", 3);
    let sibling = dir.path().join("another-agent");

    std::fs::create_dir(&sibling).unwrap();
    std::fs::write(sibling.join(format!("{}.jsonl", ids[0])), "keep").unwrap();
    std::fs::write(folder.path().join("notes.txt"), "keep").unwrap();

    let mut host = host_for(folder.path());
    let answer = ask(&mut host, json!({ "all": true }));

    assert_eq!(answer["result"], json!({ "removed": 3 }));
    assert!(folder.ids().is_empty());
    assert!(sibling.join(format!("{}.jsonl", ids[0])).exists());
    assert!(folder.path().join("notes.txt").exists());
}

#[test]
fn a_request_that_names_a_path_or_not_exactly_one_target_is_refused_and_removes_nothing() {
    let (dir, folder, ids) = sessions("refused", 2);
    let outside = dir.path().join("precious.jsonl");

    std::fs::write(&outside, "keep").unwrap();

    let mut host = host_for(folder.path());
    let not_an_id = "not a saved session id";
    let neither = "name saved sessions or all of them";

    for (params, error) in [
        (json!({ "sessions": ["../precious"] }), not_an_id),
        (
            json!({ "sessions": [outside.to_str().unwrap()] }),
            not_an_id,
        ),
        // One good id beside a bad one: neither goes.
        (json!({ "sessions": [ids[0], ""] }), not_an_id),
        (json!({}), neither),
        (json!({ "all": true, "sessions": [ids[0]] }), neither),
        (json!({ "all": false }), neither),
        (
            json!({ "sessions": vec![ids[0].clone(); 1001] }),
            "too many saved sessions named",
        ),
        // A field that names a place is not a field of this request.
        (
            json!({ "all": true, "path": outside.to_str().unwrap() }),
            "invalid forget_sessions params",
        ),
    ] {
        let answer = ask(&mut host, params.clone());

        assert_eq!(
            (answer["ok"].clone(), answer["error"].clone()),
            (json!(false), json!(error)),
            "{}",
            params.to_string().chars().take(120).collect::<String>()
        );
    }

    assert_eq!(folder.ids().len(), 2);
    assert!(outside.exists());
}

#[test]
fn no_answer_carries_a_path() {
    let (dir, folder, ids) = sessions("paths", 1);
    let mut host = host_for(folder.path());
    let root = dir.path().to_string_lossy().into_owned();

    for params in [
        json!({ "sessions": [ids[0]] }),
        json!({ "sessions": ["../x"] }),
        json!({ "all": true }),
        json!({}),
    ] {
        let answer = ask(&mut host, params).to_string();

        assert!(!answer.contains(&root), "{answer}");
    }

    // A folder that is not absolute is not a place to delete from, and the answer does not repeat what was given.
    let mut relative = Host::start_with(&[("NEORE_AGENT_SESSIONS_DIR", "relative/place")]);

    relative.next();

    let answer = ask(&mut relative, json!({ "all": true }));

    assert_eq!(answer["ok"], json!(false));
    assert!(!answer["error"].to_string().contains("relative/place"));
}
