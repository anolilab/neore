use std::fs;
use std::path::PathBuf;

use serde_json::{json, Value};

use super::*;
use crate::acp::{AcpAgent, AcpConsent, EnvVars};
use crate::acp_sessions::SessionIdentity;
use crate::acp_worktree::{AcpWorktree, FolderFeatures};
use crate::envelope::{self, Domain, FILES_TICKET_LIFETIME_MS};
use crate::store::{self, Pairing, Settings};
use crate::test_dir::TestDir;

fn secret() -> String {
    "0123456789abcdef".repeat(4)
}

struct Fixture {
    device: String,
    folder: PathBuf,
    state: DeviceState,
    _dir: TestDir,
}

/// A paired computer with one approved folder (`f1`, files switch on), whose session `s1` is open. Each test has a device
/// id of its own: the test keychain is shared by the whole process.
fn fixture(name: &str, change: impl FnOnce(&mut Settings)) -> Fixture {
    crate::store::test_keychain::install();

    let dir = TestDir::new(&format!("folder-files-{name}")).canonical();
    let folder = dir.join("work");
    let device = format!("dev-files-{name}");

    fs::create_dir_all(folder.join("src")).unwrap();
    fs::write(folder.join("src/a.ts"), "export const a = 1;\n").unwrap();
    fs::write(folder.join(".env"), "TOKEN=1\n").unwrap();

    let mut settings = Settings {
        acp_agents: vec![AcpAgent {
            args: Vec::new(),
            command: "/bin/agent".into(),
            env: EnvVars::default(),
            install: None,
            key: "claude".into(),
            label: "Claude Code".into(),
        }],
        acp_consents: vec![AcpConsent {
            agent_key: "claude".into(),
            folder_id: "f1".into(),
            folder_label: "neore".into(),
            folder_path: folder.to_string_lossy().into_owned(),
            starts_from_others: None,
            starts_unattended: None,
            unattended_rules: crate::request_rules::Rules::default(),
        }],
        folder_features: [(
            "f1".to_owned(),
            FolderFeatures {
                files: true,
                ..Default::default()
            },
        )]
        .into(),
        pairing: Some(Pairing {
            account_label: "me".into(),
            device_id: device.clone(),
            secret: secret(),
        }),
        ..Default::default()
    };

    change(&mut settings);
    store::save(&dir.join("device.json"), &settings).unwrap();

    let state = DeviceState::new(&dir, Box::new(|_| {}));

    Fixture {
        device,
        folder,
        state,
        _dir: dir,
    }
}

fn identity(device: &str, worktree: Option<&str>) -> SessionIdentity {
    SessionIdentity {
        agent_key: "claude".into(),
        device_id: device.into(),
        folder_id: "f1".into(),
        worktree_id: worktree.map(str::to_owned),
    }
}

fn open_session(fixture: &Fixture, id: &str, worktree: Option<&str>) {
    fixture.state.acp_sessions.expect(
        fixture.state.acp_sessions.generation(),
        id,
        identity(&fixture.device, worktree),
    );
    assert!(fixture.state.acp_session_opened(id));
}

fn ticket_with(device: &str, key: &str, overrides: Value) -> Signed {
    let now = now_ms();
    let mut base = json!({
        "v": 1, "kind": "files", "deviceId": device, "sessionId": "s1", "folderId": "f1",
        "issuedAt": now, "expiresAt": now + FILES_TICKET_LIFETIME_MS, "nonce": "n1"
    });

    for (name, value) in overrides.as_object().unwrap() {
        base[name] = value.clone();
    }

    envelope::sign_value(key, Domain::Files, &base)
}

fn ticket(fixture: &Fixture) -> Signed {
    ticket_with(&fixture.device, &secret(), json!({}))
}

fn read_request(rel: &str) -> FilesRequest {
    serde_json::from_value(json!({ "op": "read", "rel": rel })).unwrap()
}

fn meta(answer: &FilesAnswer) -> Value {
    serde_json::from_str(&answer.meta).unwrap()
}

