use super::*;
use crate::test_dir::TestDir;
use std::path::Path;
use std::process::{Child, Command, Stdio};

const PATIENCE: Duration = Duration::from_secs(20);

/// Runs the rest of a line in a session of its own, as agents start their tools. macOS ships no `setsid`.
const SETSID: &str = if cfg!(target_os = "macos") {
    "/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'"
} else {
    "setsid"
};

fn wait_for(what: &str, mut holds: impl FnMut() -> bool) {
    let deadline = Instant::now() + PATIENCE;

    while !holds() {
        assert!(Instant::now() < deadline, "{what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Whether `pid` runs: a zombie does not.
fn runs(pid: u32) -> bool {
    let output = Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let state = String::from_utf8_lossy(&output.stdout).trim().to_owned();

    !state.is_empty() && !state.starts_with('Z')
}

fn pid_in(file: &Path) -> u32 {
    let mut pid = None;

    wait_for("the process wrote its pid", || {
        pid = std::fs::read_to_string(file)
            .ok()
            .filter(|text| text.ends_with('\n'))
            .and_then(|text| text.trim().parse().ok());

        pid.is_some()
    });

    pid.unwrap()
}

/// An agent (`sh -c script`) in `dir`, marked and watched.
fn agent(dir: &TestDir, script: &str) -> (Child, String) {
    let mark = new_mark().unwrap();
    let child = Command::new("/bin/sh")
        .args(["-c", script])
        .current_dir(dir.join("."))
        .env(MARK, mark_value(&mark))
        .stdin(Stdio::null())
        .spawn()
        .unwrap();

    watch(child.id(), &mark);

    (child, mark)
}

/// Every process here is a program of the system, whose environment macOS shows nobody: found by its descent there and by its mark on
/// Linux. The shell between the agent and the job is gone when the job is looked for.
#[test]
fn a_job_in_a_session_of_its_own_ends_with_its_agent() {
    let dir = TestDir::new("run-session").canonical();
    let (mut child, mark) = agent(
        &dir,
        &format!(
            "{SETSID} /bin/sh -c '(/bin/sh -c \"echo \\$\\$ > job; while :; do sleep 1; done\" &)'; \
             while [ ! -s job ]; do sleep 0.02; done"
        ),
    );

    child.wait().unwrap();

    let job = pid_in(&dir.join("job"));

    assert!(runs(job), "the job outlives its agent until the run ends");
    end(&mark, LEFT_GRACE);
    assert!(!runs(job));
    assert!(find(&mark).is_none());
}

#[test]
fn a_job_is_asked_to_end_first_and_killed_when_it_does_not() {
    let dir = TestDir::new("run-grace").canonical();
    let line = |trap: &str, name: &str| {
        format!("{SETSID} /bin/sh -c 'trap \"{trap}\" TERM; echo $$ > {name}; while :; do sleep 0.05; done' & ")
    };
    let (mut child, mark) = agent(
        &dir,
        &format!(
            "{}{}while [ ! -s polite ] || [ ! -s deaf ]; do sleep 0.02; done",
            line("echo bye > said; exit", "polite"),
            line("", "deaf")
        ),
    );

    child.wait().unwrap();

    let (polite, deaf) = (pid_in(&dir.join("polite")), pid_in(&dir.join("deaf")));
    let started = Instant::now();

    end(&mark, Duration::from_millis(600));
    assert!(started.elapsed() >= Duration::from_millis(600));
    assert_eq!(std::fs::read_to_string(dir.join("said")).unwrap(), "bye\n");
    assert!(!runs(polite) && !runs(deaf));
}

/// A program that is not the system's shows its environment, so the mark alone finds it.
#[test]
fn the_mark_alone_finds_a_program_that_was_never_followed() {
    let dir = TestDir::new("run-mark").canonical();
    let mark = new_mark().unwrap();
    // Followed: a process that has nothing to do with it.
    let mut other = Command::new("/bin/sleep").arg("0").spawn().unwrap();

    watch(other.id(), &mark);
    other.wait().unwrap();

    // This test's own binary, asked to run one test that sleeps.
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "agent_run::tests::sleeps"])
        .current_dir(dir.join("."))
        .env(MARK, format!("outer,{mark}"))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    kill(&mark);
    wait_for("the marked program ended", || {
        child.try_wait().unwrap().is_some()
    });
}

#[test]
#[ignore = "a child of the test above"]
fn sleeps() {
    std::thread::sleep(PATIENCE);
}

#[test]
fn nothing_of_another_run_or_of_this_process_is_ended() {
    let dir = TestDir::new("run-other").canonical();
    let script = |name: &str| format!("echo $$ > {name}; while :; do sleep 0.05; done");
    let (mut one, mark) = agent(&dir, &script("one"));
    let (mut other, other_mark) = agent(&dir, &script("other"));
    let mut unmarked = Command::new("/bin/sleep").arg("20").spawn().unwrap();

    pid_in(&dir.join("one"));

    let other_pid = pid_in(&dir.join("other"));

    kill(&mark);
    wait_for("the first run ended", || one.try_wait().unwrap().is_some());
    assert!(runs(other_pid) && runs(unmarked.id()));

    kill(&other_mark);
    let _ = (other.wait(), unmarked.kill(), unmarked.wait());
}

#[test]
fn a_mark_is_a_whole_entry_of_its_own_variable() {
    let environment = b"PATH=/bin\0NEORE_AGENT_RUN=aaa,bbb\0X=NEORE_AGENT_RUN=ccc\0";

    assert!(carries(environment, "aaa") && carries(environment, "bbb"));
    assert!(!carries(environment, "aa") && !carries(environment, "ccc"));
    assert!(!carries(b"", "aaa"));
}
