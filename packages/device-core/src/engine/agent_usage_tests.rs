use std::path::PathBuf;

use serde_json::{json, Value};

use super::super::tests::paired_state_as;
use super::super::SettingsUpdate;
use super::*;
use crate::approval::Answer;
use crate::store;
use crate::test_dir::TestDir;
use crate::Event;

const PRICES: &str =
    r#"{ "data": [{ "id": "claude-a", "input_per_million": 10, "output_per_million": 50 }] }"#;
/// 2026-03-02T00:00:00Z.
const MONDAY: i64 = 1_772_409_600_000;

/// What `paired_state_as` pairs with.
fn secret() -> String {
    "0123456789abcdef".repeat(4)
}

fn other_secret() -> String {
    "fedcba9876543210".repeat(4)
}

fn update(state: &DeviceState, json: Value) -> Result<(), String> {
    let update: SettingsUpdate = serde_json::from_value(json).unwrap();

    state.settings_update(update).map(|_| ())
}

fn switch_on(state: &DeviceState) {
    let epoch = state.pairing_epoch();

    update(
        state,
        json!({ "agentUsage": true, "expectPairingEpoch": epoch }),
    )
    .unwrap();
}

fn owed(device: &str, source: Option<Source>) -> Owed {
    Owed {
        device_id: device.into(),
        source,
    }
}

/// Ticks Pi on, as the window does, or off.
fn tick_pi(state: &DeviceState, on: bool) -> Result<(), String> {
    tick(state, "pi", on)
}

fn tick(state: &DeviceState, source: &str, on: bool) -> Result<(), String> {
    let epoch = state.pairing_epoch();

    update(
        state,
        json!({ "agentUsageSources": { source: on }, "expectPairingEpoch": epoch }),
    )
}

/// [`days`] or [`clear`] about Pi alone.
fn of_pi(post: &str) -> String {
    let mut post: Value = serde_json::from_str(post).unwrap();

    post["agents"] = json!(["pi"]);
    post.to_string()
}

fn days(device: &str) -> String {
    json!({ "v": 1, "kind": "agent_usage", "op": "days", "deviceId": device, "issuedAt": 1, "timeZone": "UTC", "days": [{ "date": "2026-03-02", "rows": [] }] })
        .to_string()
}

fn clear(device: &str) -> String {
    json!({ "v": 1, "kind": "agent_usage", "op": "clear", "deviceId": device, "issuedAt": 1 })
        .to_string()
}

fn request() -> String {
    request_of("claude_codex")
}

fn request_of(source: &str) -> String {
    json!({ "days": [{ "from": MONDAY, "to": MONDAY + 86_400_000, "key": "2026-03-02" }], "neoreSessions": [], "prices": PRICES, "source": source }).to_string()
}

/// A folder with one answer of Claude Code on the day of [`request`].
fn logs(dir: &TestDir) -> Folders {
    let projects: PathBuf = dir.join("projects");
    let project = projects.join("a-private-project");

    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(
        project.join("a-private-session.jsonl"),
        format!(
            "{}\n",
            json!({ "type": "assistant", "timestamp": "2026-03-02T10:00:00Z", "sessionId": "a-private-session", "requestId": "req_1", "cwd": "/a/private/folder",
                "message": { "id": "msg_1", "model": "claude-a", "content": [{ "type": "text", "text": "a private answer" }],
                    "usage": { "input_tokens": 7, "output_tokens": 3 } } })
        ),
    )
    .unwrap();

    Folders {
        claude: vec![projects],
        ..Folders::default()
    }
}

/// Pairs `state` anew and says yes in the window.
fn pair(state: &DeviceState, device: &str, secret: &str) {
    std::thread::scope(|scope| {
        let pairing = scope.spawn(|| state.pair(device, secret, "me"));
        let prompt = loop {
            if let Some(prompt) = state.prompts.current() {
                break prompt;
            }

            std::thread::yield_now();
        };

        state.prompts.answer(prompt.id, Answer::Once).unwrap();
        assert_eq!(pairing.join().unwrap(), Ok(true));
    });
}

