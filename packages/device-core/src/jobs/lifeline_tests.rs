//! A host that is killed takes its commands with it. The host is this test binary, started again as a helper.

use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use super::*;
use crate::test_dir::TestDir;

const DIR: &str = "NEORE_STAND_IN_DIR";
const MODE: &str = "NEORE_STAND_IN_MODE";

/// The shell, a child of it and a grandchild, each noting its pid.
#[cfg(unix)]
const COMMAND: &str = "echo $$ >> pids; sleep 300 & echo $! >> pids; \
                       sh -c 'sleep 300 & echo $! >> pids; wait' & wait";
/// A child `cmd` that would leave `late` behind a few seconds from now.
#[cfg(windows)]
const COMMAND: &str = "echo.>ready& cmd /C ping -n 8 127.0.0.1 ^>nul ^& echo.^>late";

fn policy(dir: &Path) -> Policy {
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);

    Policy::for_roots(&[dir.to_path_buf()], home.as_deref())
}

/// The host the tests below kill. Run only by them.
#[test]
#[ignore = "the host that the lifeline tests kill"]
fn stand_in_for_the_host() {
    let Some(dir) = std::env::var_os(DIR) else {
        return;
    };
    let dir = std::path::PathBuf::from(dir);
    let mode = std::env::var(MODE).unwrap_or_default();
    let sandbox = (mode == "sandboxed").then(|| policy(&dir));

    if mode == "foreground" {
        let _ = shell::run(COMMAND, &dir, Duration::from_secs(300), 1024, None);

        return;
    }

    if mode == "agent" {
        let cap = Duration::from_secs(300);
        let _terminal =
            shell::Terminal::start(COMMAND, &dir, &policy(&dir), &[], 1024, cap).unwrap();
        std::thread::sleep(cap);

        return;
    }

    let jobs = Jobs::default();
    let (id, ..) = jobs
        .start(&Start {
            background: true,
            command: COMMAND,
            cwd: &dir,
            epoch: jobs.epoch(),
            issued_at: 1,
            sandbox: sandbox.as_ref(),
            thread: "a",
            wake: None,
        })
        .unwrap();

    jobs.keep(&id, 0).unwrap();
    std::thread::sleep(Duration::from_secs(300));
}

struct Host(Child);

impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn host(dir: &Path, mode: &str) -> Host {
    Host(
        Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "jobs::lifeline_tests::stand_in_for_the_host",
            ])
            .env(DIR, dir)
            .env(MODE, mode)
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    )
}

/// Ends what a failed test would leave running.
#[cfg(unix)]
struct Leftovers(Vec<String>);

#[cfg(unix)]
impl Drop for Leftovers {
    fn drop(&mut self) {
        for pid in self.0.iter().filter(|pid| alive(pid)) {
            let _ = Command::new("kill").args(["-9", pid]).status();
        }
    }
}

fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(30);

    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(unix)]
fn alive(pid: &str) -> bool {
    let output = Command::new("ps")
        .args(["-o", "stat=", "-p", pid])
        .output()
        .unwrap();
    let state = String::from_utf8_lossy(&output.stdout);

    !state.trim().is_empty() && !state.trim().starts_with('Z')
}

#[cfg(unix)]
fn a_killed_host_leaves_nothing_running(mode: &str) {
    let dir = TestDir::new(&format!("lifeline-{mode}"));
    let dir = std::fs::canonicalize(dir.path()).unwrap();
    let mut host = host(&dir, mode);
    let mut pids = Leftovers(Vec::new());

    wait_for("the command's processes", || {
        pids.0 = std::fs::read_to_string(dir.join("pids"))
            .unwrap_or_default()
            .split_whitespace()
            .map(str::to_owned)
            .collect();

        pids.0.len() == 3
    });
    assert!(pids.0.iter().all(|pid| alive(pid)));

    // SIGKILL: no handler, no destructor, nothing of the host's own runs.
    host.0.kill().unwrap();
    host.0.wait().unwrap();

    wait_for("the processes to end with the host", || {
        !pids.0.iter().any(|pid| alive(pid))
    });
}

#[cfg(unix)]
#[test]
fn a_job_ends_when_its_host_is_killed() {
    a_killed_host_leaves_nothing_running("job");
}

#[cfg(unix)]
#[test]
fn a_foreground_command_ends_when_its_host_is_killed() {
    a_killed_host_leaves_nothing_running("foreground");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_sandboxed_job_ends_when_its_host_is_killed() {
    if !sandboxed() {
        return;
    }

    a_killed_host_leaves_nothing_running("sandboxed");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn a_coding_agents_terminal_ends_when_its_host_is_killed() {
    if !sandboxed() {
        return;
    }

    a_killed_host_leaves_nothing_running("agent");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn sandboxed() -> bool {
    #[cfg(target_os = "linux")]
    if let Err(reason) = crate::sandbox::network_filter() {
        eprintln!("skipping: {reason}");

        return false;
    }

    match crate::sandbox::support() {
        crate::sandbox::Support::Available(_) => true,
        crate::sandbox::Support::Unavailable(reason) => {
            eprintln!("skipping: {reason}");

            false
        }
    }
}

/// The watchdog is not a job of the command's shell, on Linux not even once the shell, a subreaper, adopted it.
#[cfg(unix)]
#[test]
fn a_bare_wait_in_a_command_returns() {
    let dir = TestDir::new("lifeline-wait");
    let dir = std::fs::canonicalize(dir.path()).unwrap();
    let mut sandboxes = vec![None];

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if sandboxed() {
        sandboxes.push(Some(policy(&dir)));
    }

    for sandbox in sandboxes {
        let result = shell::run(
            "sleep 0.2 & wait; echo done",
            &dir,
            Duration::from_secs(20),
            1024,
            sandbox.as_ref(),
        )
        .unwrap();

        assert_eq!(
            (result.timed_out, result.exit_code, result.output.as_str()),
            (false, Some(0), "done\n")
        );
    }
}

#[cfg(windows)]
#[test]
fn a_job_ends_when_its_host_is_killed() {
    let dir = TestDir::new("lifeline-job");
    let mut host = host(dir.path(), "job");

    wait_for("the command", || dir.path().join("ready").exists());
    host.0.kill().unwrap();
    host.0.wait().unwrap();
    // Longer than the child `cmd` needs to write `late`, had it lived.
    std::thread::sleep(Duration::from_secs(12));

    assert!(!dir.path().join("late").exists());
}
