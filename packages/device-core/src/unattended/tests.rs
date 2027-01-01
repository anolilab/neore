use std::path::PathBuf;

use std::sync::atomic::{AtomicU64, Ordering};

use super::runs::{Run, Runs, MAX_A_DAY, MAX_OTHERS_A_DAY};
use super::*;
use crate::acp::{folder_id, AcpUpdate};
use crate::acp_call::{OriginSession, ALREADY_SENT, NOT_RECORDED};
use crate::engine::{now_ms, Event, SettingsUpdate};
use crate::envelope::{self, Domain, RunSource, Signed};
use crate::request_rules::Change;
use crate::store::{self, Pairing};
use crate::test_dir::TestDir;

const HOUR: u64 = 60 * 60 * 1000;
const DAY: u64 = 24 * HOUR;

/// The number of the next call.
static CALLS: AtomicU64 = AtomicU64::new(0);

fn next_call() -> String {
    format!("call-{}", CALLS.fetch_add(1, Ordering::Relaxed))
}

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
            "v": 2, "kind": "call", "callId": next_call(), "deviceId": self.device_id, "tool": tool, "threadId": "t1", "threadTitle": "T", "taintedBy": [],
            "input": {
                "sessionId": "s1", "threadId": "t1", "turnId": "turn1", "text": "go", "agentKey": agent, "folderId": folder_id(&self.folder),
            },
            "origin": {
                "kind": "unattended", "name": "Nightly", "switchId": switch_id, "startsChat": true, "source": "schedule", "leaveBy": now_ms() + HOUR,
            },
            "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": "u1",
        });

        change(&mut envelope);

        envelope::sign_value(&secret(), Domain::Call, &envelope)
    }

    fn refusal_of(&self, call: &Signed) -> Option<String> {
        self.state.acp_prepare(call).unwrap().refusal
    }

    /// Has a send of a new call come, and its prompt leave.
    fn leaves(&self, agent: &str, native: &str, origin: &CallOrigin) -> Option<&'static str> {
        self.leaves_in(&self.folder, agent, native, origin)
    }

    fn leaves_in(
        &self,
        folder: &str,
        agent: &str,
        native: &str,
        origin: &CallOrigin,
    ) -> Option<&'static str> {
        let call_id = next_call();

        self.state.unattended_deadlines.received(
            &call_id,
            now_ms() + HOUR,
            now_ms(),
            Clock::read(),
        );
        self.leaves_of(&call_id, folder, agent, native, origin)
    }

    fn leaves_of(
        &self,
        call_id: &str,
        folder: &str,
        agent: &str,
        native: &str,
        origin: &CallOrigin,
    ) -> Option<&'static str> {
        self.state.origin_prompt_leaves(
            &OriginSession {
                agent_key: agent,
                agent_name: "",
                is_first: false,
                call_id,
                folder,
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

    /// The app starts again with what is on disk.
    fn restart(&mut self) {
        self.state = DeviceState::new(&self.dir, Box::new(|_| {}));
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

fn run() -> Run {
    Run {
        agent_key: "claude".into(),
        call_id: "c1".into(),
        changes: Vec::new(),
        folder_id: "f1".into(),
        name: "Nightly".into(),
        session_id: "native".into(),
        source: RunSource::Schedule,
    }
}

/// A look at both clocks: the one on the wall, and the one from the start of the computer.
fn clock(wall: u64, up: u64) -> Clock {
    Clock { up, wall }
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

/// The origin of a run a webhook started.
fn hook(switch_id: &str) -> CallOrigin {
    CallOrigin {
        source: Some(RunSource::Webhook),
        ..origin(switch_id)
    }
}

impl World {
    fn others(&self, agent: &str, from_others: bool) -> Result<(), String> {
        self.update(json!({
            "unattended": { "agentKey": agent, "folderId": folder_id(&self.folder), "allowed": true, "fromOthers": from_others },
            "expectPairingEpoch": self.state.pairing_epoch(),
        }))
    }

    fn others_id_of(&self, agent: &str) -> Option<String> {
        let consents = self.state.settings().acp_consents;

        consents
            .into_iter()
            .find(|consent| consent.agent_key == agent)?
            .starts_from_others
    }
}

#[test]
fn what_brings_text_of_others_needs_a_switch_of_its_own() {
    let world = world("others");

    assert!(world
        .others("claude", true)
        .unwrap_err()
        .contains("started without you first"));

    let own = world.switch_on("claude");

    // A yes to the person's own tasks is none to this.
    for source in ["webhook", "event", "pull_request"] {
        let call = world.call("acp_start", "claude", &own, |call| {
            call["origin"]["source"] = json!(source);
        });

        assert_eq!(world.refusal_of(&call).as_deref(), Some(OFF), "{source}");
    }

    world.others("claude", true).unwrap();

    let others = world.others_id_of("claude").unwrap();
    let from_hook = |switch_id: &str| {
        world.call("acp_start", "claude", switch_id, |call| {
            call["origin"]["source"] = json!("webhook");
        })
    };

    assert_ne!(own, others);
    assert_eq!(world.id_of("claude"), Some(own.clone()));
    assert_eq!(world.reported()[0]["othersSwitchId"], json!(others));
    assert_eq!(world.refusal_of(&from_hook(&others)), None);
    assert_eq!(world.leaves("claude", "native", &hook(&others)), None);
    // Each id is for its own kind of run alone.
    assert_eq!(world.refusal_of(&from_hook(&own)).as_deref(), Some(OFF));
    assert_eq!(
        world
            .refusal_of(&world.call("acp_start", "claude", &others, |_| {}))
            .as_deref(),
        Some(OFF)
    );
    assert_eq!(
        world.leaves("claude", "native", &origin(&others)),
        Some(OFF)
    );

    // Saying it again keeps the id, off ends it, and on again is another one.
    world.others("claude", true).unwrap();
    assert_eq!(world.others_id_of("claude"), Some(others.clone()));
    world.others("claude", false).unwrap();
    assert_eq!(world.others_id_of("claude"), None);
    assert_eq!(world.id_of("claude"), Some(own));
    assert!(world.reported()[0].get("othersSwitchId").is_none());
    world.others("claude", true).unwrap();
    assert_ne!(world.others_id_of("claude"), Some(others));

    // It goes off with the first, and does not come back with it.
    world.switch("claude", false).unwrap();
    world.switch_on("claude");
    assert_eq!(world.others_id_of("claude"), None);
}

#[test]
fn what_brings_text_of_others_leaves_the_last_places_of_the_folder() {
    let world = world("others-places");
    let own = world.switch_on("claude");

    world.others("claude", true).unwrap();

    let others = world.others_id_of("claude").unwrap();
    let id = folder_id(&world.folder);
    let fill = |taken: usize| {
        world
            .state
            .change_settings(|settings| {
                settings
                    .folder_features
                    .entry(id.clone())
                    .or_default()
                    .worktrees = true;
                settings.acp_worktrees = (0..taken)
                    .map(|n| crate::acp_worktree::AcpWorktree {
                        branch: format!("neore/{n:08x}"),
                        container_dev: "1".into(),
                        container_ino: "2".into(),
                        created_at: 1,
                        folder_id: id.clone(),
                        id: format!("{n:08x}"),
                        path: format!("/code/project.neore-worktrees/{n:08x}"),
                        removing: false,
                        run_id: None,
                        thread_id: format!("earlier-{n}"),
                        unattended: None,
                        work: None,
                    })
                    .collect();

                Ok(())
            })
            .unwrap();
    };
    let start = |source: &str, switch_id: &str| {
        world.refusal_of(&world.call("acp_start", "claude", switch_id, |call| {
            call["origin"]["source"] = json!(source);
            call["input"]["worktree"] = json!({ "id": "ffffffff", "only": true });
        }))
    };
    let full = Some(crate::acp_worktree::START_TOO_MANY.to_owned());

    fill(7);
    assert_eq!(start("webhook", &others), None);

    // The backend's last report can still say that there is more.
    fill(8);

    for source in ["webhook", "event", "pull_request"] {
        assert_eq!(start(source, &others), full, "{source}");
    }

    fill(9);
    assert_eq!(start("schedule", &own), None);
    fill(10);
    assert_eq!(start("schedule", &own), full);
}

#[test]
fn what_brings_text_of_others_has_a_part_of_the_day() {
    let world = world("others-day");
    let own = world.switch_on("claude");

    world.others("claude", true).unwrap();

    let others = world.others_id_of("claude").unwrap();

    for _ in 0..MAX_OTHERS_A_DAY {
        assert_eq!(world.leaves("claude", "native", &hook(&others)), None);
    }

    assert_eq!(
        world.leaves("claude", "native", &hook(&others)),
        Some(OTHERS_FULL)
    );

    // The rest is the person's own, and theirs count for the whole.
    for _ in MAX_OTHERS_A_DAY..MAX_A_DAY {
        assert_eq!(world.leaves("claude", "native", &origin(&own)), None);
    }

    assert_eq!(
        world.leaves("claude", "native", &origin(&own)),
        Some(DAY_FULL)
    );
    assert_eq!(
        world.leaves("claude", "native", &hook(&others)),
        Some(DAY_FULL)
    );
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

    assert!(is_read(|_| {}));
    assert!(!is_read(|origin| {
        origin.as_object_mut().unwrap().remove("source");
    }));
    assert!(!is_read(|origin| {
        origin.as_object_mut().unwrap().remove("leaveBy");
    }));
    assert!(!is_read(|origin| origin["source"] = json!("somebody")));
    // No later than a day after it was made, which also keeps it a number the desktop can read.
    assert!(is_read(
        |origin| origin["leaveBy"] = json!(now_ms() + DAY - HOUR)
    ));
    assert!(!is_read(
        |origin| origin["leaveBy"] = json!(now_ms() + DAY + HOUR)
    ));
    assert!(!is_read(|origin| origin["leaveBy"] = json!(u64::MAX)));
    // The id of a call is kept, so it has a length.
    for (call_id, is_taken) in [
        ("", false),
        (&*"c".repeat(128), true),
        (&*"c".repeat(129), false),
    ] {
        let call = world.call("acp_start", "claude", &id, |call| {
            call["callId"] = json!(call_id);
        });

        assert_eq!(world.state.acp_prepare(&call).is_ok(), is_taken);
    }

    // A key's call says neither.
    assert!(!is_read(|origin| origin["kind"] = json!("api_key")));
}

#[test]
fn a_prompt_leaves_for_its_own_agent_and_folder_alone_and_is_noted() {
    let world = world("leaves");
    let id = world.switch_on("claude");
    let elsewhere = world.dir.join("elsewhere");

    std::fs::create_dir_all(&elsewhere).unwrap();

    let at = |folder: &str| world.leaves_in(folder, "claude", "native", &origin(&id));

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
            call_id: runs[0].call_id.clone(),
            folder_id: folder_id(&world.folder),
            ..run()
        }
    );

    // Off while the agent was starting.
    world.switch("claude", false).unwrap();
    assert_eq!(world.leaves("claude", "native", &origin(&id)), Some(OFF));
    assert_eq!(world.runs().len(), 1);
}

#[test]
fn a_prompt_that_cannot_be_noted_stays() {
    let mut world = world("unnoted");
    let id = world.switch_on("claude");

    assert_eq!(world.leaves("claude", "", &origin(&id)), Some(NOT_RECORDED));
    assert!(!world.runs_file().exists());

    std::fs::create_dir_all(world.runs_file()).unwrap();
    world.restart();
    assert_eq!(
        world.leaves("claude", "native", &origin(&id)),
        Some(NOT_RECORDED)
    );
    // Found before anything was noted of the session: it is as it was.
    assert!(!world.state.origin_sessions.was_prompted("native", now_ms()));
}

#[test]
fn a_call_whose_prompt_left_is_not_given_again_after_the_app_stopped() {
    let mut world = world("again");
    let id = world.switch_on("claude");
    let sent = world.call("acp_send", "claude", &id, |_| {});
    let held = world.call("acp_send", "claude", &id, |_| {});
    let call_of = |call: &Signed| world.state.acp_prepare(call).unwrap().call_id;
    let (sent_id, held_id) = (call_of(&sent), call_of(&held));

    assert_eq!(
        world.leaves_of(&sent_id, &world.folder, "claude", "native", &origin(&id)),
        None
    );

    // It stopped before its receipt log heard of either.
    world.restart();

    assert_eq!(world.refusal_of(&sent).as_deref(), Some(ALREADY_SENT));
    assert_eq!(
        world.leaves_of(&sent_id, &world.folder, "claude", "native", &origin(&id)),
        Some(ALREADY_SENT)
    );
    assert_eq!(world.refusal_of(&held), None);
    assert_eq!(
        world.leaves_of(&held_id, &world.folder, "claude", "native", &origin(&id)),
        None
    );

    let calls: Vec<String> = world.runs().into_iter().map(|run| run.call_id).collect();

    assert_eq!(calls, [sent_id, held_id]);

    // The answer stays the same with the switch off: the agent had it.
    world.switch("claude", false).unwrap();
    assert_eq!(world.refusal_of(&sent).as_deref(), Some(ALREADY_SENT));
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
fn the_last_run_of_a_day_is_known_to_have_left_though_the_day_is_full() {
    let mut world = world("last-of-day");
    let id = world.switch_on("claude");
    let start = world.call("acp_start", "claude", &id, |_| {});
    let last = world.call("acp_send", "claude", &id, |_| {});

    for _ in 1..MAX_A_DAY {
        assert_eq!(world.leaves("claude", "native", &origin(&id)), None);
    }

    let call_id = world.state.acp_prepare(&last).unwrap().call_id;

    assert_eq!(
        world.leaves_of(&call_id, &world.folder, "claude", "native", &origin(&id)),
        None
    );
    world.restart();

    // The start it came with is refused for that very run.
    assert_eq!(world.refusal_of(&start).as_deref(), Some(DAY_FULL));
    assert_eq!(world.refusal_of(&last).as_deref(), Some(ALREADY_SENT));
}

#[test]
fn a_run_noted_in_one_of_the_two_files_alone_has_not_left() {
    let mut world = world("two-files");
    let id = world.switch_on("claude");
    let sent = world.call("acp_send", "claude", &id, |_| {});
    let call_id = world.state.acp_prepare(&sent).unwrap().call_id;
    let leaves =
        |world: &World| world.leaves_of(&call_id, &world.folder, "claude", "native", &origin(&id));

    // The app stopped after the first.
    world
        .state
        .origin_sessions
        .prompt_leaves("native", &call_id, now_ms())
        .unwrap();
    world.restart();
    assert_eq!(world.refusal_of(&sent), None);
    assert_eq!(leaves(&world), None);
    assert_eq!(world.refusal_of(&sent).as_deref(), Some(ALREADY_SENT));

    // Where the runs were lost, nobody can say that it did not leave.
    std::fs::write(world.runs_file(), "{").unwrap();
    world.restart();
    assert_eq!(world.refusal_of(&sent).as_deref(), Some(ALREADY_SENT));
}

#[cfg(unix)]
#[test]
fn a_call_whose_run_could_not_be_written_is_taken_back() {
    let world = world("taken-back");
    let id = world.switch_on("claude");
    let call_id = world
        .state
        .acp_prepare(&world.call("acp_send", "claude", &id, |_| {}))
        .unwrap()
        .call_id;

    // Read already, so only the write fails: a folder stands in its place.
    std::fs::create_dir_all(world.runs_file().join("x")).unwrap();
    assert_eq!(
        world.leaves_of(&call_id, &world.folder, "claude", "native", &origin(&id)),
        Some(NOT_RECORDED)
    );
    assert!(!world.state.origin_sessions.had_call(&call_id, now_ms()));
}

#[test]
fn a_new_pairing_turns_the_switch_off_and_erases_the_runs() {
    let (told, prompts) = std::sync::mpsc::channel();
    let mut world = world("paired-anew");

    world.state = DeviceState::new(
        &world.dir,
        Box::new(move |event| {
            if let Event::Prompt { prompt } = event {
                told.send(prompt.id).unwrap();
            }
        }),
    );

    let id = world.switch_on("claude");

    assert_eq!(world.leaves("claude", "native", &origin(&id)), None);

    std::thread::scope(|scope| {
        let paired = scope.spawn(|| world.state.pair(&world.device_id, &"b".repeat(64), "me"));

        world
            .state
            .prompt_answer(prompts.recv().unwrap(), "once")
            .unwrap();
        assert!(paired.join().unwrap().unwrap());
    });

    assert_eq!(world.id_of("claude"), None);
    assert!(world.runs().is_empty());
}

#[test]
fn runs_that_could_not_be_erased_go_as_the_app_starts_under_another_pairing() {
    let mut world = world("erased-later");
    let id = world.switch_on("claude");

    assert_eq!(world.leaves("claude", "native", &origin(&id)), None);

    let left = std::fs::read(world.runs_file()).unwrap();

    world.restart();
    assert_eq!(world.runs().len(), 1);

    world.update(json!({ "unpair": true })).unwrap();
    std::fs::write(world.runs_file(), left).unwrap();
    world.restart();
    assert!(world.runs().is_empty());
}

#[test]
fn the_time_a_prompt_has_is_held_to_a_clock_that_cannot_be_set() {
    let deadlines = Deadlines::default();
    let noon = 100 * DAY;

    deadlines.received("c1", noon + HOUR, noon, clock(noon, HOUR));
    assert!(!deadlines.is_over("c1", clock(noon, 2 * HOUR - 1)));
    // The clock on the wall went back meanwhile, and the call came again.
    deadlines.received("c1", noon + HOUR, noon, clock(noon - HOUR, 2 * HOUR));
    assert!(deadlines.is_over("c1", clock(noon - HOUR, 2 * HOUR)));

    // A computer whose clock is behind gives it no more time than the backend did.
    deadlines.received("c2", noon + HOUR, noon, clock(noon - DAY, HOUR));
    assert!(deadlines.is_over("c2", clock(noon - DAY, 2 * HOUR)));
    // One that never came has none.
    assert!(deadlines.is_over("c3", clock(noon, HOUR)));

    // Past the most that are kept, the one that is over first goes.
    let late = clock(noon, 3 * DAY);

    deadlines.received("first", noon + 1, noon, late);

    for nth in 1..MAX_DEADLINES {
        deadlines.received(&format!("n{nth}"), noon + HOUR, noon, late);
    }

    deadlines.received("last", noon + HOUR, noon, late);
    assert!(deadlines.is_over("first", late));
    assert!(!deadlines.is_over("n1", late));
    assert!(!deadlines.is_over("last", late));
}

/// Runs of a full day, all at `now`.
fn full_day(name: &str, now: Clock) -> (TestDir, PathBuf, Runs) {
    let dir = TestDir::at(name);
    let path = dir.join("runs.json");
    let runs = Runs::open(&path, now);

    for _ in 0..MAX_A_DAY {
        assert_eq!(runs.refusal(false, now), None);
        runs.leaves(run(), "dev1", now).unwrap();
    }

    assert_eq!(runs.refusal(false, now), Some(DAY_FULL));
    assert!(runs.leaves(run(), "dev1", now).is_err());

    (dir, path, runs)
}

#[test]
fn the_day_is_the_last_24_hours_and_is_counted_again_after_a_restart() {
    let start = 40 * DAY;
    let (_dir, path, _) = full_day("unattended-day", clock(start, 5 * HOUR));

    // The app alone started again, and the computer did.
    for up in [6 * HOUR, 0] {
        let runs = Runs::open(&path, clock(start + HOUR, up));

        assert_eq!(runs.refusal(false, clock(start + HOUR, up)), Some(DAY_FULL));
        assert_eq!(
            runs.refusal(false, clock(start + DAY - 1, up + 23 * HOUR - 1)),
            Some(DAY_FULL)
        );
        assert_eq!(
            runs.refusal(false, clock(start + DAY, up + 23 * HOUR)),
            None
        );
    }
}

#[test]
fn a_clock_that_is_wrong_for_a_while_frees_nothing() {
    let start = 400 * DAY;
    let (_dir, path, runs) = full_day("unattended-clock", clock(start, HOUR));
    let on_disk = std::fs::read(&path).unwrap();

    // Back, forward, and back again, and right in the end.
    for wall in [
        start - 300 * DAY,
        start + 300 * DAY,
        start - DAY,
        start + HOUR,
    ] {
        assert_eq!(runs.refusal(false, clock(wall, 2 * HOUR)), Some(DAY_FULL));
        assert!(runs.leaves(run(), "dev1", clock(wall, 2 * HOUR)).is_err());
    }

    // No look changed what is kept.
    assert_eq!(std::fs::read(&path).unwrap(), on_disk);

    // An app that starts while the clock is behind counts them too, and still does once it is right.
    let again = Runs::open(&path, clock(start - 300 * DAY, 3 * HOUR));

    assert_eq!(
        again.refusal(false, clock(start - 300 * DAY, 3 * HOUR)),
        Some(DAY_FULL)
    );
    assert_eq!(
        again.refusal(false, clock(start + 2 * HOUR, 3 * HOUR)),
        Some(DAY_FULL)
    );
}

#[test]
fn runs_dated_by_a_clock_that_was_ahead_hold_the_day_for_24_hours_and_are_dated_anew_by_the_next() {
    let ahead = 1000 * DAY;
    let now = 10 * DAY;
    let (_dir, path, _) = full_day("unattended-ahead", clock(ahead, HOUR));
    let runs = Runs::open(&path, clock(now, HOUR));

    assert_eq!(
        runs.refusal(false, clock(now + 23 * HOUR, 24 * HOUR)),
        Some(DAY_FULL)
    );

    let next = clock(now + DAY, 25 * HOUR);

    assert_eq!(runs.refusal(false, next), None);
    runs.leaves(run(), "dev1", next).unwrap();

    let text = std::fs::read_to_string(&path).unwrap();

    assert!(!text.contains(&ahead.to_string()));
}

#[test]
fn a_run_noted_while_the_clock_is_behind_leaves_the_others_as_they_were_dated() {
    let start = 400 * DAY;
    let dir = TestDir::at("unattended-behind");
    let path = dir.join("runs.json");
    let runs = Runs::open(&path, clock(start, HOUR));

    for _ in 1..MAX_A_DAY {
        runs.leaves(run(), "dev1", clock(start, HOUR)).unwrap();
    }

    runs.leaves(run(), "dev1", clock(start - 300 * DAY, 2 * HOUR))
        .unwrap();

    // The clock is right again, and the app starts again: only the one it dated wrongly is not seen.
    let right = clock(start + 2 * HOUR, 3 * HOUR);
    let again = Runs::open(&path, right);

    assert_eq!(again.refusal(false, right), None);
    again.leaves(run(), "dev1", right).unwrap();
    assert_eq!(again.refusal(false, right), Some(DAY_FULL));
}

#[test]
fn a_day_that_was_lost_is_over_once_a_run_left_after_it() {
    let dir = TestDir::at("unattended-lost-ahead");
    let path = dir.join("runs.json");
    let ahead = clock(1000 * DAY, HOUR);

    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(&path, "{").unwrap();
    assert_eq!(
        Runs::open(&path, ahead).refusal(false, ahead),
        Some(DAY_FULL)
    );

    // The clock was ahead as it was lost.
    let runs = Runs::open(&path, clock(10 * DAY, 2 * HOUR));
    let next = clock(11 * DAY, 26 * HOUR);

    assert_eq!(
        runs.refusal(false, clock(10 * DAY, 2 * HOUR)),
        Some(DAY_FULL)
    );
    runs.leaves(run(), "dev1", next).unwrap();
    assert_eq!(Runs::open(&path, next).refusal(false, next), None);
}

#[test]
fn whole_runs_of_earlier_days_go_for_the_changes_of_later_ones() {
    let dir = TestDir::at("unattended-changes");
    let path = dir.join("runs.json");
    let change = |nth: usize| Change {
        path: format!("{nth}.txt"),
        runs_later: false,
    };
    // As many changes as are kept of all runs together, less one, a run a day.
    let kept: Vec<Value> = (1..=25)
        .map(|day| {
            let count = runs::MAX_CHANGES - usize::from(day == 25);
            let mut run = serde_json::to_value(Run {
                call_id: format!("c{day}"),
                changes: (0..count).map(change).collect(),
                ..run()
            })
            .unwrap();

            run["at"] = json!(day * DAY);
            run
        })
        .collect();

    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        &path,
        json!({ "deviceId": "dev1", "runs": kept }).to_string(),
    )
    .unwrap();

    let now = clock(25 * DAY + HOUR, HOUR);
    let runs = Runs::open(&path, now);

    runs.changes("c25", change(runs::MAX_CHANGES - 1), now)
        .unwrap();
    assert!(runs.may_have("c1", now));

    // One more of a run of today: the oldest goes whole, since without its list it would say that it changed nothing.
    let next = Run {
        call_id: "c26".into(),
        ..run()
    };

    runs.leaves(next, "dev1", now).unwrap();
    runs.changes("c26", change(0), now).unwrap();
    assert!(!runs.may_have("c1", now));
    assert!(runs.may_have("c2", now));
    assert!(runs.changes("c1", change(0), now).is_err());
}

#[test]
fn what_a_run_left_is_told_in_numbers_and_a_file_counts_once() {
    let world = world("unattended-counts");
    let id = world.switch_on("claude");
    let change = |path: &str, runs_later: bool| Change {
        path: path.into(),
        runs_later,
    };

    assert_eq!(world.leaves("claude", "native", &origin(&id)), None);

    let call_id = world.runs()[0].call_id.clone();
    let counts = || world.state.unattended_counts(&call_id).unwrap();

    assert_eq!((counts().changed, counts().run_later), (0, 0));

    for (path, runs_later) in [("a.txt", false), ("a.txt", true), ("package.json", true)] {
        world
            .state
            .unattended_runs
            .changes(&call_id, change(path, runs_later), Clock::read())
            .unwrap();
    }

    assert_eq!((counts().changed, counts().run_later), (2, 2));
    assert_eq!((counts().places_left, counts().places_taken), (10, 0));
    // One whose prompt never left has nothing to tell.
    assert_eq!(world.state.unattended_counts("other"), None);
}

#[test]
fn a_damaged_record_counts_as_a_full_day_once_and_goes() {
    let dir = TestDir::at("unattended-damaged");
    let path = dir.join("runs.json");
    let aside = dir.join("runs.json.damaged");

    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(&path, "{").unwrap();

    let first = clock(DAY, HOUR);

    assert_eq!(
        Runs::open(&path, first).refusal(false, first),
        Some(DAY_FULL)
    );
    // It can hold what the person's schedules are called.
    assert!(!aside.exists());

    // The next start of the app does not begin the day again.
    let runs = Runs::open(&path, clock(DAY + 23 * HOUR, 0));

    assert_eq!(
        runs.refusal(false, clock(DAY + 23 * HOUR, 0)),
        Some(DAY_FULL)
    );
    assert_eq!(runs.refusal(false, clock(2 * DAY, HOUR)), None);
    runs.leaves(run(), "dev1", clock(2 * DAY, HOUR)).unwrap();

    // One that could not be taken away goes with the next look at the file, or with the runs.
    std::fs::write(&aside, "{").unwrap();

    let runs = Runs::open(&path, clock(2 * DAY, HOUR));

    assert!(!aside.exists());
    std::fs::write(&aside, "{").unwrap();
    runs.clear();
    assert!(!aside.exists());
}

#[test]
fn a_record_that_cannot_be_read_yet_lets_nothing_leave_and_is_kept() {
    let dir = TestDir::at("unattended-unread");
    let path = dir.join("runs.json");
    let now = clock(DAY, HOUR);

    // A folder in its place cannot be read as a file on any system.
    std::fs::create_dir_all(&path).unwrap();

    let runs = Runs::open(&path, now);

    assert_eq!(runs.refusal(false, now), Some(NOT_RECORDED));
    assert!(runs.leaves(run(), "dev1", now).is_err());
    std::fs::remove_dir(&path).unwrap();
    assert_eq!(runs.refusal(false, now), None);
    runs.leaves(run(), "dev1", now).unwrap();
}
