use std::process::Command;

use super::*;
use crate::acp::{folder_id, AcpUpdate};
use crate::acp_call::ALREADY_SENT;
use crate::acp_worktree::{AcpWorktree, FolderFeatures};
use crate::engine::{Event, SettingsUpdate};
use crate::envelope::{self, CallOrigin, Domain, OriginKind, RunSource};
use crate::store::{self, Pairing, Settings};
use crate::test_dir::TestDir;
use crate::unattended::runs::MAX_CHANGES;

thread_local! {
    static BEFORE_LAST_LOOK: std::cell::Cell<Option<fn(&DeviceState)>> =
        const { std::cell::Cell::new(None) };
}

/// Runs once what a test set for the moment between the record and the answer.
pub(super) fn run_before_last_look(state: &DeviceState) {
    if let Some(end) = BEFORE_LAST_LOOK.take() {
        end(state);
    }
}

const CLAUDE_CODE: &str = "@agentclientprotocol/claude-agent-acp";
const SESSION: &str = "s1";
const WORKTREE: &str = "0a1b2c3d";

fn git(folder: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args(args)
        .current_dir(folder)
        // Not the settings of whoever runs the test.
        .env("GIT_CONFIG_GLOBAL", folder.join("no-such-file"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();

    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    String::from_utf8(output.stdout).unwrap()
}

struct World {
    call_id: String,
    dir: TestDir,
    root: PathBuf,
    state: DeviceState,
    switch_id: String,
}

/// A paired computer whose agent has a worktree of its own in a real repository and may change files there, before the agent starts.
fn world(name: &str) -> World {
    crate::store::test_keychain::install();
    #[cfg(unix)]
    crate::login_path::test_shell::use_fake_login_shell();

    let dir = TestDir::at(&format!("grants-{name}"));
    let repository = dir.join("project");

    std::fs::create_dir_all(repository.join("src")).unwrap();
    std::fs::write(repository.join("src/a.txt"), "one\n").unwrap();
    std::fs::write(repository.join(".gitignore"), "/dist\n").unwrap();
    git(&repository, &["init", "-q"]);
    git(&repository, &["add", "."]);
    git(
        &repository,
        &[
            "-c",
            "user.name=a",
            "-c",
            "user.email=a@example.com",
            "commit",
            "-qm",
            "a",
        ],
    );
    git(&repository, &["worktree", "add", "-q", "../worktree"]);
    store::save(
        &dir.join("device.json"),
        &Settings {
            pairing: Some(Pairing {
                account_label: "me".into(),
                device_id: format!("dev-grants-{name}"),
                secret: "a".repeat(64),
            }),
            ..Default::default()
        },
    )
    .unwrap();

    let state = DeviceState::new(&dir, Box::new(|_: Event| {}));
    let folder = text(&repository.canonicalize().unwrap());
    let root = dir.join("worktree").canonicalize().unwrap();

    state
        .acp_update(AcpUpdate::SaveAgent {
            args: Vec::new(),
            command: "agent".into(),
            key: "claude".into(),
            label: "Claude".into(),
        })
        .unwrap();
    state
        .acp_update(AcpUpdate::Grant {
            agent_key: "claude".into(),
            folder: folder.clone(),
        })
        .unwrap();

    let folder_id = folder_id(&folder);

    state
        .change_settings(|settings| {
            settings.folder_features.insert(
                folder_id.clone(),
                FolderFeatures {
                    worktrees: true,
                    ..Default::default()
                },
            );
            settings.acp_worktrees.push(AcpWorktree {
                branch: "worktree".into(),
                container_dev: "0".into(),
                container_ino: "0".into(),
                created_at: 1,
                folder_id: folder_id.clone(),
                id: WORKTREE.into(),
                path: text(&root),
                removing: false,
                run_id: None,
                thread_id: "t1".into(),
                unattended: None,
                work: None,
            });

            Ok(())
        })
        .unwrap();

    let mut world = World {
        call_id: "call-1".into(),
        dir,
        root,
        state,
        switch_id: String::new(),
    };

    world.set(json!({ "allowed": true })).unwrap();
    world
        .set(json!({ "agentName": CLAUDE_CODE, "allowed": true, "rules": { "changeFiles": true } }))
        .unwrap();
    world.switch_id = world.consent().starts_unattended.unwrap();
    world.announce(Some(WORKTREE));
    world.starts("start-1");
    world.state.unattended_grants.prompt_came(SESSION, "call-1");

    world
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

impl World {
    fn folder_id(&self) -> String {
        self.consent().folder_id
    }

    fn consent(&self) -> AcpConsent {
        self.state.settings().acp_consents.remove(0)
    }

    fn set(&self, change: Value) -> Result<(), String> {
        let mut unattended = json!({ "agentKey": "claude", "folderId": self.folder_id() });

        unattended
            .as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());

        self.state
            .settings_update(
                serde_json::from_value::<SettingsUpdate>(json!({
                    "expectPairingEpoch": self.state.pairing_epoch(), "unattended": unattended,
                }))
                .unwrap(),
            )
            .map(|_| ())
    }

    /// What `acp_prepare` does for a verified start.
    fn announce(&self, worktree_id: Option<&str>) {
        self.state.acp_sessions.expect(
            self.state.acp_sessions.generation(),
            SESSION,
            SessionIdentity {
                agent_key: "claude".into(),
                device_id: "dev".into(),
                folder_id: self.folder_id(),
                worktree_id: worktree_id.map(str::to_owned),
            },
        );
    }

    /// A verified start of a run names the session, as [`Self::announce`] did.
    fn starts(&self, call_id: &str) {
        let is_open = self.state.acp_sessions.get(SESSION).is_some();

        self.state
            .unattended_grants
            .announced(SESSION, Some((call_id, &self.switch_id)), is_open);
    }

    fn hand_git(&self, call_id: Option<&str>) {
        self.state.unattended_git(
            SESSION,
            call_id,
            &GitOutput {
                config: &git(
                    &self.root,
                    &["config", "--list", "--show-scope", "--show-origin", "-z"],
                ),
                folders: &git(
                    &self.root,
                    &[
                        "rev-parse",
                        "--path-format=absolute",
                        "--show-toplevel",
                        "--git-common-dir",
                    ],
                ),
                index: &git(&self.root, &["ls-files", "-v", "-s", "-z"]),
            },
        );
    }

    fn origin(&self, kind: OriginKind) -> CallOrigin {
        let is_run = kind == OriginKind::Unattended;

        CallOrigin {
            kind,
            leave_by: is_run.then(|| now_ms() + 60_000),
            name: "Nightly".into(),
            source: is_run.then_some(RunSource::Schedule),
            starts_chat: true,
            switch_id: self.switch_id.clone(),
        }
    }

    fn prompt_leaves(&self, origin: &CallOrigin) -> Option<&'static str> {
        self.prompt_leaves_as(origin, true)
    }

    fn prompt_leaves_as(&self, origin: &CallOrigin, is_first: bool) -> Option<&'static str> {
        self.state.unattended_deadlines.received(
            &self.call_id,
            now_ms() + 60_000,
            now_ms(),
            Clock::read(),
        );
        self.state.origin_prompt_leaves(
            &OriginSession {
                agent_key: "claude",
                agent_name: CLAUDE_CODE,
                call_id: &self.call_id,
                folder: &text(&self.root),
                is_first,
                native_session_id: "native",
                session_id: SESSION,
            },
            origin,
        )
    }

    /// All a run goes through until its prompt left.
    fn run(&self) {
        self.hand_git(None);
        assert!(self.state.acp_session_opened(SESSION));
        self.hand_git(Some(&self.call_id));
        assert_eq!(
            self.prompt_leaves(&self.origin(OriginKind::Unattended)),
            None
        );
    }

    /// A request to write a file, as Claude Code sends it.
    fn asks(&self, relative: &str) -> Value {
        let path = relative
            .split('/')
            .fold(self.root.clone(), |path, name| path.join(name));

        self.asks_at(&crate::winpath::plain(&path).display().to_string())
    }

    fn asks_at(&self, path: &str) -> Value {
        json!({
            "options": [
                { "kind": "allow_once", "name": "Yes", "optionId": "allow-once" },
                { "kind": "allow_always", "name": "Yes, allow all edits during this session", "optionId": "allow-with-updates" },
                { "kind": "reject_once", "name": "No", "optionId": "reject" },
            ],
            "sessionId": "native",
            "toolCall": {
                "content": [{ "newText": "x", "oldText": null, "path": path, "type": "diff" }], "kind": "edit", "locations": [{ "path": path }], "name": "Write",
                "rawInput": { "content": "x", "file_path": path }, "status": "pending", "title": "Write", "toolCallId": "toolu_1",
            },
        })
    }

    fn allows(&self, relative: &str) -> Option<Allowed> {
        self.state
            .unattended_allows(SESSION, &self.call_id, &self.asks(relative))
    }

    fn log(&self) -> String {
        self.state.audit_tail().join("\n")
    }

    fn recorded(&self) -> Vec<Change> {
        let record: Value = serde_json::from_slice(
            &std::fs::read(self.dir.join("acp-unattended-runs.json")).unwrap(),
        )
        .unwrap();

        serde_json::from_value(
            record["runs"][0]
                .get("changes")
                .cloned()
                .unwrap_or_else(|| json!([])),
        )
        .unwrap()
    }
}

