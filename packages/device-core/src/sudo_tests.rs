//! What only the module itself can see. The whole way, with the built `neore-host`, is in `tests/sudo.rs`.

use super::*;
use crate::test_dir::TestDir;

fn broker(dir: &TestDir) -> Broker {
    Broker::start_with(
        dir.path(),
        Programs {
            host: "/opt/it's here/neore-host".into(),
            sudo: "/usr/bin/sudo".into(),
        },
        Arc::new(|_, _| panic!("nobody is asked")),
        Arc::new(|_, _| panic!("nothing is given")),
    )
    .unwrap()
}

fn open(broker: &Broker) -> BTreeMap<String, String> {
    let mut env = BTreeMap::from([("PATH".to_owned(), "/usr/bin:/bin".to_owned())]);

    broker.open_session(&mut env, "Codex\n CLI").unwrap();

    env
}

#[test]
fn a_kept_password_is_wiped_by_the_clock_and_not_only_when_it_is_wanted() {
    let dir = TestDir::new("sudo-over");
    let broker = broker(&dir);
    let kept = |hours: u64| Kept {
        password: Zeroizing::new("mine".into()),
        settled: None,
        since: (
            Instant::now(),
            SystemTime::now() - Duration::from_secs(hours * 60 * 60),
        ),
    };
    let (old, new) = (open(&broker), open(&broker));

    broker
        .state
        .session(&new[SESSION_ENV], |session| session.kept = Some(kept(7)));
    broker
        .state
        .session(&old[SESSION_ENV], |session| session.kept = Some(kept(8)));

    let started = Instant::now();

    while broker.keeping() != 1 {
        assert!(started.elapsed() < Duration::from_secs(10));
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn points_the_agents_environment_at_private_programs_of_its_own() {
    let dir = TestDir::new("sudo-programs");
    let broker = broker(&dir);
    let env = open(&broker);
    let scripts = dir.path().join("sudo/bin").join(&env[SESSION_ENV]);

    assert_eq!(
        env["PATH"],
        format!("{}:/usr/bin:/bin", scripts.to_string_lossy())
    );
    assert_eq!(
        env["SUDO_ASKPASS"],
        scripts.join("neore-sudo-hint").to_string_lossy()
    );

    for path in [
        scripts.clone(),
        scripts.join("sudo"),
        scripts.join("neore-sudo"),
        scripts.join("neore-sudo-hint"),
    ] {
        let mode = fs::metadata(path).unwrap().permissions().mode();

        assert_eq!(mode & 0o777, 0o700);
    }

    assert!(fs::read_to_string(scripts.join("sudo"))
        .unwrap()
        .contains(r#"exec '/opt/it'\''s here/neore-host' sudo-run "$@""#));

    // What one agent changes is not what another one starts, and goes with it.
    fs::write(scripts.join("sudo"), "changed by an agent").unwrap();

    let other = open(&broker);
    let theirs = dir.path().join("sudo/bin").join(&other[SESSION_ENV]);

    assert!(fs::read_to_string(theirs.join("sudo"))
        .unwrap()
        .contains("sudo-run"));

    // The name an agent gives itself is one line in the window.
    assert_eq!(
        broker
            .state
            .session(&env[SESSION_ENV], |session| session.agent.clone())
            .as_deref(),
        Some("Codex CLI")
    );

    broker.close_session(&env[SESSION_ENV]);
    assert!(!scripts.exists() && theirs.exists());
    // Not the name of a session, so not the name of a folder.
    broker.close_session("..");
    assert!(theirs.exists());
    drop(broker);
    assert!(!theirs.exists());
}

#[test]
fn ends_with_its_socket_even_when_somebody_removed_that() {
    let dir = TestDir::new("sudo-removed");
    let broker = broker(&dir);
    let env = open(&broker);
    let (state, stopped) = (
        Arc::downgrade(&broker.state),
        Arc::downgrade(&broker.stopped),
    );

    fs::remove_file(&env[SOCKET_ENV]).unwrap();
    drop(broker);
    assert!(state.upgrade().is_none());

    let started = Instant::now();

    // The listener holds the flag as long as it runs.
    while stopped.upgrade().is_some() {
        assert!(started.elapsed() < Duration::from_secs(10));
        thread::sleep(Duration::from_millis(10));
    }
}
