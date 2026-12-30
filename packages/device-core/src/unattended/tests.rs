use std::path::PathBuf;

use super::runs::{Run, Runs, MAX_A_DAY};
use super::*;
use crate::acp::{folder_id, AcpUpdate};
use crate::acp_call::{OriginSession, NOT_RECORDED};
use crate::engine::SettingsUpdate;
use crate::envelope::{self, Domain, RunSource, Signed};
use crate::store::{self, Pairing};
use crate::test_dir::TestDir;

const HOUR: u64 = 60 * 60 * 1000;

struct World {
    /// Its own in each test: they share one keychain, and an unpair removes the entry.
    device_id: String,
    dir: TestDir,
    folder: String,
    state: DeviceState,
}

fn secret() -> String {
    "a".repeat(64)
}

/// A paired computer with two agents, both approved for one folder, and the switch off.
fn world(name: &str) -> World {
    crate::store::test_keychain::install();

    let dir = TestDir::at(&format!("unattended-{name}"));
    let folder = dir.join("project");
    let device_id = format!("dev-unattended-{name}");

    std::fs::create_dir_all(&folder).unwrap();
    store::save(
        &dir.join("device.json"),
        &Settings {
            pairing: Some(Pairing {
                account_label: "me".into(),
                device_id: device_id.clone(),
                secret: secret(),
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let state = DeviceState::new(&dir, Box::new(|_| {}));
    let folder = folder
        .canonicalize()
        .unwrap()
        .to_string_lossy()
        .into_owned();

    for key in ["claude", "codex"] {
        state
            .acp_update(AcpUpdate::SaveAgent {
                args: Vec::new(),
                command: "agent".into(),
                key: key.into(),
                label: key.into(),
            })
            .unwrap();
        state
            .acp_update(AcpUpdate::Grant {
                agent_key: key.into(),
                folder: folder.clone(),
            })
            .unwrap();
    }

    World {
        device_id,
        dir,
        folder,
        state,
    }
}

impl World {
    fn update(&self, update: Value) -> Result<(), String> {
        self.state
            .settings_update(serde_json::from_value::<SettingsUpdate>(update).unwrap())
            .map(|_| ())
    }

    fn switch(&self, agent: &str, allowed: bool) -> Result<(), String> {
        self.update(json!({
            "unattended": { "agentKey": agent, "folderId": folder_id(&self.folder), "allowed": allowed },
            "expectPairingEpoch": self.state.pairing_epoch(),
        }))
    }

    fn switch_on(&self, agent: &str) -> String {
        self.switch(agent, true).unwrap();
        self.id_of(agent).unwrap()
    }

    fn id_of(&self, agent: &str) -> Option<String> {
        let consents = self.state.settings().acp_consents;

        consents
            .into_iter()
            .find(|consent| consent.agent_key == agent)?
            .starts_unattended
    }

    fn reported(&self) -> Value {
        serde_json::from_str::<Value>(&self.state.manifest().unwrap().payload).unwrap()
            ["unattended"]
            .clone()
    }

    fn call(
        &self,
        tool: &str,
        agent: &str,
        switch_id: &str,
        change: impl FnOnce(&mut Value),
    ) -> Signed {
        let mut envelope = json!({
            "v": 2, "kind": "call", "callId": "u1", "deviceId": self.device_id, "tool": tool, "threadId": "t1", "threadTitle": "T", "taintedBy": [],
            "input": {
                "sessionId": "s1", "threadId": "t1", "turnId": "turn1", "text": "go", "agentKey": agent, "folderId": folder_id(&self.folder),
            },
            "origin": {
                "kind": "unattended", "name": "Nightly", "switchId": switch_id, "startsChat": true, "source": "schedule", "leaveBy": now_ms() + HOUR,
            },
            "issuedAt": 1, "expiresAt": now_ms() + 60_000, "nonce": "u1",
        });

        change(&mut envelope);

        envelope::sign_value(&secret(), Domain::Call, &envelope)
    }

    fn refusal_of(&self, call: &Signed) -> Option<String> {
        self.state.acp_prepare(call).unwrap().refusal
    }

    fn leaves(&self, agent: &str, native: &str, origin: &CallOrigin) -> Option<&'static str> {
        self.state.origin_prompt_leaves(
            &OriginSession {
                agent_key: agent,
                folder: &self.folder,
                native_session_id: native,
                session_id: "s1",
            },
            origin,
        )
    }

    fn runs_file(&self) -> PathBuf {
        self.dir.join("acp-unattended-runs.json")
    }

    fn runs(&self) -> Vec<Run> {
        let record: Value =
            serde_json::from_slice(&std::fs::read(self.runs_file()).unwrap()).unwrap();

        serde_json::from_value(record["runs"].clone()).unwrap()
    }
}

fn origin(switch_id: &str) -> CallOrigin {
    CallOrigin {
        kind: OriginKind::Unattended,
        leave_by: Some(now_ms() + HOUR),
        name: "Nightly".into(),
        source: Some(RunSource::Schedule),
        starts_chat: true,
        switch_id: switch_id.into(),
    }
}

fn run_at(at: u64) -> Run {
    Run {
        agent_key: "claude".into(),
        at,
        changes: Vec::new(),
        folder_id: "f1".into(),
        name: "Nightly".into(),
        session_id: "native".into(),
        source: RunSource::Schedule,
    }
}

#[test]
fn the_switch_is_off_until_it_is_turned_on_for_one_pair_and_names_its_pairing() {
    let world = world("switch");
    let pair = |allowed: bool| json!({ "agentKey": "claude", "folderId": folder_id(&world.folder), "allowed": allowed });
    let epoch = world.state.pairing_epoch();

    assert_eq!(world.reported(), json!([]));
    assert!(world.update(json!({ "unattended": pair(true) })).is_err());
    assert!(world
        .update(json!({ "unattended": pair(true), "expectPairingEpoch": epoch + 1 }))
        .is_err());
    assert!(world.switch("nobody", true).is_err());
    assert_eq!(world.reported(), json!([]));

    let first = world.switch_on("claude");

    assert_eq!(first.len(), 32);
    assert_eq!(world.id_of("codex"), None);
    assert_eq!(
        world.reported(),
        json!([{ "agentKey": "claude", "folderId": folder_id(&world.folder), "switchId": first }])
    );

    // Saying yes again changes nothing; off and on again is another switch-on. Off needs no pairing.
    assert_eq!(world.switch_on("claude"), first);
    world.update(json!({ "unattended": pair(false) })).unwrap();
    assert_eq!(world.id_of("claude"), None);
    assert_ne!(world.switch_on("claude"), first);
}

#[test]
fn whatever_ends_the_approval_ends_the_switch() {
    type End = fn(&World);

    let ends: [(&str, End); 3] = [
        ("revoked", |world| {
            world
                .state
                .acp_update(AcpUpdate::Revoke {
                    agent_key: "claude".into(),
                    folder_id: folder_id(&world.folder),
                })
                .unwrap();
        }),
        ("another-program", |world| {
            world
                .state
                .acp_update(AcpUpdate::SaveAgent {
                    args: Vec::new(),
                    command: "other".into(),
                    key: "claude".into(),
                    label: "claude".into(),
                })
                .unwrap();
        }),
        ("unpaired", |world| {
            world.update(json!({ "unpair": true })).unwrap();
        }),
    ];

    for (name, end) in ends {
        let world = world(name);

        world.switch_on("claude");
        end(&world);
        assert_eq!(world.id_of("claude"), None, "{name}");

        // Approved again, it is off.
        world
            .state
            .acp_update(AcpUpdate::Grant {
                agent_key: "claude".into(),
                folder: world.folder.clone(),
            })
            .unwrap();
        assert_eq!(world.id_of("claude"), None, "{name}");
    }
}

#[test]
fn a_call_is_judged_when_it_arrives() {
    let world = world("arrives");
    let id = world.switch_on("claude");

    for tool in ["acp_start", "acp_send"] {
        assert_eq!(
            world.refusal_of(&world.call(tool, "claude", &id, |_| {})),
            None
        );
        assert_eq!(
            world
                .refusal_of(&world.call(tool, "claude", "earlier", |_| {}))
                .as_deref(),
            Some(OFF)
        );
        assert_eq!(
            world
                .refusal_of(
                    &world.call(tool, "claude", &id, |call| call["origin"]["leaveBy"] =
                        json!(now_ms() - 1))
                )
                .as_deref(),
            Some(LATE)
        );
    }

    // The other agent is approved for the folder too, and its switch is off.
    assert_eq!(
        world
            .refusal_of(&world.call("acp_start", "codex", &id, |_| {}))
            .as_deref(),
        Some(OFF)
    );

    world.switch("claude", false).unwrap();
    assert_eq!(
        world
            .refusal_of(&world.call("acp_start", "claude", &id, |_| {}))
            .as_deref(),
        Some(OFF)
    );
}

#[test]
fn an_origin_names_what_its_kind_needs_and_nothing_else() {
    let world = world("shape");
    let id = world.switch_on("claude");
    let is_read = |change: fn(&mut Value)| {
        world
            .state
            .acp_prepare(&world.call("acp_start", "claude", &id, |call| {
                change(&mut call["origin"])
            }))
            .is_ok()
    };
    let without = |field: &'static str| {
        world
            .state
            .acp_prepare(&world.call("acp_start", "claude", &id, |call| {
                call["origin"].as_object_mut().unwrap().remove(field);
            }))
            .is_ok()
    };

    assert!(is_read(|_| {}));
    assert!(!without("source"));
    assert!(!without("leaveBy"));
    assert!(!is_read(|origin| origin["source"] = json!("somebody")));
    // A key's call says neither.
    assert!(!is_read(|origin| origin["kind"] = json!("api_key")));
}

#[test]
fn a_prompt_leaves_for_its_own_agent_and_folder_alone_and_is_noted() {
    let world = world("leaves");
    let id = world.switch_on("claude");
    let elsewhere = world.dir.join("elsewhere");

    std::fs::create_dir_all(&elsewhere).unwrap();

    let at = |folder: &str| {
        world.state.origin_prompt_leaves(
            &OriginSession {
                agent_key: "claude",
                folder,
                native_session_id: "native",
                session_id: "s1",
            },
            &origin(&id),
        )
    };

    assert_eq!(world.leaves("codex", "native", &origin(&id)), Some(OFF));
    assert_eq!(
        world.leaves("claude", "native", &origin("earlier")),
        Some(OFF)
    );
    assert_eq!(at(&elsewhere.to_string_lossy()), Some(OFF));
    assert_eq!(at(&world.dir.join("gone").to_string_lossy()), Some(OFF));
    assert_eq!(
        world.leaves(
            "claude",
            "native",
            &CallOrigin {
                leave_by: Some(now_ms() - 1),
                ..origin(&id)
            }
        ),
        Some(LATE)
    );
    assert!(!world.runs_file().exists());

    assert_eq!(world.leaves("claude", "native", &origin(&id)), None);

    let runs = world.runs();

    assert_eq!(runs.len(), 1);
    assert_eq!(
        runs[0],
        Run {
            at: runs[0].at,
            folder_id: folder_id(&world.folder),
            ..run_at(0)
        }
    );

    // Off while the agent was starting.
    world.switch("claude", false).unwrap();
    assert_eq!(world.leaves("claude", "native", &origin(&id)), Some(OFF));
    assert_eq!(world.runs().len(), 1);
}

#[test]
fn a_prompt_that_cannot_be_noted_stays() {
    let world = world("unnoted");
    let id = world.switch_on("claude");

    assert_eq!(world.leaves("claude", "", &origin(&id)), Some(NOT_RECORDED));
    assert!(!world.runs_file().exists());

    std::fs::create_dir_all(world.runs_file()).unwrap();
    assert_eq!(
        world.leaves("claude", "native", &origin(&id)),
        Some(NOT_RECORDED)
    );
}

#[test]
fn a_full_day_refuses_a_run_when_it_arrives_and_before_it_leaves_and_an_unpair_empties_it() {
    let world = world("full");
    let id = world.switch_on("claude");

    for _ in 0..MAX_A_DAY {
        assert_eq!(world.leaves("claude", "native", &origin(&id)), None);
    }

    assert_eq!(
        world.leaves("claude", "native", &origin(&id)),
        Some(DAY_FULL)
    );
    assert_eq!(
        world
            .refusal_of(&world.call("acp_start", "claude", &id, |_| {}))
            .as_deref(),
        Some(DAY_FULL)
    );

    // Off and on again is no way around it.
    world.switch("claude", false).unwrap();

    let next = world.switch_on("claude");

    assert_eq!(
        world.leaves("claude", "native", &origin(&next)),
        Some(DAY_FULL)
    );

    world.update(json!({ "unpair": true })).unwrap();
    assert!(world.runs().is_empty());
}

#[test]
fn the_day_is_the_last_24_hours_and_is_counted_again_after_a_restart() {
    let dir = TestDir::at("unattended-day");
    let path = dir.join("runs.json");
    let start = 40 * 24 * HOUR;
    let runs = Runs::open(&path, start);

    for hour in 0..MAX_A_DAY as u64 {
        assert!(!runs.is_full(start + hour));
        runs.leaves(run_at(start + hour)).unwrap();
    }

    let runs = Runs::open(&path, start + HOUR);

    assert!(runs.is_full(start + HOUR));
    assert!(runs.leaves(run_at(start + HOUR)).is_err());
    assert!(runs.is_full(start + 24 * HOUR - 1));
    assert!(!runs.is_full(start + 24 * HOUR));
}

#[test]
fn a_clock_that_was_ahead_holds_the_day_for_24_hours_and_no_longer() {
    let dir = TestDir::at("unattended-clock");
    let runs = Runs::open(&dir.join("runs.json"), HOUR);
    let ahead = 1000 * 24 * HOUR;

    for _ in 0..MAX_A_DAY {
        runs.leaves(run_at(ahead)).unwrap();
    }

    assert!(runs.is_full(2 * HOUR));
    assert!(!runs.is_full(26 * HOUR));
}

#[test]
fn a_damaged_record_counts_as_a_full_day_once() {
    let dir = TestDir::at("unattended-damaged");
    let path = dir.join("runs.json");

    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(&path, "{").unwrap();
    assert!(Runs::open(&path, HOUR).is_full(HOUR));

    // The next start of the app does not begin the day again.
    let runs = Runs::open(&path, 24 * HOUR);

    assert!(runs.is_full(24 * HOUR));
    assert!(!runs.is_full(25 * HOUR));
    runs.leaves(run_at(25 * HOUR)).unwrap();
}

#[test]
fn a_record_that_cannot_be_read_yet_lets_nothing_leave_and_is_kept() {
    let dir = TestDir::at("unattended-unread");
    let path = dir.join("runs.json");

    // A folder in its place cannot be read as a file on any system.
    std::fs::create_dir_all(&path).unwrap();

    let runs = Runs::open(&path, HOUR);

    assert!(runs.leaves(run_at(HOUR)).is_err());
    std::fs::remove_dir(&path).unwrap();
    runs.leaves(run_at(HOUR)).unwrap();
}