fn change(path: &str, runs_later: bool) -> Change {
    Change {
        path: path.into(),
        runs_later,
    }
}

#[test]
fn no_rule_answers_in_a_run_that_brings_what_others_wrote() {
    let mut world = world("others");

    world
        .set(json!({ "allowed": true, "fromOthers": true }))
        .unwrap();
    // Even one whose start and prompt all name the switch of the rules.
    for switch_id in [
        world.consent().starts_from_others.unwrap(),
        world.switch_id.clone(),
    ] {
        world.switch_id = switch_id;
        world.starts("start-2");
        world.state.unattended_grants.prompt_came(SESSION, "call-1");
        world.hand_git(None);
        world.state.acp_session_opened(SESSION);
        world.hand_git(Some(&world.call_id));

        let origin = CallOrigin {
            source: Some(RunSource::Webhook),
            ..world.origin(OriginKind::Unattended)
        };

        world.prompt_leaves(&origin);
        world.state.unattended_grant(
            &OriginSession {
                agent_key: "claude",
                agent_name: CLAUDE_CODE,
                call_id: &world.call_id,
                folder: &text(&world.root),
                is_first: true,
                native_session_id: "native",
                session_id: SESSION,
            },
            &origin,
        );
        assert_eq!(world.allows("src/a.txt"), None);
    }

    assert!(world
        .log()
        .contains("no rule answers in a run that brings what others wrote"));
}