#[test]
fn while_it_is_off_no_log_is_looked_for_and_no_row_is_signed() {
    let (state, dir, _) = paired_state_as("usage-off", "dev-usage-off");
    let asked = AtomicBool::new(false);
    let read = || {
        state.agent_usage_read_in(&request(), |_| {
            asked.store(true, Ordering::Relaxed);
            logs(&dir)
        })
    };

    assert!(!state.settings_view().agent_usage);
    assert_eq!(read(), Err("off".into()));
    assert!(state.sign_agent_usage(&days("dev-usage-off")).is_err());

    switch_on(&state);
    update(&state, json!({ "agentUsage": false })).unwrap();

    assert_eq!(read(), Err("off".into()));
    assert!(state.sign_agent_usage(&days("dev-usage-off")).is_err());
    assert!(!asked.load(Ordering::Relaxed));
}

/// What the page asks for, of a window that ends in an hour.
fn windows() -> String {
    json!({ "claude": { "resetsAt": now_ms() + 3_600_000 }, "prices": PRICES }).to_string()
}

/// [`logs`] with its answer given now.
fn logs_of_now(dir: &TestDir) -> Folders {
    let folders = logs(dir);
    let file = dir.join("projects/a-private-project/a-private-session.jsonl");
    let text = std::fs::read_to_string(&file).unwrap();

    std::fs::write(
        &file,
        text.replace("\"2026-03-02T10:00:00Z\"", &now_ms().to_string()),
    )
    .unwrap();

    folders
}

