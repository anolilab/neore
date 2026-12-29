use super::test_keychain::{self, holds};
use std::fs;
use std::io;
use std::time::Duration;

use super::*;
use crate::state_file::test_files::{always_busy, files, is_busy, storage_full};
use crate::state_file::RENAME_TRIES;
use crate::test_dir::TestDir;

fn pairing(device_id: &str, secret: &str) -> Settings {
    Settings {
        pairing: Some(Pairing {
            account_label: "me".into(),
            device_id: device_id.into(),
            secret: secret.into(),
        }),
        ..Settings::default()
    }
}

fn temp_file(name: &str) -> (TestDir, std::path::PathBuf) {
    let dir = TestDir::at(&format!("device-{name}"));
    let path = dir.join("device.json");

    (dir, path)
}

#[test]
fn the_secret_lives_in_the_keychain_not_the_file() {
    test_keychain::install();
    let (_dir, path) = temp_file("keychain");

    save(&path, &pairing("kc-1", "secret-kc")).unwrap();

    assert!(holds("kc-1"));
    assert!(!fs::read_to_string(&path).unwrap().contains("secret-kc"));
    assert_eq!(load(&path), pairing("kc-1", "secret-kc"));
}

#[test]
fn a_file_from_before_the_context_switch_keeps_its_pairing_and_server_with_the_switch_off() {
    test_keychain::install();
    let (_dir, path) = temp_file("legacy-context");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    // Written by a build that had no `acpContext`, at either level.
    fs::write(
        &path,
        r#"{"pairing":{"accountLabel":"me","deviceId":"lc-desktop","secret":"lc-secret"},"hosts":[{"address":"example.test","deviceId":"lc-host","name":"box","port":22,"user":"me","secret":"lc-host-secret"}],"roots":[]}"#,
    )
    .unwrap();

    let loaded = load(&path);

    assert_eq!(loaded.pairing.as_ref().unwrap().device_id, "lc-desktop");
    assert_eq!(loaded.hosts.len(), 1);
    assert_eq!(loaded.hosts[0].device_id, "lc-host");
    // Their secrets came through too (moved to the keychain and read back): an upgrade must not leave either unpaired.
    assert_eq!(loaded.pairing.as_ref().unwrap().secret, "lc-secret");
    assert_eq!(loaded.hosts[0].secret, "lc-host-secret");
    assert!(!loaded.acp_context);
    assert!(!loaded.hosts[0].acp_context);
}

#[test]
fn migrates_an_inline_secret_into_the_keychain() {
    test_keychain::install();
    let (_dir, path) = temp_file("migrate");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        &path,
        r#"{"pairing":{"accountLabel":"me","deviceId":"mig-1","secret":"inline-secret"},"roots":[]}"#,
    )
    .unwrap();

    assert_eq!(load(&path), pairing("mig-1", "inline-secret"));
    assert!(holds("mig-1"));
    assert!(!fs::read_to_string(&path).unwrap().contains("inline-secret"));
}

#[test]
fn keeps_the_secret_in_the_file_when_the_keychain_refuses() {
    test_keychain::install();
    let (_dir, path) = temp_file("fallback");

    save(&path, &pairing("unavailable-1", "fallback-secret")).unwrap();

    assert!(!holds("unavailable-1"));
    assert_eq!(load(&path), pairing("unavailable-1", "fallback-secret"));
}

#[test]
fn a_replaced_pairing_drops_its_keychain_entry() {
    test_keychain::install();
    let (_dir, path) = temp_file("replace");

    save(&path, &pairing("old-1", "old-secret")).unwrap();
    save(&path, &pairing("new-1", "new-secret")).unwrap();

    assert!(!holds("old-1"));
    assert!(holds("new-1"));
}

#[test]
fn a_failed_save_keeps_the_previous_secret() {
    test_keychain::install();
    let (_dir, path) = temp_file("rollback");

    save(&path, &pairing("rb-1", "old-secret")).unwrap();
    let loaded = load(&path);

    assert!(save_over_with(
        &path,
        &loaded,
        &pairing("rb-1", "new-secret"),
        |_| {},
        files(storage_full)
    )
    .is_err());
    assert_eq!(keychain_get("rb-1").unwrap(), "old-secret");
    assert_eq!(load(&path), pairing("rb-1", "old-secret"));
}