#[test]
fn a_change_is_allowed_once_it_is_in_the_record_and_the_log_names_the_file() {
    let world = world("allows");

    world.run();
    assert_eq!(
        world.allows("src/new.txt"),
        Some(Allowed {
            change: change("src/new.txt", false),
            option_id: "allow-once".into(),
        })
    );
    assert_eq!(
        world.allows("package.json").unwrap().change,
        change("package.json", true)
    );
    // The same file again is one entry.
    assert!(world.allows("src/new.txt").is_some());
    assert_eq!(
        world.recorded(),
        [change("src/new.txt", false), change("package.json", true)]
    );

    let log = world.log();

    assert!(log.contains("allowed by your rule"));
    assert!(log.contains("package.json"));
}

#[test]
fn what_is_outside_kept_out_ignored_or_a_command_waits_and_is_not_recorded() {
    let world = world("waits");
    let command = json!({
        "options": world.asks("a")["options"],
        "sessionId": "native",
        "toolCall": {
            "content": [], "kind": "execute", "name": "Bash", "rawInput": { "command": "ls" }, "status": "pending", "title": "ls", "toolCallId": "toolu_1",
        },
    });

    world.run();

    // The decision log says of each why no rule answered, and names no file.
    for (relative, why) in [
        (".git", "acts by itself"),
        (".git/config", "acts by itself"),
        (".github/x.yml", "acts by itself"),
        ("dist/a.js", "git would not show you"),
        ("CLAUDE.md", "acts by itself"),
    ] {
        assert_eq!(world.allows(relative), None, "{relative}");

        let last = world.state.audit_tail().remove(0);

        assert!(last.contains("no rule answered: "), "{last}");
        assert!(last.contains(why), "{last}");
        assert!(!last.contains(relative), "{last}");
    }

    let outside = crate::winpath::plain(&world.dir.join("project").join("a.txt"))
        .display()
        .to_string();

    for params in [world.asks_at(&outside), command, json!({})] {
        assert_eq!(
            world
                .state
                .unattended_allows(SESSION, &world.call_id, &params),
            None
        );
    }

    assert!(world.recorded().is_empty());
}