#[test]
fn a_window_is_read_only_while_it_is_on_and_told_in_numbers_and_listed_models() {
    let (state, dir, _) = paired_state_as("usage-window", "dev-usage-window");
    let refused =
        |request: &str| state.agent_usage_windows_in(request, |_| panic!("a folder was asked for"));

    assert_eq!(refused(&windows()), Err("off".into()));
    switch_on(&state);
    assert_eq!(refused("{}"), Err("invalid".into()));
    assert_eq!(refused(r#"{ "prices": "" }"#), Err("no_prices".into()));

    let read = state
        .agent_usage_windows_in(&windows(), |_| logs_of_now(&dir))
        .unwrap();
    let answer: Value = serde_json::from_str(&read).unwrap();
    let window = answer["claude"].as_object().unwrap();

    assert_eq!(
        window["to"].as_u64().unwrap() - window["from"].as_u64().unwrap(),
        5 * 3_600_000
    );
    assert_eq!(
        window["models"],
        json!([{ "costMicrodollars": 220, "model": "claude-a", "tokens": 10 }])
    );
    assert_eq!(
        window.keys().collect::<Vec<_>>(),
        ["from", "models", "to", "unreadFiles", "unreadLines"]
    );
    assert_eq!(answer["codex"], Value::Null);

    // Switched off while it was read.
    let read = state.agent_usage_windows_in(&windows(), |_| {
        update(&state, json!({ "agentUsage": false })).unwrap();
        logs_of_now(&dir)
    });

    assert_eq!(read, Err("cancelled".into()));
}

#[test]
fn one_reading_waits_for_the_other_a_while() {
    /// Whoever is not woken waits this long, which is longer than the test looks.
    const PATIENCE: Duration = Duration::from_secs(600);
    const LOOKS: Duration = Duration::from_secs(20);

    let reading = Arc::new(Reading::default());
    // Gives its outcome once it stopped waiting; returns when it waits for sure.
    let wait = |nth: usize| {
        let (done, outcome) = std::sync::mpsc::channel();
        let waiter = Arc::clone(&reading);

        std::thread::spawn(move || done.send(waiter.begin(Source::Pi, PATIENCE).map(|_| ())));

        while reading.waited.load(Ordering::Relaxed) < nth {
            std::thread::yield_now();
        }

        outcome
    };
    let first = reading
        .begin(Source::ClaudeAndCodex, Duration::ZERO)
        .unwrap();

    assert_eq!(
        reading.begin(Source::Pi, Duration::ZERO).err(),
        Some("busy".into())
    );

    let waiting = wait(2);

    drop(Running(&reading));
    assert_eq!(waiting.recv_timeout(LOOKS), Ok(Ok(())));
    assert!(!first.load(Ordering::Relaxed));

    // The turn stays taken, so only the cancel can end the wait.
    let waiting = wait(3);

    reading.cancel();
    assert_eq!(waiting.recv_timeout(LOOKS), Ok(Err("cancelled".into())));
}

#[test]
fn it_is_switched_on_only_for_the_pairing_the_person_was_asked_under() {
    let (state, _dir, _) = paired_state_as("usage-switch", "dev-usage-switch");
    let epoch = state.pairing_epoch();

    assert!(update(&state, json!({ "agentUsage": true })).is_err());
    assert!(update(
        &state,
        json!({ "agentUsage": true, "expectPairingEpoch": epoch + 1 })
    )
    .is_err());
    assert_eq!(state.agent_usage_status().since, None);

    switch_on(&state);

    let since = state.agent_usage_status().since;

    assert!(since.is_some());
    // Pressed again, it is still the same switching on.
    switch_on(&state);
    assert_eq!(state.agent_usage_status().since, since);

    update(&state, json!({ "unpair": true })).unwrap();
    assert!(update(
        &state,
        json!({ "agentUsage": true, "expectPairingEpoch": state.pairing_epoch() })
    )
    .is_err());
}

#[test]
fn what_is_read_is_numbers_and_nothing_of_the_logs() {
    let (state, dir, _) = paired_state_as("usage-read", "dev-usage-read");

    switch_on(&state);

    let read = state
        .agent_usage_read_in(&request(), |_| logs(&dir))
        .unwrap();
    let answer: Value = serde_json::from_str(&read).unwrap();

    assert_eq!(answer["days"][0]["rows"][0]["input"], 7);
    assert_eq!(answer["unreadFiles"], 0);
    assert!(!read.contains("private"), "{read}");

    let post = json!({ "v": 1, "kind": "agent_usage", "op": "days", "deviceId": "dev-usage-read", "issuedAt": 1, "timeZone": "UTC", "days": answer["days"] })
        .to_string();

    assert_eq!(
        state.sign_agent_usage(&post).unwrap(),
        envelope::sign(&secret(), Domain::AgentUsage, &post)
    );
    // For another computer, or with a word of the log in it.
    assert!(state.sign_agent_usage(&days("dev-other")).is_err());
    assert!(state
        .sign_agent_usage(&post.replace("claude-a", "/a/private/folder"))
        .is_err());
}

#[test]
fn a_reading_ends_with_the_switch() {
    let (state, dir, _) = paired_state_as("usage-cancel", "dev-usage-cancel");
    let off = |state: &DeviceState| update(state, json!({ "agentUsage": false })).unwrap();

    switch_on(&state);

    // Switched off after the reading began and before it opened a file.
    let read = state.agent_usage_read_in(&request(), |_| {
        off(&state);
        logs(&dir)
    });

    assert_eq!(read, Err("cancelled".into()));

    // The next one starts afresh.
    switch_on(&state);
    state
        .agent_usage_settled("dev-usage-cancel", None, false)
        .unwrap();
    assert!(state
        .agent_usage_read_in(&request(), |_| logs(&dir))
        .is_ok());
}

#[test]
fn switching_off_owes_a_deletion_that_outlives_a_restart_and_ends_with_the_backends_word() {
    let (state, dir, _) = paired_state_as("usage-owed", "dev-usage-owed");
    let clear = clear("dev-usage-owed");

    switch_on(&state);
    assert!(state.sign_agent_usage(&clear).is_err());
    update(&state, json!({ "agentUsage": false })).unwrap();
    drop(state);

    let state = DeviceState::new(&dir, Box::new(|_| {}));

    assert_eq!(
        state.agent_usage_status().owed,
        [owed("dev-usage-owed", None)]
    );
    assert_eq!(
        state.sign_agent_usage(&clear).unwrap(),
        envelope::sign(&secret(), Domain::AgentUsage, &clear)
    );

    // Switched on again before the backend confirmed: rows sent now would go with the deletion.
    switch_on(&state);
    assert!(state.sign_agent_usage(&days("dev-usage-owed")).is_err());

    state
        .agent_usage_settled("dev-usage-owed", None, false)
        .unwrap();
    assert!(state.agent_usage_status().owed.is_empty());
    assert!(state.agent_usage_status().since.is_some());
    assert!(state.sign_agent_usage(&days("dev-usage-owed")).is_ok());
    assert!(state.sign_agent_usage(&clear).is_err());
}

#[test]
fn an_unpair_leaves_the_key_for_the_deletion_alone_and_takes_it_once_that_is_done() {
    let (state, dir, _) = paired_state_as("usage-unpair", "dev-usage-unpair");
    let clear = clear("dev-usage-unpair");

    switch_on(&state);
    update(&state, json!({ "unpair": true })).unwrap();
    assert_eq!(state.agent_usage_status().since, None);
    // The file names no secret, and the restarted app still has it.
    assert!(!std::fs::read_to_string(dir.join("device.json"))
        .unwrap()
        .contains(&secret()));
    drop(state);

    let state = DeviceState::new(&dir, Box::new(|_| {}));

    assert!(state.sign_agent_usage(&clear).is_ok());
    assert!(state.sign_agent_usage(&days("dev-usage-unpair")).is_err());
    assert!(state
        .sign_turn(r#"{"v":1,"kind":"turn","deviceId":"dev-usage-unpair","events":[]}"#)
        .is_err());

    // The backend's notice that this computer was removed holds for it too.
    let notice = r#"{"v":1,"kind":"removed","deviceId":"dev-usage-unpair","removedAt":1}"#;
    let signature = envelope::sign(&secret(), Domain::Removed, notice);

    assert!(state.removal_notice_holds("dev-usage-unpair", notice, &signature));

    state
        .agent_usage_settled("dev-usage-unpair", None, true)
        .unwrap();
    assert!(state.sign_agent_usage(&clear).is_err());
    drop(state);

    let stored = store::load(&dir.join("device.json"));

    assert!(stored.agent_usage_owed.is_empty());
    assert!(!store::test_keychain::holds("dev-usage-unpair"));
}

#[test]
fn a_pairing_switches_it_off_and_owes_what_the_last_one_sent() {
    let (state, _dir, _) = paired_state_as("usage-pair", "dev-usage-pair-1");

    switch_on(&state);
    pair(&state, "dev-usage-pair-2", &other_secret());

    let status = state.agent_usage_status();

    assert_eq!(
        (status.since, status.owed),
        (None, vec![owed("dev-usage-pair-1", None)])
    );
    assert_eq!(
        state.sign_agent_usage(&clear("dev-usage-pair-1")).unwrap(),
        envelope::sign(&secret(), Domain::AgentUsage, &clear("dev-usage-pair-1"))
    );

    // The new one can be switched on beside it.
    switch_on(&state);
    assert!(state.sign_agent_usage(&days("dev-usage-pair-2")).is_ok());

    // The same computer paired again: off as well, and what it owes is signed with the key that holds now.
    pair(&state, "dev-usage-pair-2", &secret());
    assert_eq!(state.agent_usage_status().since, None);
    assert_eq!(
        state.sign_agent_usage(&clear("dev-usage-pair-2")).unwrap(),
        envelope::sign(&secret(), Domain::AgentUsage, &clear("dev-usage-pair-2"))
    );
}

#[test]
fn a_removed_computer_is_switched_off_and_owes_nothing() {
    let (state, _dir, _) = paired_state_as("usage-removed", "dev-usage-removed");

    switch_on(&state);
    state
        .agent_usage_settled("dev-usage-removed", None, true)
        .unwrap();

    let status = state.agent_usage_status();

    assert_eq!((status.since, status.owed.len()), (None, 0));
}

#[test]
fn a_change_of_the_switch_is_told_to_the_window() {
    let (state, _dir, events) = paired_state_as("usage-event", "dev-usage-event");

    switch_on(&state);
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|event| matches!(event, Event::Changed)));
}

#[test]
fn a_request_that_is_not_one_is_refused_before_a_folder_is_opened() {
    let (state, _dir, _) = paired_state_as("usage-request", "dev-usage-request");
    let read = |request: Value| {
        state.agent_usage_read_in(&request.to_string(), |_| panic!("a folder was asked for"))
    };
    let day = |from: i64, to: i64, key: &str| json!({ "from": from, "to": to, "key": key });
    let of = |days: Value| json!({ "days": days, "neoreSessions": [], "prices": PRICES, "source": "claude_codex" });

    switch_on(&state);

    for wrong in [
        json!({}),
        of(json!([])),
        of(json!([day(2, 1, "2026-03-02")])),
        of(json!([day(0, 2, "2026-03-02"), day(1, 3, "2026-03-03")])),
        of(json!([day(0, 1, "/Users/me")])),
    ] {
        assert_eq!(read(wrong), Err("invalid".into()));
    }

    let mut without_prices = of(json!([day(0, 1, "2026-03-02")]));

    without_prices["prices"] = json!("<html>");
    assert_eq!(read(without_prices), Err("no_prices".into()));
}

#[test]
fn the_folders_are_the_apps_own_and_those_the_person_set_for_the_agents() {
    let here = |name: &str| std::env::temp_dir().join(name);
    let mut settings = Settings::default();
    let own = |name: &str| (name == "CODEX_HOME").then(|| here("own").into_os_string());

    settings.acp_env.0.insert(
        "CLAUDE_CONFIG_DIR".into(),
        here("all").to_string_lossy().into_owned(),
    );

    settings.acp_env.0.insert(
        "PI_CODING_AGENT_DIR".into(),
        here("pi").to_string_lossy().into_owned(),
    );

    let folders = agent_folders(&settings, own);

    assert!(folders.pi.contains(&here("pi").join("sessions")));

    assert!(folders.codex.contains(&here("own").join("sessions")));
    assert!(folders.claude.contains(&here("all").join("projects")));
}

const DAY_MS: u64 = 86_400_000;

/// A state whose switch went off now, and that time.
fn owing(name: &str) -> (DeviceState, TestDir, u64) {
    let (state, dir, _) = paired_state_as(name, &format!("dev-{name}"));

    switch_on(&state);
    update(&state, json!({ "agentUsage": false })).unwrap();

    let since = state.settings().agent_usage_owed[0].since;

    (state, dir, since)
}

#[test]
fn a_deletion_is_given_up_after_thirty_days_of_nothing_but_not_known_also_over_a_restart() {
    let (state, dir, off) = owing("usage-unknown");
    let device = "dev-usage-unknown";
    let answered = |state: &DeviceState, unknown, day: u64| {
        state
            .agent_usage_unsettled_at(device, None, unknown, off + day * DAY_MS)
            .unwrap()
    };

    // The first one is noted on day 1, and an answer of another kind on day 20 starts the count anew.
    assert!(!answered(&state, Some(true), 1));
    assert!(!answered(&state, Some(false), 20));
    assert!(!answered(&state, Some(true), 35));
    drop(state);

    let state = DeviceState::new(&dir, Box::new(|_| {}));

    // Being offline neither resets the count nor ends it.
    assert!(!answered(&state, None, 40));
    assert!(!answered(&state, Some(true), 64));
    assert!(!answered(&state, None, 90));
    assert!(state.sign_agent_usage(&clear(device)).is_ok());

    assert!(answered(&state, Some(true), 90));
    assert!(state.agent_usage_status().owed.is_empty());
    assert!(state.sign_agent_usage(&clear(device)).is_err());
    // Nothing is left to give up.
    assert!(!answered(&state, Some(true), 91));
}

#[test]
fn a_deletion_is_given_up_once_the_backend_has_dropped_the_rows_by_itself() {
    let (state, dir, off) = owing("usage-dropped");
    let device = "dev-usage-dropped";

    update(&state, json!({ "unpair": true })).unwrap();
    assert!(store::test_keychain::holds(device));

    for (unknown, day, given_up) in [
        (Some(false), 399, false),
        (None, 399, false),
        (None, 400, true),
    ] {
        assert_eq!(
            state.agent_usage_unsettled_at(device, None, unknown, off + day * DAY_MS),
            Ok(given_up)
        );
    }

    assert!(!store::test_keychain::holds(device));
    assert!(store::load(&dir.join("device.json"))
        .agent_usage_owed
        .is_empty());
}

#[test]
fn switching_on_and_off_again_does_not_start_the_limits_of_a_deletion_anew() {
    let (state, _dir, off) = owing("usage-toggled");

    state
        .agent_usage_unsettled_at("dev-usage-toggled", None, Some(true), off + DAY_MS)
        .unwrap();
    switch_on(&state);
    update(&state, json!({ "agentUsage": false })).unwrap();

    let owed = state.settings().agent_usage_owed;

    assert_eq!(owed.len(), 1);
    assert_eq!(
        (owed[0].since, owed[0].unknown_since),
        (off, Some(off + DAY_MS))
    );
}

/// [`logs`], and one answer of Pi on the same day.
fn logs_with_pi(dir: &TestDir) -> Folders {
    let sessions: PathBuf = dir.join("pi-sessions");

    std::fs::create_dir_all(&sessions).unwrap();
    std::fs::write(
        sessions.join("a_private.jsonl"),
        format!(
            "{}\n{}\n",
            json!({ "type": "session", "id": "private", "timestamp": "2026-03-02T09:00:00Z", "cwd": "/a/private/folder" }),
            json!({ "type": "message", "id": "e1", "timestamp": "2026-03-02T10:00:00Z",
                "message": { "role": "assistant", "model": "claude-a", "usage": { "input": 5, "output": 2 } } }),
        ),
    )
    .unwrap();

    Folders {
        pi: vec![sessions],
        ..logs(dir)
    }
}

fn sources(state: &DeviceState) -> Vec<Source> {
    state.agent_usage_status().sources.into_keys().collect()
}

#[test]
fn another_agent_is_off_until_it_is_ticked_also_where_the_switch_was_on_before_there_were_ticks() {
    let device = "dev-usage-ticks";
    let (state, dir, _) = paired_state_as("usage-ticks", device);
    // The agents of the rows a reading gives.
    let read = |state: &DeviceState, source: &str| {
        state
            .agent_usage_read_in(&request_of(source), |_| logs_with_pi(&dir))
            .map(|read| {
                let answer: Value = serde_json::from_str(&read).unwrap();
                let rows = answer["days"][0]["rows"].as_array().unwrap();

                rows.iter()
                    .map(|row| row["agent"].as_str().unwrap().to_owned())
                    .collect::<Vec<_>>()
            })
    };

    assert!(tick_pi(&state, true).is_err());
    switch_on(&state);
    // As the version before this one saved it.
    state
        .change_settings(|settings| {
            settings.agent_usage_sources = None;

            Ok(())
        })
        .unwrap();
    drop(state);

    let state = DeviceState::new(&dir, Box::new(|_| {}));

    assert_eq!(sources(&state), [Source::ClaudeAndCodex]);
    assert_eq!(read(&state, "pi"), Err("off".into()));
    assert!(state.sign_agent_usage(&of_pi(&days(device))).is_err());
    assert!(state.sign_agent_usage(&days(device)).is_ok());

    // Only for the pairing the person was asked under.
    let on = json!({ "pi": true });

    assert!(update(&state, json!({ "agentUsageSources": on })).is_err());
    assert!(update(
        &state,
        json!({ "agentUsageSources": on, "expectPairingEpoch": state.pairing_epoch() + 1 })
    )
    .is_err());
    assert_eq!(sources(&state), [Source::ClaudeAndCodex]);

    tick_pi(&state, true).unwrap();
    assert_eq!(
        state.settings_view().agent_usage_sources,
        [Source::ClaudeAndCodex, Source::Pi]
    );
    assert!(state.sign_agent_usage(&of_pi(&days(device))).is_ok());
    assert_eq!(read(&state, "pi"), Ok(vec!["pi".into()]));
    assert_eq!(read(&state, "claude_codex"), Ok(vec!["claude".into()]));

    // The switch, and a pairing, take every tick with them.
    update(&state, json!({ "agentUsage": false })).unwrap();
    assert_eq!(sources(&state), []);
    switch_on(&state);
    assert_eq!(sources(&state), [Source::ClaudeAndCodex]);
    tick_pi(&state, true).unwrap();
    pair(&state, device, &other_secret());
    assert_eq!(sources(&state), []);
    switch_on(&state);
    assert_eq!(sources(&state), [Source::ClaudeAndCodex]);
}

#[test]
fn taking_a_tick_off_ends_its_reading_and_owes_the_deletion_of_its_rows_alone() {
    let device = "dev-usage-untick";
    let (state, dir, _) = paired_state_as("usage-untick", device);
    // Pi is taken off while the logs of `source` are read.
    let read = |source| {
        tick_pi(&state, true).unwrap();
        state.agent_usage_read_in(&request_of(source), |_| {
            tick_pi(&state, false).unwrap();
            logs_with_pi(&dir)
        })
    };

    switch_on(&state);
    assert_eq!(read("pi"), Err("cancelled".into()));
    assert!(read("claude_codex").is_ok());
    drop(state);

    let state = DeviceState::new(&dir, Box::new(|_| {}));
    let pis = Some(Source::Pi);

    assert_eq!(state.agent_usage_status().owed, [owed(device, pis)]);
    // Only the deletion that is owed is signed, and the others' rows are told on.
    assert!(state.sign_agent_usage(&of_pi(&clear(device))).is_ok());
    assert!(state.sign_agent_usage(&clear(device)).is_err());
    assert!(state.sign_agent_usage(&days(device)).is_ok());

    // Ticked again before that: its rows would go with the deletion.
    tick_pi(&state, true).unwrap();
    assert!(state.sign_agent_usage(&of_pi(&days(device))).is_err());
    // The confirmation of another deletion does not end this one.
    state.agent_usage_settled(device, None, false).unwrap();
    assert!(state.sign_agent_usage(&of_pi(&days(device))).is_err());
    state.agent_usage_settled(device, pis, false).unwrap();
    assert!(state.sign_agent_usage(&of_pi(&days(device))).is_ok());

    // The switch goes off while one is owed: the deletion of everything holds it.
    tick_pi(&state, false).unwrap();
    update(&state, json!({ "agentUsage": false })).unwrap();
    assert_eq!(state.agent_usage_status().owed, [owed(device, None)]);
    assert!(state.sign_agent_usage(&clear(device)).is_ok());
    assert!(state.sign_agent_usage(&of_pi(&clear(device))).is_err());
}

#[test]
fn taking_the_last_tick_off_owes_the_deletion_of_everything_and_leaves_the_switch_on() {
    let device = "dev-usage-last";
    let (state, _dir, _) = paired_state_as("usage-last", device);

    switch_on(&state);
    tick_pi(&state, true).unwrap();
    tick_pi(&state, false).unwrap();
    assert_eq!(
        state.agent_usage_status().owed,
        [owed(device, Some(Source::Pi))]
    );

    tick(&state, "claude_codex", false).unwrap();

    let status = state.agent_usage_status();

    assert_eq!(status.owed, [owed(device, None)]);
    assert!(status.since.is_some() && status.sources.is_empty());
    assert!(state.settings_view().agent_usage);
    assert!(state.sign_agent_usage(&clear(device)).is_ok());

    // One ticked again waits for it.
    tick_pi(&state, true).unwrap();
    assert!(state.sign_agent_usage(&of_pi(&days(device))).is_err());
    state.agent_usage_settled(device, None, false).unwrap();
    assert!(state.sign_agent_usage(&of_pi(&days(device))).is_ok());
}

#[test]
fn a_database_that_cannot_be_read_tells_of_no_day_since_an_empty_one_would_replace_what_was_told() {
    let (state, dir, _) = paired_state_as("usage-opencode", "dev-usage-opencode");
    let folder = dir.join("opencode");
    let read = || {
        let answer = state.agent_usage_read_in(&request_of("opencode"), |_| Folders {
            opencode: vec![folder.clone()],
            ..logs_with_pi(&dir)
        });

        answer.map(|answer| serde_json::from_str::<Value>(&answer).unwrap())
    };

    std::fs::create_dir_all(&folder).unwrap();
    switch_on(&state);
    tick_pi(&state, true).unwrap();
    assert_eq!(read(), Err("off".into()));
    tick(&state, "opencode", true).unwrap();
    assert_eq!(
        read(),
        Ok(
            json!({ "isDatabaseUnread": false, "days": [{ "date": "2026-03-02", "rows": [] }], "unreadFiles": 0, "unreadLines": 0 })
        )
    );

    std::fs::write(folder.join("opencode.db"), "a later form of a database").unwrap();
    assert_eq!(
        read(),
        Ok(json!({ "isDatabaseUnread": true, "days": [], "unreadFiles": 1, "unreadLines": 0 }))
    );
}