fn host(device_id: &str, secret: &str) -> Host {
    Host {
        acp_agents: Vec::new(),
        acp_consents: Vec::new(),
        acp_context: false,
        acp_trusted_projects: Default::default(),
        address: "build.example.com".into(),
        alternates: Vec::new(),
        allow_shell_network: false,
        allow_unsandboxed_shell: false,
        device_id: device_id.into(),
        forward_agent: false,
        identity_file: None,
        name: "build-box".into(),
        port: 22,
        roots: vec!["/srv/app".into()],
        secret: secret.into(),
        user: "deploy".into(),
    }
}

fn with_hosts(device_id: &str, secret: &str, hosts: Vec<Host>) -> Settings {
    Settings {
        hosts,
        ..pairing(device_id, secret)
    }
}

#[test]
fn each_server_keeps_its_own_secret_in_the_keychain() {
    test_keychain::install();
    let (_dir, path) = temp_file("hosts");
    let settings = with_hosts(
        "hk-desktop",
        "desktop-secret",
        vec![host("hk-a", "secret-a"), host("hk-b", "secret-b")],
    );

    save(&path, &settings).unwrap();

    let text = fs::read_to_string(&path).unwrap();

    assert!(holds("hk-desktop") && holds("hk-a") && holds("hk-b"));
    assert!(!text.contains("secret-a") && !text.contains("secret-b"));
    assert_eq!(keychain_get("hk-a").unwrap(), "secret-a");
    assert_eq!(keychain_get("hk-b").unwrap(), "secret-b");
    assert_eq!(load(&path), settings);
}

#[test]
fn a_removed_server_drops_its_keychain_entry_and_the_rest_stay() {
    test_keychain::install();
    let (_dir, path) = temp_file("host-removed");

    save(
        &path,
        &with_hosts(
            "hr-desktop",
            "desktop-secret",
            vec![host("hr-a", "secret-a"), host("hr-b", "secret-b")],
        ),
    )
    .unwrap();
    // The in-memory settings come back without secrets; the keychain still has them.
    let loaded = load(&path);
    let without_a = Settings {
        hosts: loaded
            .hosts
            .iter()
            .filter(|h| h.device_id != "hr-a")
            .cloned()
            .collect(),
        ..loaded.clone()
    };

    save_over(&path, &loaded, &without_a, |_| {}).unwrap();

    assert!(!holds("hr-a"));
    assert!(holds("hr-b") && holds("hr-desktop"));
    assert_eq!(load(&path), without_a);
}

#[test]
fn dropping_the_pairing_drops_the_servers_it_held() {
    test_keychain::install();
    let (_dir, path) = temp_file("host-unpair");
    let paired = with_hosts(
        "hu-desktop",
        "desktop-secret",
        vec![host("hu-a", "secret-a")],
    );

    save(&path, &paired).unwrap();
    save_over(&path, &paired, &Settings::default(), |_| {}).unwrap();

    assert!(!holds("hu-desktop") && !holds("hu-a"));
}

/// A file held for `HELD_FOR` tries: the first rename and the next ones are refused, then it is let go.
static HELD_FOR: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

fn busy_then_free(from: &Path, to: &Path) -> io::Result<()> {
    use std::sync::atomic::Ordering;

    if HELD_FOR.load(Ordering::SeqCst) > 0 {
        HELD_FOR.fetch_sub(1, Ordering::SeqCst);

        return Err(io::Error::from(io::ErrorKind::ResourceBusy));
    }

    // The secret of the removed server is read at the moment the file lands: it must still be there.
    SECRET_AT_LANDING.store(
        test_keychain::holds("hl-a"),
        std::sync::atomic::Ordering::SeqCst,
    );

    fs::rename(from, to)
}