#[test]
fn a_grant_ends_with_its_turn_and_is_never_opened_twice() {
    type End = fn(&World);

    let ends: [(&str, End); 6] = [
        // The end of a turn, a Stop and the end of the session all have the waiting requests cancelled.
        ("cancelled", |world| {
            world.state.acp_permission_cancel_session(SESSION);
        }),
        ("closed", |world| world.state.acp_session_closed(SESSION)),
        ("typed-into", |world| {
            world.state.unattended_rules_end(SESSION);
        }),
        ("rule-off", |world| {
            world
                .set(json!({ "allowed": true, "rules": { "changeFiles": false } }))
                .unwrap();
        }),
        ("switched-off", |world| {
            world.set(json!({ "allowed": false })).unwrap();
        }),
        ("unpaired", |world| {
            world
                .state
                .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
                .unwrap();
        }),
    ];

    for (name, end) in ends {
        let world = world(name);

        world.run();
        assert!(world.allows("src/new.txt").is_some(), "{name}");
        end(&world);
        assert_eq!(world.allows("src/new.txt"), None, "{name}");
    }

    let world = world("twice");

    world.run();
    world.state.acp_permission_cancel_session(SESSION);
    // Neither the call that had it, nor another nobody made ready, opens it again.
    world.hand_git(Some(&world.call_id));
    assert_eq!(
        world.prompt_leaves(&world.origin(OriginKind::Unattended)),
        Some(ALREADY_SENT)
    );
    assert_eq!(world.allows("src/new.txt"), None);
}

#[test]
fn a_switch_that_went_off_and_on_again_is_not_the_one_the_run_was_started_under() {
    let world = world("off-and-on");

    world.run();
    world.set(json!({ "allowed": false })).unwrap();
    assert!(!world.consent().unattended_rules.any());
    world.set(json!({ "allowed": true })).unwrap();
    world
        .set(json!({ "agentName": CLAUDE_CODE, "allowed": true, "rules": { "changeFiles": true } }))
        .unwrap();
    assert_eq!(world.allows("src/new.txt"), None);
}

#[test]
fn only_the_turn_of_a_run_has_a_grant() {
    // A key's prompt, made ready in every other way.
    let world = world("key");

    world
        .state
        .change_settings(|settings| {
            settings.key_starts = Some(world.switch_id.clone());

            Ok(())
        })
        .unwrap();
    world.hand_git(None);
    assert!(world.state.acp_session_opened(SESSION));
    world.hand_git(Some(&world.call_id));
    assert_eq!(world.prompt_leaves(&world.origin(OriginKind::ApiKey)), None);
    assert_eq!(world.allows("src/new.txt"), None);

    // A request that names another call than the one whose turn it is.
    let world = self::world("other-call");

    world.run();
    assert_eq!(
        world
            .state
            .unattended_allows(SESSION, "call-2", &world.asks("src/new.txt")),
        None
    );
}

