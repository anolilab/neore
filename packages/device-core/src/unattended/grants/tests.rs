use std::process::Command;

use super::*;
use crate::acp::{folder_id, AcpUpdate};
use crate::acp_call::ALREADY_SENT;
use crate::acp_worktree::{AcpWorktree, FolderFeatures};
use crate::engine::{Event, SettingsUpdate};
use crate::envelope::{CallOrigin, OriginKind, RunSource};
use crate::store::{self, Pairing, Settings};
use crate::test_dir::TestDir;
use crate::unattended::runs::MAX_CHANGES;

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
        .set(json!({ "allowed": true, "rules": { "changeFiles": true } }))
        .unwrap();
    world.switch_id = world.consent().starts_unattended.unwrap();
    world.announce(Some(WORKTREE));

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

    let log = world.state.audit_tail().join("\n");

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

    for relative in [
        ".git",
        ".git/config",
        ".github/x.yml",
        "dist/a.js",
        "CLAUDE.md",
    ] {
        assert_eq!(world.allows(relative), None, "{relative}");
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
        .set(json!({ "allowed": true, "rules": { "changeFiles": true } }))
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
    let ruled = |rules: Value| world.set(json!({ "allowed": true, "rules": rules }));

    assert!(ruled(json!({ "runCommands": true })).is_err());
    assert!(ruled(json!({ "readPullRequest": true })).is_err());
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