static SECRET_AT_LANDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[test]
fn a_removed_device_keeps_its_secret_until_the_held_file_is_replaced() {
    test_keychain::install();
    let (_dir, path) = temp_file("held-then-landed");
    let paired = with_hosts("hl-desktop", "d", vec![host("hl-a", "secret-a")]);

    save(&path, &paired).unwrap();

    let loaded = load(&path);
    // The only entry that matters here is the one of the removed server: `hl-desktop` stays.
    let without_a = Settings {
        hosts: Vec::new(),
        ..loaded.clone()
    };

    // The rename is held for the first try on the saving thread and again on the waiting one.
    HELD_FOR.store(2, std::sync::atomic::Ordering::SeqCst);

    let waiting = save_over_with(&path, &loaded, &without_a, |_| {}, files(busy_then_free))
        .unwrap()
        .expect("a held save finishes on another thread");

    waiting.join().unwrap();

    assert!(SECRET_AT_LANDING.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!(load(&path), without_a);
    assert!(!holds("hl-a"));
    assert!(holds("hl-desktop"));
}

#[test]
fn a_save_that_is_never_replaced_keeps_the_secrets_it_would_have_removed_or_changed() {
    test_keychain::install();
    let (_dir, path) = temp_file("held-then-lost");
    let before = with_hosts(
        "hx-desktop",
        "d",
        vec![host("hx-a", "old-a"), host("hx-b", "old-b")],
    );

    save(&path, &before).unwrap();

    let loaded = load(&path);
    // `hx-a` is removed, `hx-b` is paired again with a new secret.
    let after = Settings {
        hosts: vec![host("hx-b", "new-b")],
        ..loaded.clone()
    };
    let (told, hear) = std::sync::mpsc::channel();
    let waiting = save_over_with(
        &path,
        &loaded,
        &after,
        move |ended| told.send(ended.unwrap_err()).unwrap(),
        files(always_busy),
    )
    .unwrap()
    .expect("a held save finishes on another thread");

    waiting.join().unwrap();

    assert!(!hear.recv().unwrap().is_empty());
    // The file still names both servers, so both keep their secret: the old one for `hx-b`, too.
    assert_eq!(load(&path), loaded);
    assert_eq!(keychain_get("hx-a").unwrap(), "old-a");
    assert_eq!(keychain_get("hx-b").unwrap(), "old-b");
}

/// The keychain can wait for the person to answer ("allow access"): while the settings wait for it, the nonces of signed calls must still be saved.
#[test]
fn a_save_that_waits_for_the_keychain_does_not_hold_up_the_saves_of_another_file() {
    let (_dir, path) = temp_file("keychain-wait");
    let nonces = path.with_file_name("device-nonces.json");
    let (waiting, is_waiting) = std::sync::mpsc::channel();
    let (answer, answered) = std::sync::mpsc::channel::<()>();
    let settings = path.clone();
    let blocked = std::thread::spawn(move || {
        write_owner_only(
            &settings,
            || {
                waiting.send(()).unwrap();
                answered.recv().unwrap();

                Ok("{}".to_owned())
            },
            || {},
            Wait::Here,
            REAL_FILES,
        )
    });

    is_waiting.recv().unwrap();

    let (saved, hear) = std::sync::mpsc::channel();
    let other = std::thread::spawn(move || {
        saved
            .send(save_nonces(&nonces, &HashMap::from([("n".to_owned(), 1)])))
            .unwrap();
    });
    let outcome = hear.recv_timeout(Duration::from_secs(5));

    answer.send(()).unwrap();
    blocked.join().unwrap().unwrap();
    other.join().unwrap();

    assert!(outcome
        .expect("the nonces were saved while the settings waited")
        .is_ok());
}

static RACE_CALLS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
type Hook = Box<dyn FnOnce() + Send>;
static RACE_HOOK: Mutex<Option<Hook>> = Mutex::new(None);

/// Held on every try; on the last it runs the hook first, which is a newer save that comes in just before the held one gives up.
fn busy_with_a_save_before_the_end(error: &io::Error) -> bool {
    let calls = RACE_CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;

    if calls == RENAME_TRIES + 2 {
        if let Some(hook) = RACE_HOOK.lock().unwrap().take() {
            hook();
        }
    }

    is_busy(error)
}

/// A held save that gives up must not put its old secret back over the one a newer save of the same device has since stored.
#[test]
fn a_held_save_that_gives_up_leaves_the_secret_of_a_newer_save() {
    test_keychain::install();
    let (_dir, path) = temp_file("race");

    save(&path, &pairing("rc-1", "old-secret")).unwrap();

    let loaded = load(&path);
    let (told, hear) = std::sync::mpsc::channel::<String>();
    let newer = {
        let path = path.clone();

        Box::new(move || {
            save(&path, &pairing("rc-1", "newer-secret")).unwrap();
        })
    };

    *RACE_HOOK.lock().unwrap() = Some(newer);

    let waiting = save_over_with(
        &path,
        &loaded,
        &pairing("rc-1", "held-secret"),
        move |ended| told.send(ended.unwrap_err()).unwrap(),
        Files {
            rename: always_busy,
            held: busy_with_a_save_before_the_end,
            pause: Duration::ZERO,
        },
    )
    .unwrap()
    .expect("a held save finishes on another thread");

    waiting.join().unwrap();

    assert_eq!(keychain_get("rc-1").unwrap(), "newer-secret");
    assert_eq!(load(&path), pairing("rc-1", "newer-secret"));
    assert!(hear.try_recv().is_err());
}

#[test]
fn opening_removes_the_temporary_files_of_saves_that_never_ended() {
    let (_dir, path) = temp_file("stale-temporaries");

    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path.with_extension("json.7.tmp"), "{}").unwrap();
    fs::write(path.with_extension("json.tmp"), "{}").unwrap();
    fs::write(path.with_file_name("other.json.7.tmp"), "{}").unwrap();

    open(&path).unwrap();

    assert!(!path.with_extension("json.7.tmp").exists());
    assert!(!path.with_extension("json.tmp").exists());
    assert!(path.with_file_name("other.json.7.tmp").exists());
}