/// The core reads it from the signed calls themselves.
#[test]
fn a_session_is_a_runs_own_when_its_signed_start_makes_the_chat_and_loads_nothing() {
    type Edit = fn(&mut Value);

    fn typed(envelope: &mut Value) {
        envelope["v"] = json!(1);
        envelope.as_object_mut().unwrap().remove("origin");
    }

    let world = world("signed");
    let call = |tool: &str, call_id: &str, session: &str, change: fn(&mut Value)| {
        let mut envelope = json!({
            "v": 2, "kind": "call", "callId": call_id, "deviceId": "dev-grants-signed", "tool": tool, "threadId": "t1", "threadTitle": "T", "taintedBy": [],
            "input": {
                "sessionId": session, "threadId": "t1", "turnId": "turn1", "text": "go", "agentKey": "claude", "folderId": world.folder_id(),
            },
            "origin": {
                "kind": "unattended", "name": "Nightly", "switchId": world.switch_id, "startsChat": true, "source": "schedule", "leaveBy": now_ms() + 60_000,
            },
            "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": call_id,
        });

        change(&mut envelope);

        let signed = envelope::sign_value(&"a".repeat(64), Domain::Call, &envelope);

        assert_eq!(world.state.acp_prepare(&signed).unwrap().refusal, None);
    };
    let known = |session: &str| {
        let by_session = world.state.unattended_grants.by_session.lock().unwrap();

        by_session
            .get(session)
            .map(|known| (known.start.0.clone(), known.first_prompt.clone()))
    };

    call("acp_start", "start-a", "a", |_| {});
    assert_eq!(known("a"), Some(("start-a".into(), None)));
    call("acp_send", "send-a", "a", |_| {});
    // One the person typed on another device comes second, and first in a chat of its own.
    call("acp_send", "send-b", "a", typed);
    assert_eq!(known("a"), Some(("start-a".into(), Some("send-a".into()))));

    let others: [(&str, Edit); 5] = [
        ("typed", typed),
        ("chat-is-there", |envelope| {
            envelope["origin"]["startsChat"] = json!(false);
        }),
        ("loads", |envelope| {
            envelope["input"]["nativeSessionId"] = json!("native-1");
        }),
        ("resumes", |envelope| {
            envelope["input"]["nativeSessionId"] = json!("native-1");
            envelope["input"]["resumed"] = json!(true);
        }),
        ("forks", |envelope| {
            envelope["input"]["forkSessionId"] = json!("native-1");
        }),
    ];

    for (name, change) in others {
        call("acp_start", name, name, change);
        assert_eq!(known(name), None, "{name}");
    }
}

/// What an earlier turn left at work asks in the next one, and nothing it sends says so.
#[test]
fn only_the_first_message_of_a_chat_a_run_began_has_a_grant() {
    type Before = fn(&mut World);

    let cases: [(&str, bool, Before); 6] = [
        // The person typed one in the app's own window: the core hears of that from the desktop alone.
        ("typed-here", false, |_| {}),
        // One came from the site, or another run's.
        ("second-message", true, |world| {
            world.call_id = "call-2".into();
        }),
        // The chat's start was no run's, or loads or forks a session.
        ("other-start", true, |world| {
            world
                .state
                .unattended_grants
                .announced(SESSION, None, false);
        }),
        ("another-start", true, |world| world.starts("start-2")),
        // Told only once the agent was there.
        ("late-start", true, |world| {
            world.state.unattended_grants.forget(SESSION);
            assert!(world.state.acp_session_opened(SESSION));
            world.starts("start-1");
        }),
        // Started under a switch that is not the one the message came under.
        ("other-switch", true, |world| {
            world.state.unattended_grants.forget(SESSION);
            world
                .state
                .unattended_grants
                .announced(SESSION, Some(("start-1", "earlier")), false);
            world.state.unattended_grants.prompt_came(SESSION, "call-1");
        }),
    ];

    for (name, is_first, before) in cases {
        let mut world = world(name);

        before(&mut world);
        world.hand_git(None);
        assert!(world.state.acp_session_opened(SESSION));
        world.hand_git(Some(&world.call_id));
        assert_eq!(
            world.prompt_leaves_as(&world.origin(OriginKind::Unattended), is_first),
            None
        );
        assert_eq!(world.allows("src/new.txt"), None, "{name}");
        assert!(world.log().contains("no rule answered: "), "{name}");
    }

    // The same calls delivered again change nothing.
    let world = world("delivered-again");

    world.run();
    world.starts("start-1");
    world.state.unattended_grants.prompt_came(SESSION, "call-1");
    assert!(world.allows("src/new.txt").is_some());

    // And a second run in the same session gets none, though all is read for it.
    let mut world = world;

    world.state.unattended_rules_end(SESSION);
    world.call_id = "call-2".into();
    world.hand_git(Some("call-2"));
    assert_eq!(
        world.prompt_leaves(&world.origin(OriginKind::Unattended)),
        None
    );
    assert_eq!(world.allows("src/new.txt"), None);
}

#[test]
fn a_rule_that_was_cleared_and_ticked_again_is_for_the_next_run() {
    let world = world("cleared-and-ticked");
    let ruled = |is_on: bool| {
        world
            .set(json!({ "agentName": CLAUDE_CODE, "allowed": true, "rules": { "changeFiles": is_on } }))
            .unwrap();
    };

    world.run();
    // Another change of the settings takes nothing.
    ruled(true);
    assert!(world.allows("src/new.txt").is_some());
    ruled(false);
    ruled(true);
    assert_eq!(world.allows("src/new.txt"), None);
}