#[test]
fn an_open_session_with_the_switch_on_lists_reads_and_searches_its_folder() {
    let fixture = fixture("happy", |_| {});

    open_session(&fixture, "s1", None);

    let checked = fixture.state.folder_files_check(&ticket(&fixture)).unwrap();

    assert_eq!(
        (checked.folder_id.as_str(), checked.folder_label.as_str()),
        ("f1", "neore")
    );

    let list: FilesRequest = serde_json::from_value(json!({ "op": "list" })).unwrap();
    let names = meta(
        &fixture
            .state
            .folder_files(&ticket(&fixture), &list)
            .unwrap(),
    )["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["name"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();

    assert_eq!(names, [".env", "src"]);

    let read = fixture
        .state
        .folder_files(&ticket(&fixture), &read_request("src/a.ts"))
        .unwrap();

    assert_eq!(meta(&read)["kind"], "text");
    assert_eq!(read.bytes.as_deref(), Some(&b"export const a = 1;\n"[..]));
    // Not a byte in the description.
    assert!(!read.meta.contains("export"));

    let save: FilesRequest =
        serde_json::from_value(json!({ "op": "save", "rel": "src/a.ts" })).unwrap();
    let saved = fixture
        .state
        .folder_files(&ticket(&fixture), &save)
        .unwrap();

    assert_eq!(meta(&saved)["kind"], "whole");
    assert_eq!(saved.bytes.as_deref(), Some(&b"export const a = 1;\n"[..]));

    let search: FilesRequest =
        serde_json::from_value(json!({ "op": "search", "query": "a.ts" })).unwrap();

    assert_eq!(
        meta(
            &fixture
                .state
                .folder_files(&ticket(&fixture), &search)
                .unwrap()
        )["paths"],
        json!(["src/a.ts"])
    );

    assert!(fixture
        .state
        .folder_files(&ticket(&fixture), &list)
        .unwrap()
        .bytes
        .is_none());

    // An empty file is still a read that has bytes, none of them.
    fs::write(fixture.folder.join("empty.txt"), "").unwrap();
    assert_eq!(
        fixture
            .state
            .folder_files(&ticket(&fixture), &read_request("empty.txt"))
            .unwrap()
            .bytes,
        Some(Vec::new())
    );

    // The ticket is not used up: another request with the same one still works. A credential file is refused by name.
    let secret_read = fixture
        .state
        .folder_files(&ticket(&fixture), &read_request(".env"))
        .unwrap();

    assert_eq!(meta(&secret_read)["reason"], "secret");
    assert!(secret_read.bytes.is_none());
}

#[test]
fn a_ticket_the_envelope_check_refuses_gives_nothing_and_costs_no_request() {
    let fixture = fixture("ticket", |_| {});

    open_session(&fixture, "s1", None);

    // Expired, and signed with another secret: the cases of `verify_files_ticket` are tested there; these prove it is the gate.
    let refused = [
        ticket_with(
            &fixture.device,
            &secret(),
            json!({ "expiresAt": now_ms() - 1 }),
        ),
        ticket_with(&fixture.device, &"f".repeat(64), json!({})),
    ];

    // More of them than a window allows: a request that is not authorised does not count against the limit.
    for _ in 0..=MAX_PER_WINDOW {
        for signed in &refused {
            assert!(fixture
                .state
                .folder_files(signed, &read_request("src/a.ts"))
                .is_err());
            assert!(fixture.state.folder_files_check(signed).is_err());
        }
    }

    assert!(fixture
        .state
        .folder_files(&ticket(&fixture), &read_request("src/a.ts"))
        .is_ok());
}

#[test]
fn a_session_that_is_not_open_is_refused_before_and_after_it_was() {
    let fixture = fixture("session", |_| {});

    // Not started at all, and announced but not reported open.
    assert_eq!(
        fixture
            .state
            .folder_files(&ticket(&fixture), &read_request("src/a.ts"))
            .unwrap_err(),
        NOT_OPEN
    );
    fixture.state.acp_sessions.expect(
        fixture.state.acp_sessions.generation(),
        "s1",
        identity(&fixture.device, None),
    );
    assert_eq!(
        fixture
            .state
            .folder_files_check(&ticket(&fixture))
            .unwrap_err(),
        NOT_OPEN
    );

    assert!(fixture.state.acp_session_opened("s1"));
    assert!(fixture.state.folder_files_check(&ticket(&fixture)).is_ok());

    fixture.state.acp_session_closed("s1");
    assert_eq!(
        fixture
            .state
            .folder_files(&ticket(&fixture), &read_request("src/a.ts"))
            .unwrap_err(),
        NOT_OPEN
    );
}

#[test]
fn a_ticket_is_for_the_folder_and_worktree_of_its_own_session_only() {
    // A second folder that is approved and switched on, so that only the match with the session can refuse a ticket for it.
    let fixture = fixture("bound", |settings| {
        settings.acp_consents.push(AcpConsent {
            agent_key: "claude".into(),
            folder_id: "f2".into(),
            folder_label: "other".into(),
            folder_path: settings.acp_consents[0].folder_path.clone(),
            starts_from_others: None,
            starts_unattended: None,
            unattended_rules: crate::request_rules::Rules::default(),
        });
        settings.folder_features.insert(
            "f2".into(),
            FolderFeatures {
                files: true,
                ..Default::default()
            },
        );
    });

    open_session(&fixture, "s1", None);
    assert!(fixture.state.folder_files_check(&ticket(&fixture)).is_ok());

    for overrides in [
        json!({ "folderId": "f2" }),
        json!({ "worktreeId": "0a1b2c3d" }),
        json!({ "sessionId": "s2" }),
    ] {
        let signed = ticket_with(&fixture.device, &secret(), overrides.clone());

        assert_eq!(
            fixture
                .state
                .folder_files(&signed, &read_request("src/a.ts"))
                .unwrap_err(),
            NOT_OPEN,
            "{overrides}"
        );
    }

    // A session of another pairing's device is not this computer's, whatever the ticket says.
    fixture.state.acp_sessions.expect(
        fixture.state.acp_sessions.generation(),
        "s3",
        identity("another-device", None),
    );
    assert!(fixture.state.acp_session_opened("s3"));
    assert_eq!(
        fixture
            .state
            .folder_files(
                &ticket_with(&fixture.device, &secret(), json!({ "sessionId": "s3" })),
                &read_request("src/a.ts")
            )
            .unwrap_err(),
        NOT_OPEN
    );
}

#[test]
fn the_switch_is_off_by_default_and_by_every_pairing_change() {
    let off = fixture("off", |settings| settings.folder_features.clear());

    open_session(&off, "s1", None);
    assert_eq!(
        off.state
            .folder_files(&ticket(&off), &read_request("src/a.ts"))
            .unwrap_err(),
        SWITCHED_OFF
    );
    assert!(off.state.files_folders().is_empty());

    let on = fixture("unpair", |_| {});

    open_session(&on, "s1", None);
    assert_eq!(on.state.files_folders(), ["f1"]);
    assert!(on
        .state
        .folder_files(&ticket(&on), &read_request("src/a.ts"))
        .is_ok());

    on.state
        .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
        .unwrap();

    assert!(on.state.files_folders().is_empty());
    assert!(on
        .state
        .folder_files(&ticket(&on), &read_request("src/a.ts"))
        .is_err());
}

#[test]
fn the_switch_names_an_approved_folder_and_the_pairing_epoch_the_window_read() {
    let fixture = fixture("epoch", |settings| settings.folder_features.clear());
    let update = |epoch: Option<u64>, folder: &str, on: bool| {
        fixture.state.settings_update(
            serde_json::from_value(json!({
                "expectPairingEpoch": epoch,
                "folderFeatures": { "folderId": folder, "files": on }
            }))
            .unwrap(),
        )
    };
    let epoch = fixture.state.settings_view().pairing_epoch;

    // Turning it on needs the epoch the window read, and an approved folder.
    assert!(update(None, "f1", true).is_err());
    assert!(update(Some(epoch + 1), "f1", true).is_err());
    assert!(update(Some(epoch), "not-approved", true).is_err());
    assert!(fixture.state.files_folders().is_empty());

    update(Some(epoch), "f1", true).unwrap();
    assert_eq!(fixture.state.files_folders(), ["f1"]);

    // Turning it off needs nothing, and leaves the other switches of the folder alone.
    update(None, "f1", false).unwrap();
    assert!(fixture.state.files_folders().is_empty());
}

#[test]
fn the_manifest_names_the_folders_whose_view_is_on_and_only_ids() {
    let fixture = fixture("manifest", |_| {});
    let manifest: Value = serde_json::from_str(&fixture.state.manifest().unwrap().payload).unwrap();

    assert_eq!(manifest["filesFolders"], json!(["f1"]));
    // Without it the backend hands this computer no restore of one block.
    assert_eq!(manifest["acpBlockUndo"], json!(true));
    assert!(!manifest
        .to_string()
        .contains(fixture.folder.to_str().unwrap()));
}

#[test]
fn a_worktree_session_is_read_from_its_worktree_and_not_from_the_folder() {
    let mut worktree_path = PathBuf::new();
    let fixture = fixture("worktree", |settings| {
        worktree_path = PathBuf::from(format!(
            "{}.neore-worktrees/0a1b2c3d",
            settings.acp_consents[0].folder_path
        ));
        fs::create_dir_all(&worktree_path).unwrap();
        fs::write(worktree_path.join("only-here.txt"), "from the worktree").unwrap();
        settings.folder_features.insert(
            "f1".into(),
            FolderFeatures {
                files: true,
                worktrees: true,
                ..Default::default()
            },
        );
        settings.acp_worktrees.push(AcpWorktree {
            branch: "neore/0a1b2c3d".into(),
            container_dev: "1".into(),
            container_ino: "2".into(),
            created_at: 1,
            folder_id: "f1".into(),
            id: "0a1b2c3d".into(),
            path: worktree_path.to_string_lossy().into_owned(),
            removing: false,
            run_id: None,
            thread_id: "t1".into(),
            unattended: None,
            work: None,
        });
    });

    open_session(&fixture, "s1", Some("0a1b2c3d"));

    let signed = ticket_with(
        &fixture.device,
        &secret(),
        json!({ "worktreeId": "0a1b2c3d" }),
    );
    let read = fixture
        .state
        .folder_files(&signed, &read_request("only-here.txt"))
        .unwrap();

    assert_eq!(read.bytes.as_deref(), Some(&b"from the worktree"[..]));
    // The approved folder's own files are not the worktree's.
    assert_eq!(
        meta(
            &fixture
                .state
                .folder_files(&signed, &read_request("src/a.ts"))
                .unwrap()
        )["reason"],
        "not_found"
    );
    // A ticket for the folder alone does not match a session in a worktree.
    assert!(fixture
        .state
        .folder_files(&ticket(&fixture), &read_request("only-here.txt"))
        .is_err());
}

#[test]
fn a_session_that_ends_while_a_read_is_in_flight_gives_nothing() {
    let fixture = fixture("inflight", |_| {});

    open_session(&fixture, "s1", None);

    let authorized = fixture.state.authorize_files(&ticket(&fixture)).unwrap();

    assert!(fixture.state.files_still_authorized(&authorized));

    // The agent ends, or the person turns the switch off, or the pairing moves, after the work began.
    fixture.state.acp_session_closed("s1");
    assert!(!fixture.state.files_still_authorized(&authorized));

    open_session(&fixture, "s1", None);
    // The same id started again is another session: the earlier authorisation does not carry over.
    assert!(!fixture.state.files_still_authorized(&authorized));

    let again = fixture.state.authorize_files(&ticket(&fixture)).unwrap();
    let answer = || FilesAnswer {
        bytes: None,
        meta: "{}".into(),
    };

    // What `folder_files` hands out last: an answer is given only while everything that allowed it still holds.
    assert!(fixture.state.still_served(&again, answer()).is_ok());

    fixture
        .state
        .settings_update(
            serde_json::from_value(
                json!({ "folderFeatures": { "folderId": "f1", "files": false } }),
            )
            .unwrap(),
        )
        .unwrap();
    assert!(!fixture.state.files_still_authorized(&again));
    assert_eq!(
        fixture.state.still_served(&again, answer()).unwrap_err(),
        CHANGED
    );
}

#[test]
fn requests_are_limited_in_number_and_a_search_runs_alone() {
    let limiter = FilesLimiter::default();

    // 30 in a window; the 31st is refused with the fixed words.
    for _ in 0..MAX_PER_WINDOW {
        drop(limiter.acquire(false).unwrap());
    }

    assert_eq!(limiter.acquire(false).err(), Some(RATE_LIMITED));

    // At most four at once, and one search at a time: a refused request holds no place that is given back.
    let limiter = FilesLimiter::default();
    let held: Vec<_> = (0..MAX_AT_ONCE)
        .map(|_| limiter.acquire(false).unwrap())
        .collect();

    assert_eq!(limiter.acquire(false).err(), Some(RATE_LIMITED));
    drop(held);
    assert_eq!(limiter.reading.load(Ordering::SeqCst), 0);
    assert!(limiter.acquire(false).is_ok());

    let search = limiter.acquire(true).unwrap();

    assert_eq!(limiter.acquire(true).err(), Some(RATE_LIMITED));
    drop(search);
    assert!(limiter.acquire(true).is_ok());
}

#[test]
fn the_engine_serves_through_the_limiter() {
    let fixture = fixture("limited", |_| {});

    open_session(&fixture, "s1", None);

    for _ in 0..MAX_PER_WINDOW {
        assert!(fixture
            .state
            .folder_files(&ticket(&fixture), &read_request("src/a.ts"))
            .is_ok());
    }

    assert_eq!(
        fixture
            .state
            .folder_files(&ticket(&fixture), &read_request("src/a.ts"))
            .unwrap_err(),
        RATE_LIMITED
    );
}

#[test]
fn nothing_but_a_relative_path_and_a_query_can_be_asked() {
    // A request has no field for a folder, a root or a device.
    for request in [
        json!({ "op": "read", "rel": "a", "root": "/etc" }),
        json!({ "op": "read", "folderPath": "/etc" }),
        json!({ "op": "write", "rel": "a" }),
    ] {
        assert!(serde_json::from_value::<FilesRequest>(request).is_err());
    }
}

#[test]
fn a_worktree_session_is_refused_when_its_worktree_is_not_registered_or_its_switch_is_off() {
    let ticket_for = |fixture: &Fixture| {
        ticket_with(
            &fixture.device,
            &secret(),
            json!({ "worktreeId": "0a1b2c3d" }),
        )
    };

    // The session says it works in a worktree that the core has no entry for.
    let unregistered = fixture("wt-missing", |settings| {
        settings.folder_features.insert(
            "f1".into(),
            FolderFeatures {
                files: true,
                worktrees: true,
                ..Default::default()
            },
        );
    });

    open_session(&unregistered, "s1", Some("0a1b2c3d"));
    assert_eq!(
        unregistered
            .state
            .folder_files(&ticket_for(&unregistered), &read_request("a.txt"))
            .unwrap_err(),
        NOT_APPROVED
    );

    // The worktree is registered, and the folder's worktrees switch is off: the approval does not cover it.
    let switched_off = fixture("wt-off", |settings| {
        settings.acp_worktrees.push(AcpWorktree {
            branch: "neore/0a1b2c3d".into(),
            container_dev: "1".into(),
            container_ino: "2".into(),
            created_at: 1,
            folder_id: "f1".into(),
            id: "0a1b2c3d".into(),
            path: format!(
                "{}.neore-worktrees/0a1b2c3d",
                settings.acp_consents[0].folder_path
            ),
            removing: false,
            run_id: None,
            thread_id: "t1".into(),
            unattended: None,
            work: None,
        });
    });

    open_session(&switched_off, "s1", Some("0a1b2c3d"));
    assert_eq!(
        switched_off
            .state
            .folder_files(&ticket_for(&switched_off), &read_request("a.txt"))
            .unwrap_err(),
        NOT_APPROVED
    );
}