#[test]
fn a_failed_save_keeps_a_servers_previous_secret() {
    test_keychain::install();
    let (_dir, path) = temp_file("host-rollback");

    save(
        &path,
        &with_hosts("hb-desktop", "d", vec![host("hb-a", "old-secret")]),
    )
    .unwrap();
    let loaded = load(&path);

    assert!(save_over_with(
        &path,
        &loaded,
        &with_hosts("hb-desktop", "d", vec![host("hb-a", "new-secret")]),
        |_| {},
        files(storage_full)
    )
    .is_err());
    assert_eq!(keychain_get("hb-a").unwrap(), "old-secret");
}

#[test]
fn a_servers_secret_stays_in_the_file_when_the_keychain_refuses() {
    test_keychain::install();
    let (_dir, path) = temp_file("host-fallback");
    let settings = with_hosts(
        "hf-desktop",
        "d",
        vec![host("unavailable-host", "fallback-secret")],
    );

    save(&path, &settings).unwrap();

    assert!(!holds("unavailable-host"));
    assert_eq!(load(&path), settings);
}

#[test]
fn round_trips_owner_only() {
    test_keychain::install();
    let (_dir, path) = temp_file("store");
    let settings = Settings {
        allow_rules: vec!["fs_read".into()],
        pairing: Some(Pairing {
            account_label: "me".into(),
            device_id: "d".into(),
            secret: "s".into(),
        }),
        roots: vec!["/tmp".into()],
        ..Settings::default()
    };

    save(&path, &settings).unwrap();
    assert_eq!(load(&path), settings);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}