/// The last word before the yes goes out, on the thread the settings are changed on.
#[test]
fn a_grant_stands_for_its_own_call_until_something_takes_it() {
    let world = world("stands");
    let stands = |call_id: &str| world.state.unattended_grant_stands(SESSION, call_id);

    assert!(!stands("call-1"));
    world.run();
    assert!(stands("call-1"));
    assert!(!stands("call-2"));
    // The yes is judged, and on its way.
    assert!(world.allows("src/new.txt").is_some());
    world
        .set(json!({ "allowed": true, "rules": { "changeFiles": false } }))
        .unwrap();
    assert!(!stands("call-1"));
}

#[cfg(unix)]
#[test]
fn the_persons_git_is_named_where_a_rule_is_on_and_a_run_began_the_session() {
    let world = world("git-path");

    assert!(world.state.unattended_git_path(SESSION).is_some());
    assert_eq!(world.state.unattended_git_path("another"), None);
    world
        .set(json!({ "allowed": true, "rules": { "changeFiles": false } }))
        .unwrap();
    assert_eq!(world.state.unattended_git_path(SESSION), None);
}

/// Whatever ends while the file is looked at and written down keeps the yes back.
#[test]
fn all_a_yes_rests_on_is_asked_for_again_after_the_record_was_written() {
    type End = fn(&DeviceState);

    let ends: [(&str, End); 4] = [
        ("ends-with-turn", |state| {
            state.unattended_rules_end(SESSION)
        }),
        ("ends-with-session", |state| {
            state.acp_session_closed(SESSION)
        }),
        ("ends-with-switch", |state| {
            change_consent(state, AcpConsent::end_unattended);
        }),
        // Ticked again at once: the grant is gone all the same.
        ("ends-with-rule", |state| {
            change_consent(state, |consent| {
                consent.unattended_rules = Rules::default();
            });
            change_consent(state, |consent| {
                consent.unattended_rules.change_files = true
            });
        }),
    ];

    for (name, end) in ends {
        let world = world(name);

        world.run();
        BEFORE_LAST_LOOK.set(Some(end));
        assert_eq!(world.allows("src/new.txt"), None, "{name}");
        assert_eq!(world.recorded(), [change("src/new.txt", false)], "{name}");
        assert!(BEFORE_LAST_LOOK.take().is_none(), "{name}");
    }
}

fn change_consent(state: &DeviceState, change: fn(&mut AcpConsent)) {
    state
        .change_settings(|settings| {
            change(&mut settings.acp_consents[0]);

            Ok(())
        })
        .unwrap();
}

#[test]
fn there_is_no_grant_without_a_worktree_or_without_what_git_said_before_the_agent_started() {
    // In the approved folder itself.
    let world = world("no-worktree");

    world.announce(None);
    assert!(!world.state.unattended_reads_git(SESSION));
    world.run();
    assert_eq!(world.allows("src/new.txt"), None);

    // Read only once the agent was there.
    let world = self::world("read-late");

    assert!(world.state.unattended_reads_git(SESSION));
    assert!(world.state.acp_session_opened(SESSION));
    world.hand_git(None);
    world.hand_git(Some(&world.call_id));
    assert_eq!(
        world.prompt_leaves(&world.origin(OriginKind::Unattended)),
        None
    );
    assert_eq!(world.allows("src/new.txt"), None);

    // Not read again before the prompt, or read for another.
    for (name, call_id) in [("read-once", None), ("read-for-another", Some("call-2"))] {
        let world = self::world(name);

        world.hand_git(None);
        assert!(world.state.acp_session_opened(SESSION));

        if call_id.is_some() {
            world.hand_git(call_id);
        }

        assert_eq!(
            world.prompt_leaves(&world.origin(OriginKind::Unattended)),
            None
        );
        assert_eq!(world.allows("src/new.txt"), None, "{name}");
    }
}

