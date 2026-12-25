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
//!   told by the parent it was born to, or by the group it is in.
//!
//! Not found: a program that both left the tree and dropped its environment (on Linux), and one of another user (`sudo`).
//!
//! Left alone although they may carry the mark, because they are the person's by now: a program that was handed to the desktop (an
//! app opened with `open` or in a unit of its own), and the daemons there is one of per person ([`serves_everyone`]).

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The variable that carries the marks of the runs a process belongs to, separated by commas.
pub const MARK: &str = "NEORE_AGENT_RUN";

/// How long a process that was left behind has to end by itself before it is killed.
pub const LEFT_GRACE: Duration = Duration::from_secs(2);

/// How long a kill looks for processes that are still there: a busy machine takes a while to end one.
const KILL_LIMIT: Duration = Duration::from_secs(5);

/// The same when this process is about to exit and the person waits for that. What was signalled ends without it.
const QUIT_LIMIT: Duration = Duration::from_millis(500);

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

/// The longest wait between two looks: each reads something of every process.
const LONGEST_PAUSE: Duration = Duration::from_millis(200);

#[derive(Debug)]
struct Run {
    mark: String,
    #[cfg(target_os = "macos")]
    descent: sys::Descent,
}

/// The live processes of `runs`.
fn processes(runs: &[Arc<Run>]) -> Vec<sys::Process> {
    let snapshot = sys::Snapshot::take();

    runs.iter()
        .flat_map(|run| {
            #[cfg(target_os = "macos")]
            {
                snapshot.of_run(&run.mark, &run.descent)
            }
            #[cfg(not(target_os = "macos"))]
            {
                snapshot.of_run(&run.mark)
            }
        })
        .collect()
}

/// Kills every process of `runs`, and what they start meanwhile. Returns once a look finds none, or after `limit`.
fn kill_runs(runs: &[Arc<Run>], limit: Duration) {
    let deadline = Instant::now() + limit;
    let mut pause = Duration::from_millis(2);

    loop {
        let left = processes(runs);

        for process in &left {
            process.signal(libc::SIGKILL);
        }

        if left.is_empty() || Instant::now() > deadline {
            return;
        }

        // A killed process is listed until the system has taken it down.
        std::thread::sleep(pause);
        pause = (pause * 2).min(LONGEST_PAUSE);
    }
}

/// Asks the processes of `run` to end, and kills those that have not after `grace`.
fn end_run(run: &Arc<Run>, grace: Duration) {
    let runs = std::slice::from_ref(run);
    let deadline = Instant::now() + grace;
    let mut asked = std::collections::HashSet::new();
    let mut pause = Duration::from_millis(10);

    loop {
        let left = processes(runs);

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

        std::thread::sleep(pause);
        pause = (pause * 2).min(LONGEST_PAUSE);
    }

    kill_runs(runs, KILL_LIMIT);
}

/// Daemons that every program of the person shares, by the name of their program: they outlive whoever happened to need them first,
/// and hold what the person typed (a passphrase) or has open (a connection).
#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
fn serves_everyone(arguments: &[Vec<u8>]) -> bool {
    const NAMES: [&[u8]; 7] = [
        b"dbus-daemon",
        b"dirmngr",
        b"gpg-agent",
        b"keyboxd",
        b"scdaemon",
        b"ssh-agent",
        b"ssh-pkcs11-helper",
    ];

    let Some(first) = arguments.first() else {
        return false;
    };
    let name = first.rsplit(|byte| *byte == b'/').next().unwrap_or(first);

    // The master of a shared ssh connection (`ControlPersist`) puts its socket and `[mux]` in its title.
    NAMES.contains(&name)
        || (first.starts_with(b"ssh: ") && first.windows(5).any(|part| part == b"[mux]"))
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
        end_run(&run, grace);
        forget(mark);
    }
}

/// [`end`] without a grace.
pub fn kill(mark: &str) {
    if let Some(run) = find(mark) {
        kill_runs(&[run], KILL_LIMIT);
        forget(mark);
    }
}

/// Kills what is left of these runs in one go. They stay watched: whoever watches one also ends it.
pub fn kill_now<'a>(marks: impl IntoIterator<Item = &'a str>) {
    let runs: Vec<_> = marks.into_iter().filter_map(find).collect();

    if !runs.is_empty() {
        kill_runs(&runs, QUIT_LIMIT);
    }
}

/// Kills every process of every run that is watched, the agents too, before it returns: this process is about to exit.
pub fn kill_all() {
    let runs = LIVE.lock().unwrap().clone();

    if !runs.is_empty() {
        kill_runs(&runs, QUIT_LIMIT);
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

    pub(super) struct Snapshot;

    impl Snapshot {
        pub(super) fn take() -> Self {
            Snapshot
        }

        pub(super) fn of_run(&self, _mark: &str) -> Vec<Process> {
            Vec::new()
        }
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