#[test]
fn the_shell_sandbox_is_required_unless_turned_off() {
    assert!(!Settings::default().allow_unsandboxed_shell);
    assert!(
        !serde_json::from_str::<Settings>(r#"{"roots":[]}"#)
            .unwrap()
            .allow_unsandboxed_shell
    );
}

#[test]
fn the_shell_network_tier_reads_a_file_from_before_the_tiers() {
    let tier = |json: &str| {
        serde_json::from_str::<Settings>(json)
            .unwrap()
            .shell_network_tier()
    };

    assert_eq!(tier(r#"{}"#), NetworkTier::Off);
    assert_eq!(tier(r#"{"allowShellNetwork":false}"#), NetworkTier::Off);
    assert_eq!(tier(r#"{"allowShellNetwork":true}"#), NetworkTier::On);
    // The stored tier wins over the legacy switch.
    assert_eq!(
        tier(r#"{"allowShellNetwork":true,"shellNetwork":"dependencies"}"#),
        NetworkTier::Dependencies
    );
}

#[test]
fn setting_the_tier_keeps_the_legacy_switch_in_step_for_an_older_build() {
    let mut settings = Settings::default();

    for (tier, legacy) in [
        (NetworkTier::On, true),
        (NetworkTier::Dependencies, false),
        (NetworkTier::Off, false),
    ] {
        settings.set_shell_network(tier);

        assert_eq!(settings.shell_network_tier(), tier);
        // An older build reads only the switch; "dependencies" must read as restricted there, never as on.
        assert_eq!(settings.allow_shell_network, legacy);

        let again: Settings =
            serde_json::from_str(&serde_json::to_string(&settings).unwrap()).unwrap();

        assert_eq!(again.shell_network_tier(), tier);
    }
}

#[test]
fn a_missing_or_corrupt_file_reads_as_unpaired() {
    assert_eq!(
        load(Path::new("/nonexistent/neore/device.json")),
        Settings::default()
    );
}

/// A folder in the file's place is there and cannot be read, on every system and for every user.
#[test]
fn a_file_that_cannot_be_read_stays_and_is_never_saved_over() {
    let (_dir, path) = temp_file("unreadable");
    fs::create_dir_all(&path).unwrap();

    assert!(open(&path).is_err());
    assert!(save(&path, &Settings::default()).is_err());
    assert!(load_nonces(&path).is_err());
    assert!(path.is_dir());
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
}

/// The save that removed the device never lands, as a newer one takes its place: the secret goes with that one, or it would stay for good.
#[test]
fn the_secret_of_a_removed_device_goes_with_the_newer_save_that_overtakes_its_removal() {
    test_keychain::install();
    let (_dir, path) = temp_file("overtaken-removal");
    let both = with_hosts(
        "ov-desktop",
        "d",
        vec![host("ov-a", "secret-a"), host("ov-b", "secret-b")],
    );

    save(&path, &both).unwrap();

    let loaded = load(&path);
    let without = |gone: &[&str]| Settings {
        hosts: loaded
            .hosts
            .iter()
            .filter(|host| !gone.contains(&host.device_id.as_str()))
            .cloned()
            .collect(),
        ..loaded.clone()
    };
    let (without_a, only_desktop) = (without(&["ov-a"]), without(&["ov-a", "ov-b"]));
    let held = |previous: &Settings, next: &Settings| {
        save_over_with(&path, previous, next, |_| {}, files(always_busy))
            .unwrap()
            .expect("a held save finishes on another thread")
    };

    // Never let go: the file still names it, so its secret stays.
    held(&loaded, &without_a).join().unwrap();
    assert!(holds("ov-a"));

    // A save that fails at once changes nothing.
    assert!(save_over_with(
        &path,
        &without_a,
        &only_desktop,
        |_| {},
        files(storage_full)
    )
    .is_err());

    // The next one that lands takes it along, and only it.
    save_over(&path, &without_a, &without_a, |_| {}).unwrap();
    assert!(!holds("ov-a"));
    assert!(holds("ov-b") && holds("ov-desktop"));
}

/// Paired again before anything landed: its secret is wanted.
#[test]
fn a_device_that_is_back_when_the_file_is_replaced_keeps_its_secret() {
    test_keychain::install();
    let (_dir, path) = temp_file("removal-taken-back");
    let paired = with_hosts("tb-desktop", "d", vec![host("tb-a", "secret-a")]);

    save(&path, &paired).unwrap();

    let loaded = load(&path);
    let without = Settings {
        hosts: Vec::new(),
        ..loaded.clone()
    };

    save_over_with(&path, &loaded, &without, |_| {}, files(always_busy))
        .unwrap()
        .expect("a held save finishes on another thread")
        .join()
        .unwrap();
    save_over(&path, &without, &paired, |_| {}).unwrap();

    assert_eq!(load(&path), loaded);
}

#[test]
fn a_damaged_file_is_set_aside_once_and_never_saved_over() {
    let (_dir, path) = temp_file("damaged");
    let copy = path.with_extension("json.damaged");
    fs::create_dir_all(path.parent().unwrap()).unwrap();

    for text in ["{ first", "{ second"] {
        fs::write(&path, text).unwrap();

        assert!(matches!(open(&path).unwrap(), State::Damaged));
        assert_eq!(fs::read_to_string(&copy).unwrap(), text);
    }

    // One copy, however often it happens.
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);

    // A folder with something in it: no system moves a file onto that.
    fs::remove_file(&copy).unwrap();
    fs::create_dir_all(copy.join("x")).unwrap();
    fs::write(&path, "{ third").unwrap();

    assert!(open(&path).is_err());
    assert!(save(&path, &Settings::default()).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "{ third");
}
