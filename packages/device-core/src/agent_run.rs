//! The processes of one agent run, also those that left it: a coding agent starts its tools in sessions of their own
//! (`setsid`, `nohup … &`), and such a process is in no group and no tree of the agent once the shell between them is gone. It
//! must still end with the agent, or a development server runs on for days after its chat was closed.
//!
//! They are found by two signs, and either one is enough:
//!
//! - **The mark**: a random value in the agent's environment ([`MARK`]), which everything it starts inherits. Read from
//!   `/proc/<pid>/environ` on Linux and `KERN_PROCARGS2` on macOS. It grants nothing; whoever carries it can only be ended
//!   with this agent. A run inside another run carries both marks.
//! - **The descent** (macOS only, where the system shows nobody the environment of its own programs, `/bin/sh` and `sleep`
//!   among them): a thread is told by the kernel of every fork below the agent, and a process that its parent left behind is
//!   told by the parent it was born to, which never changes.
//!
//! Not found: a program that both left the tree and dropped its environment (on Linux), and one of another user (`sudo`).

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The variable that carries the marks of the runs a process belongs to, separated by commas.
pub const MARK: &str = "NEORE_AGENT_RUN";

/// How long a process that was left behind has to end by itself before it is killed.
pub const LEFT_GRACE: Duration = Duration::from_secs(2);

/// How long a kill looks for processes that are still there.
const KILL_LIMIT: Duration = Duration::from_millis(500);

/// Marks of outer runs longer than this are not passed on: they were not made here.
const LONGEST_OUTER: usize = 1024;

/// A mark no other run has.
pub fn new_mark() -> std::io::Result<String> {
    use std::io::Read;

    let mut random = [0u8; 16];

    std::fs::File::open("/dev/urandom")?.read_exact(&mut random)?;

    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// The value of [`MARK`] for a run with `mark`: its own and those of the runs this process is itself part of.
pub fn mark_value(mark: &str) -> String {
    match std::env::var(MARK) {
        Ok(outer) if !outer.is_empty() && outer.len() <= LONGEST_OUTER => format!("{outer},{mark}"),
        _ => mark.to_owned(),
    }
}

/// The runs that are watched, so that a process that is about to exit can end them all.
static LIVE: Mutex<Vec<Arc<Run>>> = Mutex::new(Vec::new());

#[derive(Debug)]
struct Run {
    mark: String,
    #[cfg(target_os = "macos")]
    descent: sys::Descent,
}

impl Run {
    /// Its live processes.
    fn processes(&self) -> Vec<sys::Process> {
        #[cfg(target_os = "macos")]
        {
            sys::of_run(&self.mark, &self.descent)
        }
        #[cfg(not(target_os = "macos"))]
        {
            sys::of_run(&self.mark)
        }
    }

    /// Kills them all, and what they start meanwhile. Returns once a look finds none, or after [`KILL_LIMIT`].
    fn kill(&self) {
        let deadline = Instant::now() + KILL_LIMIT;

        loop {
            let left = self.processes();

            if left.is_empty() || Instant::now() > deadline {
                return;
            }

            for process in &left {
                process.signal(libc::SIGKILL);
            }

            // A killed process is listed until the system has taken it down.
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    /// Asks them to end, and kills those that have not after `grace`.
    fn end(&self, grace: Duration) {
        let deadline = Instant::now() + grace;
        let mut asked = std::collections::HashSet::new();

        loop {
            let left = self.processes();

            if left.is_empty() {
                return;
            }

            if Instant::now() > deadline {
                break;
            }

            for process in left {
                if asked.insert(process) {
                    process.signal(libc::SIGTERM);
                }
            }

            std::thread::sleep(Duration::from_millis(20));
        }

        self.kill();
    }
}

/// Watches the run of the agent `pid`, which was started with `mark`. Called right after the start: what the agent left behind
/// before that is found by its mark alone.
pub fn watch(pid: u32, mark: &str) {
    let run = Arc::new(Run {
        mark: mark.to_owned(),
        #[cfg(target_os = "macos")]
        descent: sys::Descent::watch(pid),
    });

    #[cfg(not(target_os = "macos"))]
    let _ = pid;

    LIVE.lock().unwrap().push(run);
}

fn find(mark: &str) -> Option<Arc<Run>> {
    LIVE.lock()
        .unwrap()
        .iter()
        .find(|run| run.mark == mark)
        .cloned()
}

fn forget(mark: &str) {
    LIVE.lock().unwrap().retain(|run| run.mark != mark);
}

/// The agent of this run is gone: what it left behind is asked to end, then killed after `grace`. Blocks until then. The run can
/// still be ended by [`kill_all`] meanwhile.
pub fn end(mark: &str, grace: Duration) {
    if let Some(run) = find(mark) {
        run.end(grace);
        forget(mark);
    }
}

/// [`end`] without a grace.
pub fn kill(mark: &str) {
    if let Some(run) = find(mark) {
        run.kill();
        forget(mark);
    }
}

/// Kills every process of every run that is watched, the agents too, before it returns: this process is about to exit.
pub fn kill_all() {
    let runs = LIVE.lock().unwrap().clone();

    for run in runs {
        run.kill();
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[path = "agent_run/linux.rs"]
mod sys;

#[cfg(target_os = "macos")]
#[path = "agent_run/macos.rs"]
mod sys;

#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
mod sys {
    #[derive(Clone, Copy, PartialEq, Eq, Hash)]
    pub(super) struct Process;

    impl Process {
        pub(super) fn signal(self, _signal: libc::c_int) {}
    }

    pub(super) fn of_run(_mark: &str) -> Vec<Process> {
        Vec::new()
    }
}

/// Whether an environment, as `NAME=value` texts that each end with a zero byte, carries `mark`.
#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
fn carries(environment: &[u8], mark: &str) -> bool {
    environment
        .split(|byte| *byte == 0)
        .filter_map(|entry| {
            entry
                .strip_prefix(MARK.as_bytes())?
                .strip_prefix(b"=".as_slice())
        })
        .any(|value| {
            value
                .split(|byte| *byte == b',')
                .any(|one| one == mark.as_bytes())
        })
}

#[cfg(test)]
mod tests;
