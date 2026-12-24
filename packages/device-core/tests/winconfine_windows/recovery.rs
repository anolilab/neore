//! Crash recovery, the one-session rule and what the person's setting does when the confinement cannot be set up. A second
//! process (this test binary run again, naming one test) plays the agent that holds a session or asks for one.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use device_core::sandbox::NetworkTier;
use device_core::shell::Dialect;
use device_core::winconfine::journal::Store;
use device_core::winconfine::{self, Disk, Tier};

use crate::fixture::{above, Fixture};
use crate::{data_dir, data_root, policy, run, say, setup};

/// The full names of the child tests, as `--exact` takes them.
const HOLD: &str = "recovery::child_session_that_is_killed";
const REFUSE: &str = "recovery::child_session_that_is_refused";

/// What a child process does, named by `NEORE_CONFINE_TEST_CHILD`; every other test run leaves its child tests alone.
fn child_mode() -> Option<String> {
    std::env::var("NEORE_CONFINE_TEST_CHILD").ok()
}

fn child_folder() -> PathBuf {
    PathBuf::from(std::env::var("NEORE_CONFINE_TEST_FOLDER").expect("the parent names the folder"))
}

/// The child that holds a Tier B session open until it is killed.
#[test]
fn child_session_that_is_killed() {
    if child_mode().as_deref() != Some("hold") {
        return;
    }

    let _serial = setup();
    let proj = child_folder().join("proj");

    winconfine::force_tier(Some(Tier::AppContainer));
    assert_eq!(
        say(
            Dialect::PowerShell,
            "Write-Output held",
            &proj,
            &policy(std::slice::from_ref(&proj), NetworkTier::Off)
        )
        .trim(),
        "held"
    );
    std::fs::write(child_folder().join("ready"), "1").unwrap();
    std::thread::sleep(Duration::from_secs(900));
}

/// The child that asks for Tier B while another session holds it: it must be refused, in plain words, and says so in a file (a test
/// that is renamed runs no test and exits 0, which must not pass for a refusal).
#[test]
fn child_session_that_is_refused() {
    if child_mode().as_deref() != Some("refuse") {
        return;
    }

    let _serial = setup();
    let proj = child_folder().join("proj");

    winconfine::force_tier(Some(Tier::AppContainer));

    let refusal = run(
        Dialect::PowerShell,
        "Write-Output no",
        &proj,
        &policy(std::slice::from_ref(&proj), NetworkTier::Off),
        false,
    )
    .unwrap_err();

    assert!(
        refusal.contains("another Neore agent on this computer"),
        "{refusal}"
    );
    std::fs::write(child_folder().join("refused"), refusal).unwrap();
}

fn child(mode: &str, test: &str, folder: &Path) -> std::process::Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture", "--test-threads=1"])
        .env("NEORE_CONFINE_TEST_CHILD", mode)
        .env("NEORE_CONFINE_TEST_FOLDER", folder)
        .env("NEORE_CONFINE_TEST_ROOT", data_root())
        .spawn()
        .unwrap()
}

fn wait_for(file: &Path, what: &str) {
    let until = Instant::now() + Duration::from_secs(300);

    while !file.exists() {
        assert!(
            Instant::now() < until,
            "{what}: {} did not appear",
            file.display()
        );
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[test]
fn a_session_that_crashed_is_undone_at_the_next_start_and_leaves_nothing_granted() {
    let _serial = setup();
    let fixture = Fixture::new("confine-crash");
    let before = fixture.descriptors();
    let above_before = above(&fixture.proj);
    let mut holder = child("hold", HOLD, fixture.dir.path());

    wait_for(&fixture.dir.path().join("ready"), "the child's session");

    // While it lives the folder carries its grant, and a second agent is refused Tier B in plain words.
    assert_ne!(
        Disk.dacl(&fixture.proj).unwrap(),
        before[&fixture.proj],
        "the child's grant is not on the folder"
    );
    assert_ne!(
        above(&fixture.proj).get(fixture.dir.path()),
        above_before.get(fixture.dir.path()),
        "the child's grant is not on the folder above the approved one"
    );

    let refused = child("refuse", REFUSE, fixture.dir.path()).wait().unwrap();

    assert!(refused.success(), "the second agent failed: {refused}");
    assert!(
        fixture.dir.path().join("refused").exists(),
        "the second agent did not run its test, or was not refused"
    );

    // The agent is killed, as a crash or a task manager would.
    holder.kill().unwrap();
    let _ = holder.wait();

    assert!(
        data_dir().join("confine").join("journal.json").exists(),
        "the crash left no journal to recover"
    );

    // The next start undoes it before any tool runs.
    let recovery = winconfine::recover();

    assert!(recovery.complete, "{:?}", recovery.lines);
    assert!(!recovery.lines.is_empty());

    let mut after = fixture.descriptors();
    let mut expected = before;

    // What the children wrote into the fixture's folder.
    for marker in ["ready", "refused"] {
        after.remove(&fixture.dir.path().join(marker));
        expected.remove(&fixture.dir.path().join(marker));
    }

    assert_eq!(after, expected, "the folders are not as they were");
    assert_eq!(
        above(&fixture.proj),
        above_before,
        "a folder above the approved one was not put back after the crash"
    );
    assert!(!data_dir().join("confine").join("journal.json").exists());
    assert!(
        std::fs::read_dir(data_dir().join("confine"))
            .unwrap()
            .flatten()
            .all(|entry| !entry.file_name().to_string_lossy().starts_with("tmp-")),
        "the crashed session's temp folder is still there"
    );

    // And a second recovery has nothing to do.
    let again = winconfine::recover();

    assert!(again.lines.is_empty() && again.complete);
}

/// "Require sandbox" decides what a confinement that cannot be set up means: on, the command is refused and says why; off, it runs
/// without it and **says so first** (the only path on which a command meant for the sandbox runs unconfined). Here the confinement
/// cannot be had because another agent holds the only Tier B session.
#[test]
fn a_confinement_that_cannot_be_set_up_runs_without_it_only_where_the_setting_is_off() {
    let _serial = setup();
    let fixture = Fixture::new("confine-fallback");
    let mut holder = child("hold", HOLD, fixture.dir.path());

    wait_for(&fixture.dir.path().join("ready"), "the child's session");
    winconfine::force_tier(Some(Tier::AppContainer));

    let policy = policy(&fixture.roots(), NetworkTier::Off);
    let outside = format!(
        "Get-Content -LiteralPath '{}\\secret.txt'",
        crate::fixture::plain(&fixture.outside)
    );

    // The setting on: refused, with the reason and the setting named.
    let refused = run(Dialect::PowerShell, &outside, &fixture.proj, &policy, false).unwrap_err();

    assert!(
        refused.contains("must run sandboxed")
            && refused.contains("another Neore agent on this computer")
            && refused.contains("Require sandbox"),
        "{refused}"
    );

    // The setting off: the command ran (it read a file outside the folder, which no confinement would have let it), and its output
    // begins with the note that it ran without one.
    let done = run(Dialect::PowerShell, &outside, &fixture.proj, &policy, true).unwrap();

    assert!(
        done.output
            .starts_with("[This command ran WITHOUT a sandbox:"),
        "{}",
        done.output
    );
    assert!(done.output.contains("OUTSIDE"), "{}", done.output);
    assert_eq!(done.exit_code, Some(0));

    holder.kill().unwrap();
    let _ = holder.wait();
    // The killed session's changes are undone, as the next start does.
    assert!(winconfine::recover().complete);
}