#[test]
fn a_program_git_was_told_of_at_any_time_before_the_prompt_makes_every_change_wait() {
    let hook = ["config", "hook.lint.command", "x"];

    // Before the agent started, and put away since; and only while it started.
    for is_first in [true, false] {
        let world = world(if is_first {
            "hook-before"
        } else {
            "hook-since"
        });

        if is_first {
            git(&world.root, &hook);
        }

        world.hand_git(None);
        assert!(world.state.acp_session_opened(SESSION));

        if is_first {
            git(&world.root, &["config", "--unset", "hook.lint.command"]);
        } else {
            git(&world.root, &hook);
        }

        world.hand_git(Some(&world.call_id));
        assert_eq!(
            world.prompt_leaves(&world.origin(OriginKind::Unattended)),
            None
        );
        assert_eq!(world.allows("src/new.txt"), None);
    }
}

#[test]
fn what_cannot_be_recorded_is_not_allowed() {
    let world = world("unrecorded");

    world.run();

    for nth in 0..MAX_CHANGES {
        world
            .state
            .unattended_runs
            .changes(
                &world.call_id,
                change(&format!("src/{nth}.txt"), false),
                Clock::read(),
            )
            .unwrap();
    }

    assert_eq!(world.allows("src/new.txt"), None);
    // One it has already is no more to write down.
    assert!(world.allows("src/1.txt").is_some());

    let world = self::world("unwritable");

    world.run();

    let record = world.dir.join("acp-unattended-runs.json");

    // A folder in its place cannot be replaced by a file.
    std::fs::remove_file(&record).unwrap();
    std::fs::create_dir_all(record.join("x")).unwrap();
    assert_eq!(world.allows("src/new.txt"), None);
}

#[test]
fn a_rule_is_ticked_under_the_switch_alone_and_only_where_an_agent_can_have_it() {
    let world = world("ticked");
    let ruled_as = |name: Option<&str>, rules: Value| {
        world.set(json!({ "agentName": name, "allowed": true, "rules": rules }))
    };
    let ruled = |rules: Value| ruled_as(Some(CLAUDE_CODE), rules);

    // For the very reason the window shows.
    for (rule, reason) in [
        ("runCommands", "outside Neore's sandbox"),
        ("readPullRequest", "which run such a call belongs to"),
    ] {
        assert!(ruled(json!({ rule: true })).unwrap_err().contains(reason));
    }

    ruled(json!({})).unwrap();

    for (name, reason) in [
        (Some("@agentclientprotocol/codex-acp"), "Codex names"),
        (Some("another"), "does not know"),
        (None, "Check version"),
    ] {
        let refused = ruled_as(name, json!({ "changeFiles": true })).unwrap_err();

        assert!(refused.contains(reason), "{refused}");
    }

    ruled(json!({ "changeFiles": true })).unwrap();
    // One that is on stays, whoever the agent says it is now, and can always be cleared.
    ruled_as(None, json!({ "changeFiles": true })).unwrap();
    assert!(world.consent().unattended_rules.change_files);
    assert_eq!(
        world.state.acp_view().consents[0].unattended_rules,
        Rules {
            change_files: true,
            ..Rules::default()
        }
    );

    world.set(json!({ "allowed": false })).unwrap();
    // It would switch starts on as well.
    assert!(ruled(json!({ "changeFiles": true })).is_err());
    assert_eq!(world.consent().starts_unattended, None);

    // The approval takes it along.
    world.set(json!({ "allowed": true })).unwrap();
    ruled(json!({ "changeFiles": true })).unwrap();

    let folder_id = world.folder_id();

    world
        .state
        .acp_update(AcpUpdate::Revoke {
            agent_key: "claude".into(),
            folder_id,
        })
        .unwrap();
    world
        .state
        .acp_update(AcpUpdate::Grant {
            agent_key: "claude".into(),
            folder: text(&world.dir.join("project")),
        })
        .unwrap();
    assert!(!world.consent().unattended_rules.any());
}

#[test]
fn each_rule_says_why_an_agent_cannot_have_it() {
    let world = world("reasons");
    let of = |name: Option<&str>| world.state.unattended_rules_of("claude", name);

    assert_eq!(of(Some(CLAUDE_CODE)).change_files, None);
    assert!(of(Some("@agentclientprotocol/codex-acp"))
        .change_files
        .unwrap()
        .contains("Codex"));
    assert!(of(Some("another")).change_files.is_some());
    assert!(of(None).change_files.unwrap().contains("Check version"));

    for name in [Some(CLAUDE_CODE), Some("another"), None] {
        assert!(of(name).run_commands.is_some());
        assert!(of(name).read_pull_request.is_some());
    }
}
