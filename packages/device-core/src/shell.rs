//! `shell_run`: one command through the user's shell, as the user, with a
//! timeout, stdin closed and captured output capped. Given a [`Policy`], it runs
//! inside the OS sandbox (`sandbox.rs`) with a private temp folder; without one
//! (only when the user allowed unsandboxed commands) the approval prompt is the
//! only control.

use std::io::{self, Read};
#[cfg(unix)]
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::egress;
use super::sandbox::{Guard, NetworkTier, Policy};

/// Which shell a command line is given to. Only Windows has a choice; everywhere else every dialect is `sh -c`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Dialect {
    /// `cmd /C` on Windows, as the chat-side tools have always run.
    #[default]
    Native,
    /// PowerShell: `pwsh` when it is installed, else Windows PowerShell 5.1 ([`crate::powershell`]).
    PowerShell,
    /// Windows PowerShell 5.1 even where `pwsh` is installed (the tests run both).
    #[cfg(any(test, feature = "test-support"))]
    PowerShell51,
}

impl Dialect {
    /// Whether a sandboxed run in this dialect has a sandbox on Windows: only PowerShell (the first-party agent's tool) does; `cmd`,
    /// which the chat-side tools run, has none. The one place that says it.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(crate) fn has_windows_sandbox(self) -> bool {
        self != Dialect::Native
    }
}

#[derive(Debug)]
pub struct ShellOutput {
    pub exit_code: Option<i32>,
    pub output: String,
    pub timed_out: bool,
    pub truncated: bool,
    /// The command's own clock ran. False only for a run whose shell never said it was up (it was ended, as a failure to
    /// start, before it did); true for every other run, a Windows PowerShell run included once its shell signalled.
    #[doc(hidden)]
    pub started: bool,
}

type SpawnGate = Box<dyn Fn() -> Result<(), String>>;

thread_local! {
    static SPAWN_GATE: std::cell::RefCell<Option<SpawnGate>> = const { std::cell::RefCell::new(None) };
}

/// Runs `run` with `gate` asked right before every command it spawns on this thread: an error from `gate` refuses that
/// spawn with the error, and nothing is started.
pub fn with_spawn_gate<T>(
    gate: impl Fn() -> Result<(), String> + 'static,
    run: impl FnOnce() -> T,
) -> T {
    struct Restore(Option<SpawnGate>);

    impl Drop for Restore {
        fn drop(&mut self) {
            let previous = self.0.take();

            SPAWN_GATE.with(|gate| *gate.borrow_mut() = previous);
        }
    }

    let _restore = Restore(SPAWN_GATE.with(|slot| slot.borrow_mut().replace(Box::new(gate))));

    run()
}

/// How long a finished command may keep its output pipes open (a background child) before we return what we have.
const READER_GRACE: Duration = Duration::from_millis(500);

/// How long a unix reader waits for output before it checks whether it was told to stop.
const READER_POLL: Duration = Duration::from_millis(50);

/// Reads a stream to the end (so the child never blocks on a full pipe), keeping at most `cap` bytes of it: the head
/// (`store`) or the tail (`store_tail`). On unix the read waits in short slices, so the reader sees `stop` even while a
/// detached child still holds the pipe open.
#[cfg(unix)]
fn drain_with(
    mut stream: impl Read + AsRawFd + Send + 'static,
    buffer: Arc<Mutex<Capture>>,
    cap: usize,
    stop: Arc<AtomicBool>,
    keep: Keep,
) -> io::Result<thread::JoinHandle<()>> {
    thread::Builder::new().spawn(move || {
        crate::thread_hardening::this_thread();
        let mut chunk = [0u8; 8192];

        while !stop.load(Ordering::Relaxed) {
            let mut ready = libc::pollfd {
                fd: stream.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: `ready` is one valid pollfd for the whole call.
            let waited =
                unsafe { libc::poll(&mut ready, 1, READER_POLL.as_millis() as libc::c_int) };

            if waited < 0 {
                if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }

                break;
            }

            if waited == 0 {
                continue;
            }

            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => keep(&buffer, &chunk[..read], cap),
            }
        }
    })
}

#[cfg(not(unix))]
fn drain_with(
    mut stream: impl Read + Send + 'static,
    buffer: Arc<Mutex<Capture>>,
    cap: usize,
    _stop: Arc<AtomicBool>,
    keep: Keep,
) -> io::Result<thread::JoinHandle<()>> {
    thread::Builder::new().spawn(move || {
        crate::thread_hardening::this_thread();
        let mut chunk = [0u8; 8192];

        while let Ok(read) = stream.read(&mut chunk) {
            if read == 0 {
                break;
            }

            keep(&buffer, &chunk[..read], cap);
        }
    })
}

/// What a run's output is kept in: the bytes, whether some were left out, and how many were dropped from the front (so a
/// byte's place in the whole output is that count plus its index).
#[derive(Clone, Default)]
struct Capture {
    bytes: Vec<u8>,
    /// Some of the output did not fit.
    truncated: bool,
    /// How many bytes were dropped from the front of the tail.
    dropped: u64,
}

/// How a reader keeps what it read in its capped buffer.
type Keep = fn(&Mutex<Capture>, &[u8], usize);

/// Appends a chunk to the capped buffer, and records when some of it did not fit.
fn store(buffer: &Mutex<Capture>, chunk: &[u8], cap: usize) {
    let mut guard = buffer.lock().unwrap();
    let room = cap.saturating_sub(guard.bytes.len());

    if chunk.len() > room {
        guard.truncated = true;
    }

    let keep = chunk.len().min(room);
    guard.bytes.extend_from_slice(&chunk[..keep]);
}

/// Appends a chunk and keeps only the last `cap` bytes, recording when some were dropped from the front.
fn store_tail(buffer: &Mutex<Capture>, chunk: &[u8], cap: usize) {
    let mut guard = buffer.lock().unwrap();

    guard.bytes.extend_from_slice(chunk);

    if guard.bytes.len() > cap {
        let cut = guard.bytes.len() - cap;

        guard.bytes.drain(..cut);
        guard.truncated = true;
        guard.dropped += cut as u64;
    }
}

/// A kept tail as text, at most `cap` bytes long: a character the cut split at the front is dropped, not shown as a
/// replacement. Invalid bytes decode to U+FFFD, three bytes each, so the decoded text can outgrow `cap`; then its front
/// is cut at a character boundary. Returns whether anything was cut, beyond the bytes already dropped.
fn tail_text(bytes: &[u8], truncated: bool, cap: usize) -> (String, bool) {
    // A cut can split one character, which leaves at most three of its continuation bytes at the front. More than that is output
    // that never was a character (binary or Latin-1), and it decodes to replacement characters like the rest.
    let start = if truncated {
        bytes
            .iter()
            .take(3)
            .take_while(|byte| (**byte & 0xC0) == 0x80)
            .count()
    } else {
        0
    };
    let text = String::from_utf8_lossy(&bytes[start..]).into_owned();

    if text.len() <= cap {
        return (text, false);
    }

    let mut cut = text.len() - cap;

    while !text.is_char_boundary(cut) {
        cut += 1;
    }

    (text[cut..].to_owned(), true)
}

/// A private folder (owner-only), removed when it is dropped. A sandboxed command's own is the one place besides the
/// shared folders it may write; the first-party agent keeps the output it cut from a result in one.
pub(crate) struct TempDir(PathBuf);

impl TempDir {
    /// A new folder under the system's temp folder.
    pub(crate) fn new(prefix: &str) -> Result<TempDir, String> {
        TempDir::new_in(&std::env::temp_dir(), prefix)
    }

    /// A new folder in `base`, which is made when it is not there.
    pub(crate) fn new_in(base: &Path, prefix: &str) -> Result<TempDir, String> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos());
        // The clock alone can repeat (coarse on macOS) when two runs start together, so a counter makes it unique.
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let count = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = base.join(format!("{prefix}-{}-{nanos}-{count}", std::process::id()));
        #[cfg(unix)]
        let builder = {
            use std::os::unix::fs::DirBuilderExt;

            let mut builder = std::fs::DirBuilder::new();
            builder.mode(0o700);
            builder
        };
        #[cfg(not(unix))]
        let builder = std::fs::DirBuilder::new();

        std::fs::create_dir_all(base)
            .and_then(|()| builder.create(&path))
            .and_then(|()| std::fs::canonicalize(&path))
            .map(TempDir)
            .map_err(|error| format!("could not create the temp folder: {error}"))
    }

    /// The folder, by its real path.
    #[cfg_attr(not(feature = "agent"), allow(dead_code))]
    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Cache variables pointed into the run's temp folder, so tools that cache in
/// the (hidden, read-only) home folder still work sandboxed. `CARGO_HOME` and
/// `RUSTUP_HOME` are deliberately absent: they name the real toolchain.
pub(crate) const CACHE_VARS: &[(&str, &str)] = &[
    ("BUN_INSTALL_CACHE_DIR", "bun"),
    ("COREPACK_HOME", "corepack"),
    ("DENO_DIR", "deno"),
    ("GOCACHE", "go-build"),
    ("GOMODCACHE", "go-mod"),
    ("PIP_CACHE_DIR", "pip"),
    ("UV_CACHE_DIR", "uv"),
    ("UV_TOOL_DIR", "uv-tools"),
    ("XDG_CACHE_HOME", "xdg"),
    ("YARN_CACHE_FOLDER", "yarn"),
    ("npm_config_cache", "npm"),
];

/// The cache variables to set for a sandboxed run: each one under
/// `<temp>/cache/`, unless the user's own value already points inside a
/// shared folder (`roots`), which the sandbox lets it write.
pub(crate) fn cache_env(
    temp: &Path,
    roots: &[PathBuf],
    current: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Vec<(&'static str, PathBuf)> {
    CACHE_VARS
        .iter()
        .filter(|(name, _)| {
            !current(name).map(PathBuf::from).is_some_and(|value| {
                value.is_absolute() && roots.iter().any(|root| value.starts_with(root))
            })
        })
        .map(|(name, dir)| (*name, temp.join("cache").join(dir)))
        .collect()
}

/// The empty file a run's `GIT_CONFIG_GLOBAL` names, made in its temp folder.
pub(crate) const GIT_CONFIG_FILE: &str = "gitconfig";

/// The variables that give `git` a global configuration of the run's own, in the run's temp folder `temp`: an empty file
/// ([`GIT_CONFIG_FILE`]) for `GIT_CONFIG_GLOBAL`, and an `XDG_CONFIG_HOME` that holds nothing, where `git` looks for its
/// global ignore and attributes files. A sandboxed run cannot read the home folder, and the sandbox answers a read of
/// `~/.gitconfig` with a refusal, not with "no such file": `git` stops with "unable to access", and warns about
/// `~/.config/git/ignore` on every `status`. This states the absence the person's files already have for the run; it makes
/// none of the person's own configuration (credentials, signing, an identity) readable. The machine's SYSTEM file is left
/// alone (no `GIT_CONFIG_NOSYSTEM`): the sandbox never hid it, so filters, `core.autocrlf` and `safe.directory` in it still
/// apply. A `git` older than 2.32 does not know `GIT_CONFIG_GLOBAL` and behaves as before.
pub(crate) fn git_config_env(temp: &Path) -> Vec<(&'static str, std::ffi::OsString)> {
    empty_global_git_env(
        temp.join(GIT_CONFIG_FILE).into_os_string(),
        temp.join("config"),
    )
}

/// The one place that says what "git finds an empty global configuration" is made of: `GIT_CONFIG_GLOBAL` names `global`
/// and `XDG_CONFIG_HOME` names `config_home`, a folder that holds nothing. A shell run passes a file of its own, so
/// `git config --global key value` works and is lost with the run; a local MCP server passes `/dev/null` (see
/// `mcp::sandbox_env`), which is read as empty and never written.
pub(crate) fn empty_global_git_env(
    global: std::ffi::OsString,
    config_home: PathBuf,
) -> Vec<(&'static str, std::ffi::OsString)> {
    vec![
        ("GIT_CONFIG_GLOBAL", global),
        ("XDG_CONFIG_HOME", config_home.into_os_string()),
    ]
}

/// Whether a run is to use Windows PowerShell 5.1 even where `pwsh` is installed: only the tests ask.
#[cfg_attr(not(windows), allow(dead_code))]
fn classic_only(dialect: Dialect) -> bool {
    #[cfg(any(test, feature = "test-support"))]
    {
        dialect == Dialect::PowerShell51
    }
    #[cfg(not(any(test, feature = "test-support")))]
    {
        let _ = dialect;

        false
    }
}

/// The command for `line`, the sandbox guard, and what the shell's own module asks of the run (`None` for every shell that
/// asks nothing). `cleared` is whether the run's environment is cleared.
fn command(
    line: &str,
    policy: Option<&Policy>,
    dialect: Dialect,
    cleared: bool,
) -> Result<(Command, Guard, Option<crate::powershell::Launch>), String> {
    #[cfg(windows)]
    {
        // Only the first-party agent's PowerShell has a sandbox on Windows (`winconfine/`, applied in `spawn`).
        if policy.is_some() && !dialect.has_windows_sandbox() {
            return Err(crate::sandbox::NO_SANDBOX.into());
        }

        if dialect != Dialect::Native {
            let launch = crate::powershell::launch(line, classic_only(dialect), cleared)?;
            let mut command = Command::new(&launch.program);

            command.args(&launch.args);

            return Ok((command, Guard::default(), Some(launch)));
        }

        let mut command = Command::new("cmd");
        command.args(["/C", line]);
        Ok((command, Guard::default(), None))
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;

        // Every dialect is `sh` here, and none of them asks anything of the run.
        let _ = (dialect, cleared);

        // `sh` is looked up on PATH; the sandboxed macOS shell is `sandbox-exec`'s, by absolute path.
        let program = if cfg!(target_os = "macos") {
            "/bin/sh"
        } else {
            "sh"
        };
        let (mut command, guard) = match policy {
            Some(policy) => super::sandbox::sandboxed_command(policy, program, &["-c", line])?,
            None => {
                let mut command = Command::new("sh");

                command.args(["-c", line]);

                (command, Guard::default())
            }
        };

        // Its own process group, so a timeout kills everything it started. The lifeline depends on it too: its watchdog
        // ([`LIFELINE_WATCHDOG`], set up in `spawn`) runs `kill 0`, which without this would kill this process's own group.
        command.process_group(0);

        // A subreaper keeps what the command double-forks in its tree, for `kill_descendants`, instead of handing it to init.
        // The attribute survives `exec`.
        #[cfg(target_os = "linux")]
        // SAFETY: only `prctl`, which is safe between `fork` and `exec`.
        unsafe {
            command.pre_exec(|| {
                if libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }

                Ok(())
            });
        }

        Ok((command, guard, None))
    }
}

/// Where there are no Job Objects a run has none: the type is there so that the code that holds one reads the same.
#[cfg(not(windows))]
struct Job;

#[cfg(not(windows))]
impl Job {
    fn terminate(&self) {}
}

#[cfg(windows)]
use crate::winsys::Job;

/// Windows: puts the run's process in a job of its own (kill-on-close, a 4 GiB memory limit), or `None` when it cannot be.
#[cfg(windows)]
fn job_for(child: &Child) -> Option<std::sync::Arc<Job>> {
    use std::os::windows::io::AsRawHandle;

    let job = Job::new(true).ok()?;

    job.assign(child.as_raw_handle() as _).ok()?;

    Some(std::sync::Arc::new(job))
}

#[cfg(not(windows))]
fn job_for(_child: &Child) -> Option<std::sync::Arc<Job>> {
    None
}

/// How long a run whose shell says when it is up may take to say it before the shell is called not started, counted apart
/// from the command's own timeout (a Windows PowerShell 5.1 start took 17 to 40 s on a loaded CI machine).
const SHELL_START_LIMIT: Duration = Duration::from_secs(120);

/// A run's two clocks. The command's timeout counts from when it started: from the spawn, or for a shell that says when
/// it is up, from that signal; the shell's own start has the limit [`SHELL_START_LIMIT`]. Plain data and the instants it is
/// given, so its tests never wait.
struct RunClock {
    spawned_at: Instant,
    started: Option<Instant>,
    timeout: Duration,
}

/// Why a [`RunClock`] ran out.
#[derive(Debug, PartialEq, Eq)]
enum Expired {
    /// The command ran for its whole timeout.
    Timeout,
    /// The shell did not say it was up within [`SHELL_START_LIMIT`].
    NotStarted,
}

impl RunClock {
    fn new(spawned_at: Instant, timeout: Duration, awaiting_start: bool) -> RunClock {
        RunClock {
            spawned_at,
            started: (!awaiting_start).then_some(spawned_at),
            timeout,
        }
    }

    /// Whether the run has run out at `now`, given whether its shell is still to say it is up. The command's clock starts at
    /// the first poll that finds the shell up.
    fn poll(&mut self, now: Instant, awaiting_start: bool) -> Option<Expired> {
        if self.started.is_none() && !awaiting_start {
            self.started = Some(now);
        }

        match self.started {
            Some(at) if now.saturating_duration_since(at) >= self.timeout => Some(Expired::Timeout),
            None if now.saturating_duration_since(self.spawned_at) >= SHELL_START_LIMIT => {
                Some(Expired::NotStarted)
            }
            _ => None,
        }
    }

    fn started(&self) -> bool {
        self.started.is_some()
    }

    /// The shell exited as a shell that ran its command does, without the signal ever having been seen (its marker was removed).
    fn mark_started(&mut self, now: Instant) {
        self.started.get_or_insert(now);
    }
}

/// What the shell's module asks to be done with a run's result.
struct Post {
    clean: fn(&str) -> String,
    why_not_run: fn(Option<i32>, &str) -> Option<crate::powershell::NotRun>,
}

impl Post {
    /// Why the command was not run, for a shell that exited with `exit` writing `written`: only when it never signalled that it was
    /// up. (A command's own `exit` of one of the shell's codes, after the signal, is its own.)
    fn not_run(
        &self,
        signalled: bool,
        exit: Option<i32>,
        written: &str,
    ) -> Option<crate::powershell::NotRun> {
        if signalled {
            return None;
        }

        (self.why_not_run)(exit, &(self.clean)(written))
    }
}

/// Why a command could not be started in the sandbox, as opposed to anything else that can stop a start: the caller may run it
/// without one when the person allowed that.
enum SpawnError {
    #[cfg_attr(not(windows), allow(dead_code))]
    Confinement(String),
    Other(String),
}

impl SpawnError {
    /// The error as the caller reports it, where there is no way to run without the sandbox.
    fn into_text(self) -> String {
        match self {
            SpawnError::Confinement(reason) => crate::sandbox::confinement_refusal(&reason),
            SpawnError::Other(error) => error,
        }
    }
}

impl From<String> for SpawnError {
    fn from(error: String) -> SpawnError {
        SpawnError::Other(error)
    }
}

/// Why a shell that never signalled was ended: a signal that is a file can be removed by the command it was meant to prove the start
/// of, so the words do not claim the command did not run then.
fn not_up_note(removable: bool) -> String {
    if removable {
        format!(
            "the shell did not say it was up within {} s, so it was ended (a command that removes the file it is told to create for this could have run)",
            SHELL_START_LIMIT.as_secs()
        )
    } else {
        format!(
            "the shell did not start within {} s, so the command was not run",
            SHELL_START_LIMIT.as_secs()
        )
    }
}

/// Why a command was never run, when it was not: its shell did not come up in time (`not_up`), or came up and exited without having
/// signalled and said why (the signal is the proof the command ran). `written` is what the shell wrote.
fn not_run_note(
    spawned: &Spawned,
    not_up: bool,
    status: Option<std::process::ExitStatus>,
    written: &str,
    cwd: &Path,
) -> Option<String> {
    if not_up {
        return Some(not_up_note(spawned.start_signal_removable()));
    }

    spawned
        .post
        .as_ref()?
        .not_run(
            !spawned.awaiting_start(),
            status.and_then(|status| status.code()),
            written,
        )
        .map(|reason| match reason {
            crate::powershell::NotRun::Folder(note) => entering_note(note, cwd),
            crate::powershell::NotRun::Signal(note) => note,
        })
}

/// The note of a shell that could not enter its working folder, finished: with the cause when the confinement knows it (Windows,
/// Tier B), else as the shell said it.
#[cfg(windows)]
fn entering_note(note: String, cwd: &Path) -> String {
    crate::winconfine::entering_note(note, cwd)
}

#[cfg(not(windows))]
fn entering_note(note: String, _cwd: &Path) -> String {
    note
}

/// Starts a command, falling back to a run without the sandbox only where the plan allows it (`SpawnSpec::fallback_unsandboxed`):
/// the second value is the note the output must open with then. Every other failure, and a confinement failure with the setting on,
/// is the refusal.
fn spawn_or_fall_back(
    line: &str,
    cwd: &Path,
    spec: &SpawnSpec,
    env: &[(String, String)],
) -> Result<(Spawned, Option<String>), String> {
    match spawn(line, cwd, spec, env) {
        Ok(spawned) => Ok((spawned, None)),
        Err(SpawnError::Confinement(reason)) if spec.fallback_unsandboxed => {
            let unconfined = SpawnSpec {
                sandbox: None,
                clear_env: true,
                ..*spec
            };

            spawn(line, cwd, &unconfined, env)
                .map(|spawned| {
                    (
                        spawned,
                        Some(crate::sandbox::confinement_fallback_note(&reason)),
                    )
                })
                .map_err(SpawnError::into_text)
        }
        Err(error) => Err(error.into_text()),
    }
}

/// The runs in flight (their process groups), so a host that is told to stop can end them: only the thread that
/// started a run enforces its timeout, and that thread dies with the host. Once stopping, a run that registers late
/// is killed on the spot.
#[cfg(unix)]
static RUNNING: Mutex<Running> = Mutex::new(Running {
    pids: Vec::new(),
    stopping: false,
});

#[cfg(unix)]
struct Running {
    pids: Vec<u32>,
    stopping: bool,
}

/// Notes a run's group while it lives and forgets it however the run ends.
#[cfg(unix)]
pub struct Tracked(u32);

#[cfg(unix)]
impl Tracked {
    pub fn new(pid: u32) -> Self {
        let mut running = RUNNING.lock().unwrap();

        running.pids.push(pid);

        if running.stopping {
            kill_group(pid);
        }

        Tracked(pid)
    }
}

#[cfg(unix)]
impl Drop for Tracked {
    fn drop(&mut self) {
        RUNNING.lock().unwrap().pids.retain(|pid| *pid != self.0);
    }
}

/// Kills the process group `process_group(0)` made for a run and, on Linux and macOS, every descendant that left it. `pid`
/// must be unreaped, so it and its group are still the run's. The result is not checked: ESRCH means it ended.
#[cfg(unix)]
fn kill_group(pid: u32) {
    // SAFETY: plain syscalls with no memory arguments; the group is one this process made.
    unsafe {
        // Stopped first, so the group forks nothing while its tree is walked.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        libc::kill(-(pid as libc::pid_t), libc::SIGSTOP);
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        kill_descendants(pid);
        libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
    }
}

/// How many times `kill_descendants` walks the tree at most.
#[cfg(any(target_os = "linux", target_os = "macos"))]
const DESCENDANT_PASSES: usize = 64;

/// Every descendant of `root` among `processes` (`(pid, parent)` pairs), as `(pid, parent)`, each parent before its
/// children. A pid is taken once, so a list read while processes come and go cannot make the walk loop.
#[cfg(any(target_os = "linux", target_os = "macos", all(test, unix)))]
fn descendants_of(root: u32, processes: &[(u32, u32)]) -> Vec<(u32, u32)> {
    let mut seen = std::collections::HashSet::from([root]);
    let mut tree = Vec::new();
    let mut parent = root;
    let mut next = 0;

    loop {
        for &(pid, ppid) in processes {
            if ppid == parent && seen.insert(pid) {
                tree.push((pid, parent));
            }
        }

        let Some(&(pid, _)) = tree.get(next) else {
            return tree;
        };

        next += 1;
        parent = pid;
    }
}

/// Every process as `(pid, parent, alive)`, from `/proc`. A zombie is listed, not alive: it still links its children until
/// it is reaped.
#[cfg(target_os = "linux")]
fn processes() -> Vec<(u32, u32, bool)> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };

    entries
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<u32>().ok())
        .filter_map(|pid| {
            let (parent, alive) = process_parent(pid)?;

            Some((pid, parent, alive))
        })
        .collect()
}

/// A process's parent and whether it is alive, from `/proc/<pid>/stat`. The name in parentheses can hold anything, so the
/// fields are read after its last `)`.
#[cfg(target_os = "linux")]
fn process_parent(pid: u32) -> Option<(u32, bool)> {
    parent_from_stat(&std::fs::read(format!("/proc/{pid}/stat")).ok()?)
}

/// The parent and liveness from a `/proc/<pid>/stat` line. The name in parentheses may hold any bytes (a process can name
/// itself with bytes that are not UTF-8), so the line is cut at its last `)`, and only the fields after it are read.
#[cfg(target_os = "linux")]
fn parent_from_stat(stat: &[u8]) -> Option<(u32, bool)> {
    let close = stat.iter().rposition(|&byte| byte == b')')?;
    let rest = std::str::from_utf8(stat.get(close + 1..)?).ok()?;
    let mut fields = rest.split_whitespace();
    let state = fields.next()?;
    let parent = fields.next()?.parse().ok()?;

    Some((parent, !matches!(state, "Z" | "X")))
}

/// Sends `signal` to `pid` if its parent is still `parent`. Through a pidfd where there is one, so the check and the signal name
/// the same process even if `pid` is reused in between.
#[cfg(target_os = "linux")]
fn signal_child_of(pid: u32, parent: u32, signal: libc::c_int) {
    // SAFETY: plain syscalls with integer arguments and a null `siginfo`; the descriptor is closed once.
    unsafe {
        let fd = libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) as libc::c_int;
        let still = process_parent(pid).is_some_and(|(now, _)| now == parent);

        if fd < 0 {
            if still {
                libc::kill(pid as libc::pid_t, signal);
            }

            return;
        }

        if still {
            libc::syscall(
                libc::SYS_pidfd_send_signal,
                fd,
                signal,
                std::ptr::null::<libc::siginfo_t>(),
                0,
            );
        }

        libc::close(fd);
    }
}

/// Every process as `(pid, parent, alive)`, from `proc_listallpids`. A zombie is listed, not alive.
#[cfg(target_os = "macos")]
fn processes() -> Vec<(u32, u32, bool)> {
    // SAFETY: a null buffer only asks how many pids there are.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };

    if count <= 0 {
        return Vec::new();
    }

    // Room for what starts between the two calls.
    let mut pids: Vec<libc::pid_t> = vec![0; count as usize + 64];
    // SAFETY: the buffer and its size in bytes describe `pids`, which outlives the call.
    let filled = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr().cast(),
            (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int,
        )
    };

    pids.truncate(filled.max(0) as usize);
    pids.into_iter()
        .filter_map(|pid| {
            let pid = u32::try_from(pid).ok()?;
            let (parent, alive) = process_parent(pid)?;

            Some((pid, parent, alive))
        })
        .collect()
}

/// A process's parent and whether it is alive, from `proc_pidinfo`.
#[cfg(target_os = "macos")]
pub(crate) fn process_parent(pid: u32) -> Option<(u32, bool)> {
    let size = std::mem::size_of::<libc::proc_bsdshortinfo>() as libc::c_int;
    // SAFETY: `info` is a plain out-parameter, zeroed first, and `size` is its size.
    let mut info: libc::proc_bsdshortinfo = unsafe { std::mem::zeroed() };
    let read = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDT_SHORTBSDINFO,
            0,
            std::ptr::addr_of_mut!(info).cast(),
            size,
        )
    };

    (read == size).then_some((info.pbsi_ppid, info.pbsi_status != libc::SZOMB))
}

/// Sends `signal` to `pid` if its parent is still `parent`. macOS has no pidfd, so the check and the signal name `pid`, not a
/// process: one that exits and whose pid is taken by a new process of the same parent between the two would be hit.
/// An accepted risk: the window is two syscalls, and the parent is a stopped process of the run.
#[cfg(target_os = "macos")]
fn signal_child_of(pid: u32, parent: u32, signal: libc::c_int) {
    if process_parent(pid).is_some_and(|(now, _)| now == parent) {
        // SAFETY: a plain syscall with integer arguments.
        unsafe {
            libc::kill(pid as libc::pid_t, signal);
        }
    }
}

/// Kills every live descendant of `root`, which must be unreaped. One that started its own session (`setsid`) left the
/// process group but not this tree. On Linux the shell is a subreaper, so one whose parent ended is re-parented to the
/// shell, not to init. macOS has no subreaper: one whose parent ended belongs to launchd and is not reached. Walks again
/// until a walk finds no one new: a process with SIGKILL pending cannot fork, so what it forked before shows up in the
/// next walk.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn kill_descendants(root: u32) {
    let mut signalled = std::collections::HashSet::new();

    for _ in 0..DESCENDANT_PASSES {
        let processes = processes();
        let pairs: Vec<(u32, u32)> = processes
            .iter()
            .map(|&(pid, parent, _)| (pid, parent))
            .collect();
        let dead: std::collections::HashSet<u32> = processes
            .iter()
            .filter(|&&(_, _, alive)| !alive)
            .map(|&(pid, _, _)| pid)
            .collect();
        let mut found = false;
        let tree = descendants_of(root, &pairs);

        // Every process in the tree is stopped before any is killed. Killing a child first lets its parent run on until its own
        // kill lands, and a parent that does so can still act: a shell whose `sleep` was killed runs its next command. A stopped
        // process runs nothing, and its parent cannot exit to re-parent it while it is stopped, so the parent check still holds.
        for &(pid, parent) in &tree {
            if !dead.contains(&pid) {
                signal_child_of(pid, parent, libc::SIGSTOP);
            }
        }

        // Children before their parents: a parent killed first re-parents its child, and the parent check then refuses it.
        for (pid, parent) in tree.into_iter().rev() {
            // By parent too: one re-parented after a walk found it was not signalled, and is tried again under its new parent.
            if !dead.contains(&pid) && signalled.insert((pid, parent)) {
                signal_child_of(pid, parent, libc::SIGKILL);
                found = true;
            }
        }

        if !found {
            return;
        }
    }
}

/// Kills every run in flight, background children included, and every run that starts from now on. For a host that
/// was told to stop. On Linux and macOS that includes a descendant that left the run's process group (`setsid`) while
/// the run's shell lives (on macOS, only while its own parent lives too); elsewhere the group is the only handle there is.
#[cfg(unix)]
pub fn kill_running() {
    let mut running = RUNNING.lock().unwrap();

    running.stopping = true;

    for pid in &running.pids {
        kill_group(*pid);
    }

    drop(running);

    // What left the group and the tree of a coding agent or a terminal.
    crate::agent_run::kill_all();
}

/// Whether the child has exited. On Unix the child is left unreaped (`WNOWAIT`), so its process group id stays reserved until the
/// caller signals the group and reaps it with `wait`.
fn has_exited(child: &mut Child) -> std::io::Result<bool> {
    #[cfg(unix)]
    {
        // SAFETY: `info` is a plain out-parameter, zeroed first; `WNOWAIT` keeps an exited child a zombie for the caller to reap.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                child.id() as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };

        if rc == -1 {
            return Err(std::io::Error::last_os_error());
        }

        // SAFETY: the call above filled `info`; a zero pid means no state change yet.
        Ok(unsafe { info.si_pid() } != 0)
    }

    #[cfg(not(unix))]
    {
        Ok(child.try_wait()?.is_some())
    }
}

fn kill_tree(child: &mut Child) {
    // Signalled directly: an external `kill` can fail on Linux and leave a background child running, and nothing would notice.
    #[cfg(unix)]
    kill_group(child.id());

    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }

    let _ = child.kill();
}

/// The only variables a sandboxed command inherits. Everything else (IPC
/// sockets, agents, tokens) is dropped; the run's own temp and cache folders are
/// added on top by `run`.
const SANDBOX_ENV: &[&str] = &[
    "PATH",
    "HOME",
    "LANG",
    "TERM",
    // Set only in a coding agent's own process: what its commands leave behind ends with it (`agent_run.rs`).
    #[cfg(unix)]
    crate::agent_run::MARK,
];

/// What a Windows program needs to start at all, besides [`SANDBOX_ENV`]: the system folder (Winsock, the loader and
/// PowerShell fail without it), the shell's own variables, and where the person's profile and temp folder are. Paths and
/// names only, never a credential. Names are matched without regard to case by the system.
#[cfg(windows)]
#[doc(hidden)]
pub const WINDOWS_ENV: &[&str] = &[
    "SystemRoot",
    "windir",
    "SystemDrive",
    "ComSpec",
    "PATHEXT",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "CommonProgramFiles",
    "CommonProgramFiles(x86)",
    "CommonProgramW6432",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "USERNAME",
    "USERDOMAIN",
    "TEMP",
    "TMP",
    // A file path (never a secret): a prebuilt module-analysis cache the machine has, which Windows PowerShell 5.1 uses
    // instead of reading every module manifest. Kept only where the parent has one.
    "PSModuleAnalysisCachePath",
];
#[cfg(not(windows))]
#[doc(hidden)]
pub const WINDOWS_ENV: &[&str] = &[];

/// What a command starts with, so that this process's end, however it comes (a crash or a kill that no handler sees), ends
/// the command too: a subshell in the command's own process group reads descriptor 3 until this process's end of the pipe is
/// gone and then kills the group (`kill -s KILL 0` signals the sender's own group). It is forked twice, so it is not a job
/// of the command's shell and a `wait` in the command does not wait for it; `read` is built in, so no `PATH` can fail it;
/// and it holds none of the command's output. The shell then closes its own descriptor 3.
///
/// Two things it relies on. The command leads its own process group (`process_group(0)` in [`command`]), or `kill 0` reaches
/// this process. And descriptor 3 reaches the shell: without it `read` fails at once and the command is killed as it starts,
/// so a sandbox step that closes descriptors, before or during `exec`, must leave 3 open.
#[cfg(unix)]
const LIFELINE_WATCHDOG: &str =
    "( ( read -r _ <&3; kill -s KILL 0 ) & ) >/dev/null 2>&1; exec 3<&-";

/// The line with the watchdog in front, and the pipe it reads: its write end stays with the run (close-on-exec, so no
/// command inherits it), its read end becomes descriptor 3 of the shell.
#[cfg(unix)]
fn lifeline_for(
    line: &str,
) -> Result<(String, (std::io::PipeReader, std::io::PipeWriter)), String> {
    let pipe = std::io::pipe().map_err(|error| format!("could not make the lifeline: {error}"))?;

    Ok((format!("{LIFELINE_WATCHDOG}\n{line}"), pipe))
}

/// In the child, before `exec`: the read end of the lifeline as descriptor 3, open across `exec`.
#[cfg(unix)]
pub(crate) fn give_lifeline(fd: std::os::fd::RawFd) -> std::io::Result<()> {
    // SAFETY: plain system calls on descriptors this process owns.
    let done = unsafe {
        if fd == 3 {
            libc::fcntl(3, libc::F_SETFD, 0)
        } else {
            libc::dup2(fd, 3)
        }
    };

    if done < 0 {
        return Err(std::io::Error::last_os_error());
    }

    Ok(())
}

/// A started command and what must outlive it: its temp folder, the network filter and the sandbox guard. Each is
/// dropped only after the command (and its process group) has ended.
struct Spawned {
    child: Child,
    /// The network filter of a sandboxed `Dependencies` run; the single place such a program may connect to.
    proxy: Option<egress::Proxy>,
    #[cfg(unix)]
    tracked: Option<Tracked>,
    /// A terminal's: what it started ends with it, also what left its group and tree.
    #[cfg(unix)]
    marked: Option<Marked>,
    /// The run's job, shared with the [`Group`] that may end it from another thread; `None` where there are no jobs.
    job: Option<std::sync::Arc<Job>>,
    /// A shell's start signal (Windows PowerShell); `None` for every other run, whose clock starts at the spawn.
    #[cfg(windows)]
    start: Option<StartSignal>,
    /// The confinement's launch files, which the launcher reads: removed with the run.
    #[cfg(windows)]
    _launch: Option<crate::winconfine::Wrapped>,
    /// What the shell's module asks to be done with the result.
    post: Option<Post>,
    /// The write end of the lifeline (see [`lifeline_for`]): held until the run is over, closed by whatever ends this process.
    #[cfg(unix)]
    _lifeline: std::io::PipeWriter,
    // Dropped last (fields drop in order): the Landlock ruleset and the temp folder the command may still use.
    _guard: Guard,
    _temp: Option<TempDir>,
}

/// The mark of a terminal's processes ([`crate::agent_run`]). Those that are left end when it is dropped: with a grace when the
/// command ended by itself, at once when it was killed.
#[cfg(unix)]
struct Marked {
    killed: bool,
    mark: String,
}

#[cfg(unix)]
impl Drop for Marked {
    fn drop(&mut self) {
        if self.killed {
            crate::agent_run::kill(&self.mark);
        } else {
            crate::agent_run::end(&self.mark, crate::agent_run::LEFT_GRACE);
        }
    }
}

/// How a Windows PowerShell run says it is up: a named event, or (inside the confinement, where a named object of the agent
/// cannot be opened) a file its shell creates in the run's private folder.
#[cfg(windows)]
enum StartSignal {
    Event(crate::winsys::StartEvent),
    /// The file, and whether it was ever seen: a command can delete the file it was told to create, so once seen the signal stays
    /// signalled, whatever the folder holds afterwards.
    File(PathBuf, AtomicBool),
}

#[cfg(windows)]
impl StartSignal {
    fn is_set(&self) -> bool {
        match self {
            StartSignal::Event(event) => event.is_set(),
            StartSignal::File(path, seen) => {
                seen.load(Ordering::Relaxed)
                    || (path.exists() && {
                        seen.store(true, Ordering::Relaxed);
                        true
                    })
            }
        }
    }

    /// Whether a command could have removed the signal itself (it is a file in the folder the command may write).
    fn removable(&self) -> bool {
        matches!(self, StartSignal::File(..))
    }
}

impl Spawned {
    /// Ends the command and everything it started. With a job (Windows) the job is terminated: every process in it, and no
    /// process can leave it, which `taskkill /T` could not promise, since it walks parent links that a dead parent breaks
    /// (and no `taskkill` process is started, which costs a start of its own on every command).
    fn kill(&mut self) {
        if let Some(job) = &self.job {
            job.terminate();

            let _ = self.child.kill();

            return;
        }

        kill_tree(&mut self.child);
    }

    /// Whether the start signal is a file the command itself could have deleted.
    fn start_signal_removable(&self) -> bool {
        #[cfg(windows)]
        {
            self.start.as_ref().is_some_and(StartSignal::removable)
        }
        #[cfg(not(windows))]
        {
            false
        }
    }

    /// Whether the command's own clock has not started because its shell has not said it is up.
    fn awaiting_start(&self) -> bool {
        #[cfg(windows)]
        {
            self.start.as_ref().is_some_and(|signal| !signal.is_set())
        }
        #[cfg(not(windows))]
        {
            false
        }
    }
}

/// The file of the AppImage the desktop app runs from, on Linux. It stays in the app's own environment, where its updater looks for it; a program
/// of the person's that inherits it takes the file for its own.
pub(crate) const APP_IMAGE: &str = "APPIMAGE";

/// The variables a cleared run keeps, with the values this process has: [`SANDBOX_ENV`], and on Windows [`WINDOWS_ENV`].
fn cleared_environment() -> Vec<(&'static str, std::ffi::OsString)> {
    SANDBOX_ENV
        .iter()
        .chain(WINDOWS_ENV)
        .filter_map(|name| std::env::var_os(name).map(|value| (*name, value)))
        .collect()
}

/// A new private folder for one sandboxed run: where the confinement says (Tier B granted a folder of its own to its profile),
/// else under the system's temp folder. `launcher` is whether the confinement's launcher starts the run (Windows).
fn run_temp(policy: &Policy, launcher: bool) -> Result<TempDir, SpawnError> {
    #[cfg(windows)]
    if launcher {
        if let Some(base) = crate::winconfine::temp_base(policy).map_err(SpawnError::Confinement)? {
            return Ok(TempDir::new_in(&base, "neore-shell")?);
        }
    }

    let _ = (policy, launcher);

    Ok(TempDir::new("neore-shell")?)
}

/// Starts `line` in `cwd` with stdout and stderr piped and stdin closed. With a `sandbox` policy it starts confined or
/// not at all. `env` is set on top of the allowlist and under the run's own temp, cache and proxy variables, which win.
fn spawn(
    line: &str,
    cwd: &Path,
    spec: &SpawnSpec,
    env: &[(String, String)],
) -> Result<Spawned, SpawnError> {
    let SpawnSpec {
        sandbox,
        clear_env,
        dialect,
        require_job,
        ..
    } = *spec;
    // Decided once: on Windows a sandboxed run is started by the confinement's launcher (the standard library cannot start a process
    // with the container's attribute), and every step that differs for it asks this one fact.
    let launcher = cfg!(windows) && sandbox.is_some();
    let temp = sandbox
        .map(|policy| run_temp(policy, launcher))
        .transpose()?;
    // Lives until the run ends. Only a sandboxed `Dependencies` run has one: it is the single place such a
    // program may connect to.
    let proxy = match sandbox {
        Some(policy) if policy.network == NetworkTier::Dependencies => Some(
            egress::Proxy::start()
                .map_err(|error| format!("could not start the network filter: {error}"))?,
        ),
        _ => None,
    };
    let policy = sandbox.zip(temp.as_ref()).map(|(policy, temp)| {
        let mut policy = policy.clone();

        policy.writable.push(temp.0.clone());
        policy.proxy_port = proxy.as_ref().map(egress::Proxy::port);
        policy
    });
    #[cfg(unix)]
    let (line, lifeline) = lifeline_for(line)?;
    #[cfg(unix)]
    let line = line.as_str();
    // Holds the Landlock ruleset open until the child has it; closed with the run.
    let cleared = sandbox.is_some() || clear_env;
    let (mut command, guard, launch) = command(line, policy.as_ref(), dialect, cleared)?;
    let program = command.get_program().to_string_lossy().into_owned();

    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::process::CommandExt;

        let fd = lifeline.0.as_raw_fd();

        // SAFETY: only `fcntl` and `dup2`, which are safe between `fork` and `exec`. Registered after the sandbox's own step,
        // so a ruleset descriptor that is number 3 has done its work before it is replaced.
        unsafe {
            command.pre_exec(move || give_lifeline(fd));
        }
    }

    if cleared {
        // An allowlist, not the user's environment: no D-Bus, ssh-agent, GPG or runtime-dir variables that point at
        // IPC, and none of a parent's secrets. A caller can ask for it without a sandbox (`clear_env`); nothing
        // asks for less than a sandboxed run gets.
        command.env_clear();

        command.envs(cleared_environment());

        // What the shell's own module wants set in a cleared environment.
        if let Some(launch) = &launch {
            command.envs(launch.env.iter().map(|(name, value)| (name, value)));
        }
    } else {
        command.env_remove(APP_IMAGE);
    }

    command.envs(env.iter().map(|(name, value)| (name, value)));

    if let Some((temp, sandbox)) = temp.as_ref().zip(sandbox) {
        // The ordinary form of the folder: a program on Windows does not take the verbatim one (`\\?\C:\…`) as its temp folder.
        let folder = crate::winpath::plain(&temp.0);

        command
            .env("TMPDIR", &folder)
            .env("TMP", &folder)
            .env("TEMP", &folder)
            .envs(cache_env(&folder, &sandbox.writable, |name| {
                std::env::var_os(name)
            }));

        // Made here, outside the confinement, empty: `git` reads it, and `git config --global` may write it (lost with the folder). A file that cannot be made leaves `git` as it was.
        if sandbox.own_git_config && std::fs::File::create(folder.join(GIT_CONFIG_FILE)).is_ok() {
            command.envs(git_config_env(&folder));
        }
    }

    if let Some(proxy) = &proxy {
        command.envs(egress::proxy_env(proxy.port()));
    }

    // A shell that says when it is up is told the name of the event to signal. A start event that cannot be made is a run that
    // is not started: the clock would otherwise count the shell's start as the command's time. Inside the confinement a named
    // object of this process is out of the shell's reach, so there it is told a file in the run's private folder to create.
    #[cfg(windows)]
    let start = match (&launch, &temp) {
        (Some(launch), Some(temp)) if launcher => {
            let file = crate::winpath::plain(&temp.0.join("shell-started"));

            command.env(launch.start_file_variable, &file);
            command.env(launch.cwd_variable, crate::winpath::plain(cwd));

            Some(StartSignal::File(file, AtomicBool::new(false)))
        }
        (Some(launch), _) => {
            let (event, name) = crate::winsys::StartEvent::new()?;

            command.env(launch.start_variable, name);

            Some(StartSignal::Event(event))
        }
        (None, _) => None,
    };

    SPAWN_GATE.with(|gate| gate.borrow().as_ref().map_or(Ok(()), |gate| gate()))?;

    // Windows, sandboxed: the command is started by the confinement's launcher, with this command's program, arguments and
    // environment in its launch file; what is spawned below is the launcher, with the run's pipes.
    #[cfg(windows)]
    let (mut command, wrapped) = match policy.as_ref().filter(|_| launcher) {
        Some(policy) => {
            let wrapped =
                crate::winconfine::wrap(&command, policy, cwd).map_err(SpawnError::Confinement)?;
            let mut starter = Command::new(&wrapped.launcher);

            starter.args(&wrapped.args).env_clear();
            starter.envs(cleared_environment());

            (starter, Some(wrapped))
        }
        None => (command, None),
    };

    // Windows: the ordinary form of the folder, which `cmd`, git and node accept as a current folder (a verbatim one is not).
    let spawned = command
        .current_dir(crate::winpath::plain(cwd))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();

    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut child = spawned.map_err(|error| match sandbox {
        Some(_) => format!("could not start the sandboxed shell: {error}"),
        None => format!("could not start {program}: {error}"),
    })?;
    let job = job_for(&child);

    // A caller that needs the tree held (the first-party agent's tools) gets a command that is ended, not run without its job.
    #[cfg(windows)]
    if require_job && job.is_none() {
        let _ = child.kill();
        let _ = child.wait();

        return Err(SpawnError::Other("the command could not be placed in a job that ends it with its processes, so it was not run".into()));
    }

    #[cfg(not(windows))]
    let _ = require_job;

    #[cfg(unix)]
    let tracked = Some(Tracked::new(child.id()));

    Ok(Spawned {
        child,
        proxy,
        #[cfg(unix)]
        _lifeline: lifeline.1,
        #[cfg(unix)]
        tracked,
        #[cfg(unix)]
        marked: None,
        job,
        #[cfg(windows)]
        start,
        #[cfg(windows)]
        _launch: wrapped,
        post: launch.map(|launch| Post {
            clean: launch.clean,
            why_not_run: launch.why_not_run,
        }),
        _guard: guard,
        _temp: temp,
    })
}

/// Waits out the readers of a command that ended: up to [`READER_GRACE`], since a background child can inherit stdout
/// and hold the pipe open after the shell exits. Readers still open see `stop` within one poll slice and exit.
fn finish_readers<const N: usize>(readers: [thread::JoinHandle<()>; N], stop: &AtomicBool) {
    let deadline = Instant::now() + READER_GRACE;

    for reader in &readers {
        while !reader.is_finished() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
    }

    stop.store(true, Ordering::Relaxed);

    // A unix reader leaves within one poll slice of `stop`, so joining it cannot wait on a child that holds the pipe. A reader
    // left running here would append output after the caller had published the command's end.
    #[cfg(unix)]
    for reader in readers {
        let _ = reader.join();
    }

    #[cfg(not(unix))]
    for reader in readers {
        if reader.is_finished() {
            let _ = reader.join();
        }
    }
}

/// Ends a command whose reader or watcher thread could not start, the way an ended one is: its tree is killed, the group
/// released, the shell reaped and the readers that did start stopped, so nothing is left running.
fn abandon<const N: usize>(
    spawned: &mut Spawned,
    readers: [thread::JoinHandle<()>; N],
    stop: &AtomicBool,
) {
    spawned.kill();
    #[cfg(unix)]
    drop(spawned.tracked.take());
    let _ = spawned.child.wait();
    #[cfg(unix)]
    drop(spawned.marked.take());
    finish_readers(readers, stop);
}

/// Starts the readers of a spawned command's stdout and stderr. When one cannot start, the command is ended first.
fn read_output(
    spawned: &mut Spawned,
    buffer: &Arc<Mutex<Capture>>,
    cap: usize,
    stop: &Arc<AtomicBool>,
    keep: Keep,
) -> Result<[thread::JoinHandle<()>; 2], String> {
    let stdout = spawned.child.stdout.take().expect("piped");
    let stdout = match drain_with(stdout, buffer.clone(), cap, stop.clone(), keep) {
        Ok(reader) => reader,
        Err(error) => {
            abandon(spawned, [], stop);
            return Err(format!("could not start the stdout reader: {error}"));
        }
    };
    let stderr = spawned.child.stderr.take().expect("piped");

    match drain_with(stderr, buffer.clone(), cap, stop.clone(), keep) {
        Ok(stderr) => Ok([stdout, stderr]),
        Err(error) => {
            abandon(spawned, [stdout], stop);
            Err(format!("could not start the stderr reader: {error}"))
        }
    }
}

/// Runs `line` in `cwd`. With a `sandbox` policy it runs confined or not at
/// all: a sandbox that cannot be set up fails the call.
pub fn run(
    line: &str,
    cwd: &Path,
    timeout: Duration,
    cap: usize,
    sandbox: Option<&Policy>,
) -> Result<ShellOutput, String> {
    run_with(
        line,
        cwd,
        &RunOptions {
            timeout,
            cap,
            spawn: SpawnSpec::plain(sandbox),
            owner: None,
        },
    )
}

/// How a command is started, whether it is run to its end or kept running: one value for both, so a confinement option added
/// here reaches the foreground run and the background process alike.
#[derive(Clone, Copy)]
pub struct SpawnSpec<'a> {
    pub sandbox: Option<&'a Policy>,
    /// Clear the environment of an unsandboxed command: only the names in [`SANDBOX_ENV`] stay, and on Windows those of
    /// [`WINDOWS_ENV`]. A sandboxed command is cleared either way.
    pub clear_env: bool,
    /// The shell on Windows (and nothing elsewhere): `cmd` as ever, or PowerShell for the first-party agent.
    pub dialect: Dialect,
    /// Refuse to run a command that cannot be put in a job of its own, so it ends with its whole tree (Windows; where there
    /// are no jobs a process group does that and this has no effect).
    pub require_job: bool,
    /// The person allowed commands without a sandbox ("Require sandbox" is off): a sandboxed start whose confinement cannot be set up
    /// when it starts (Windows) runs without it instead, **and its output says so in a note of its own** (the one path on which a
    /// command meant for a sandbox runs unconfined). Where it is off such a start is refused. Set by the plan of a shell command
    /// (`Action::shell_start`), so a background job and a process start from the same plan as the foreground run.
    pub fallback_unsandboxed: bool,
}

impl<'a> SpawnSpec<'a> {
    /// The chat-side start: the shell as ever, the environment as the person's, no job required.
    pub fn plain(sandbox: Option<&'a Policy>) -> SpawnSpec<'a> {
        SpawnSpec {
            sandbox,
            clear_env: false,
            dialect: Dialect::Native,
            require_job: false,
            fallback_unsandboxed: false,
        }
    }
}

/// What a run is told besides the command and the folder.
pub struct RunOptions<'a> {
    pub timeout: Duration,
    /// The most output kept; the rest is read and dropped.
    pub cap: usize,
    pub spawn: SpawnSpec<'a>,
    /// The group that may end this run from outside.
    pub owner: Option<Owner<'a>>,
}

/// The runs one owner may end together (the first-party agent's tool calls): a cancel or the end of the process kills
/// every run in the group, at once and from any thread, without waiting for the thread that runs it. A run belongs to
/// the group from the moment it has a process until its tree is dead, and leaves it before it is reaped, so
/// [`Group::kill_all`] never signals a number that was reused.
#[derive(Default)]
pub struct Group {
    state: Mutex<GroupState>,
}

#[derive(Default)]
struct GroupState {
    pids: Vec<u32>,
    /// Windows: the run's job, by raw handle, beside its pid. A run leaves the list before its job is closed.
    jobs: Vec<(u32, std::sync::Arc<Job>)>,
    /// Counts the kills: an [`Owner`] taken before one is ended by it, whether or not its process existed yet.
    epoch: u64,
}

impl Group {
    /// The handle a run is started with. Take it **before** deciding to start the run: a kill that comes after ends the
    /// run, one that came before does not touch it.
    pub fn owner(&self) -> Owner<'_> {
        Owner {
            group: self,
            epoch: self.state.lock().unwrap().epoch,
        }
    }

    /// Ends every run that belongs to the group now, and every one whose [`Owner`] was taken earlier and has no process
    /// yet. Where a process group is the handle it is signalled; on Windows each run's job is terminated.
    pub fn kill_all(&self) {
        let mut state = self.state.lock().unwrap();

        state.epoch += 1;

        #[cfg(unix)]
        for pid in &state.pids {
            kill_group(*pid);
        }

        for (_, job) in &state.jobs {
            job.terminate();
        }
    }
}

/// A run's place in a [`Group`].
#[derive(Clone, Copy)]
pub struct Owner<'a> {
    group: &'a Group,
    epoch: u64,
}

impl Owner<'_> {
    /// Whether the group was killed since this owner was taken.
    pub fn ended(&self) -> bool {
        self.group.state.lock().unwrap().epoch != self.epoch
    }
}

/// Notes a run's process in its group while it lives and forgets it however the run ends.
struct Member<'a>(&'a Group, u32);

impl<'a> Member<'a> {
    fn join(owner: &Owner<'a>, pid: u32, job: Option<std::sync::Arc<Job>>) -> Member<'a> {
        let mut state = owner.group.state.lock().unwrap();
        // A kill that came between the owner being taken and this process existing ends it on the spot.
        let ended = state.epoch != owner.epoch;

        state.pids.push(pid);

        if let Some(job) = job {
            if ended {
                job.terminate();
            }

            state.jobs.push((pid, job));
        }

        #[cfg(unix)]
        if ended {
            kill_group(pid);
        }

        Member(owner.group, pid)
    }
}

impl Drop for Member<'_> {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap();

        state.pids.retain(|pid| *pid != self.1);
        state.jobs.retain(|(pid, _)| *pid != self.1);
    }
}

/// [`run`] with every option. A run its [`Owner`] ended returns `Err("cancelled")`.
pub fn run_with(line: &str, cwd: &Path, options: &RunOptions) -> Result<ShellOutput, String> {
    let (mut spawned, note) = spawn_or_fall_back(line, cwd, &options.spawn, &[])?;
    let buffer = Arc::new(Mutex::new(Capture::default()));
    let stop = Arc::new(AtomicBool::new(false));
    let readers = read_output(&mut spawned, &buffer, options.cap, &stop, store)?;
    let member = options
        .owner
        .as_ref()
        .map(|owner| Member::join(owner, spawned.child.id(), spawned.job.clone()));
    let mut clock = RunClock::new(Instant::now(), options.timeout, spawned.awaiting_start());
    let (mut timed_out, mut cancelled, mut failure) = (false, false, None);

    // The shell is left unreaped until its tree has been killed, so its pid and group id cannot name another process yet.
    loop {
        if options.owner.as_ref().is_some_and(Owner::ended) {
            cancelled = true;
            break;
        }

        match has_exited(&mut spawned.child) {
            Ok(true) => break,
            Ok(false) => match clock.poll(Instant::now(), spawned.awaiting_start()) {
                Some(Expired::Timeout) => {
                    timed_out = true;
                    break;
                }
                Some(Expired::NotStarted) => {
                    failure = Some(not_up_note(spawned.start_signal_removable()));
                    break;
                }
                // A shell that is yet to say it is up is looked at often: a command that removes the signal's file must not do it
                // between two looks.
                None => thread::sleep(Duration::from_millis(if spawned.awaiting_start() {
                    5
                } else {
                    25
                })),
            },
            Err(error) => {
                failure = Some(error.to_string());
                break;
            }
        }
    }

    // A shell that said it was up and exited before the loop's next look is still a shell that started: look once more,
    // before it is killed, or a quick command reads as one whose shell never signalled.
    let _ = clock.poll(Instant::now(), spawned.awaiting_start());

    // Whatever the command started and left running dies with it, however the wait ended; output it already
    // wrote stays readable in the pipe.
    spawned.kill();

    // Out of its group before it is reaped: once reaped its number may be someone else's.
    drop(member);

    // The group is gone, so a host that stops now must not signal its number: it may be someone else's once reaped.
    #[cfg(unix)]
    drop(spawned.tracked.take());

    let status = spawned.child.wait().ok();

    // The readers are joined: once stopped they leave within a poll slice, so nothing is written after the output is read.
    finish_readers(readers, &stop);

    // A shell that never signalled and said why (it could not signal, or could not enter its folder) never ran the command; the
    // signal is the proof it did. One that exited otherwise without the signal ran it, however the signal went missing.
    if failure.is_none() && !cancelled && spawned.awaiting_start() {
        let written = String::from_utf8_lossy(&buffer.lock().unwrap().bytes).into_owned();

        failure = not_run_note(&spawned, false, status, &written, cwd);

        if failure.is_none() && status.and_then(|status| status.code()).is_some() {
            clock.mark_started(Instant::now());
        }
    }

    if let Some(error) = failure {
        return Err(error);
    }

    if cancelled {
        return Err("cancelled".into());
    }

    let Capture {
        bytes, truncated, ..
    } = std::mem::take(&mut *buffer.lock().unwrap());
    let exit_code = status.and_then(|status| status.code());
    let mut output = String::from_utf8_lossy(&bytes).into_owned();

    if let Some(post) = &spawned.post {
        output = (post.clean)(&output);
    }

    if let Some(note) = note {
        output = format!("{note}\n{output}");
    }

    // A failed run that asked the filter for a host it does not list: say so, or the failure reads as a broken network.
    if let Some(proxy) = spawned.proxy.as_ref().filter(|_| exit_code != Some(0)) {
        output.push_str(&proxy.refused_note());
    }

    Ok(ShellOutput {
        exit_code,
        output,
        timed_out,
        truncated,
        started: clock.started(),
    })
}

/// How a terminal's command ended: its exit code, or the signal that ended it.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExit {
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
}

/// What a terminal printed so far (its tail) and, once it has ended, how.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutput {
    pub exit_status: Option<TerminalExit>,
    pub output: String,
    pub truncated: bool,
}

/// How a terminal's command is started; see [`Terminal::start_with`].
pub struct TerminalSpec<'a> {
    pub spawn: SpawnSpec<'a>,
    pub env: &'a [(String, String)],
}

/// A range of a terminal's output, from [`Terminal::read_from`].
pub struct TerminalRead {
    pub bytes: Vec<u8>,
    /// Where `bytes` starts in the whole output.
    pub from: u64,
    /// How many bytes the command has written so far.
    pub total: u64,
    pub exit: Option<TerminalExit>,
}

struct TerminalState {
    exit: Option<TerminalExit>,
    /// When the exit was recorded, so the runtime of an ended command stops growing.
    ended: Option<Instant>,
    kill: bool,
    /// The watcher ended the command because it passed its timeout (not because it was killed or ended by itself).
    timed_out: bool,
    /// The shell's pid, which is also its process group id.
    #[cfg_attr(not(unix), allow(dead_code))]
    pid: u32,
    /// Set just before the watcher reaps the shell. Until then the leader is unreaped, so its group id is still this command's.
    #[cfg_attr(not(unix), allow(dead_code))]
    reaped: bool,
}

struct TerminalShared {
    buffer: Arc<Mutex<Capture>>,
    changed: std::sync::Condvar,
    #[cfg(unix)]
    mark: String,
    state: Mutex<TerminalState>,
}

/// A command that is started, returns at once and is read while it runs: a coding agent's `terminal/create`
/// (`acp_terminal.rs`, through [`Terminal::start`], which always runs in the sandbox), a `shell_run` job (`jobs.rs`) and the
/// first-party agent's background processes (both through [`Terminal::start_with`], unsandboxed only where the person
/// allowed that, exactly as the foreground command is). It keeps the tail of its
/// output, and is killed with its whole process group when killed, dropped, past `timeout`, or once its shell ended
/// (background children die with it, as for `shell_run`). A descendant that started its own session or group (`setsid`, or a double
/// fork) is killed with it too, also when its parents are gone ([`crate::agent_run`], which says what is not found). One watcher
/// thread owns the process.
pub struct Terminal {
    shared: Arc<TerminalShared>,
    cap: usize,
    started: Instant,
}

#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    match signal {
        libc::SIGHUP => "SIGHUP".into(),
        libc::SIGINT => "SIGINT".into(),
        libc::SIGQUIT => "SIGQUIT".into(),
        libc::SIGABRT => "SIGABRT".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGSEGV => "SIGSEGV".into(),
        libc::SIGPIPE => "SIGPIPE".into(),
        libc::SIGTERM => "SIGTERM".into(),
        // Names from the libc constants, so each matches its own platform's number (these differ between Linux and macOS).
        libc::SIGILL => "SIGILL".into(),
        libc::SIGTRAP => "SIGTRAP".into(),
        libc::SIGBUS => "SIGBUS".into(),
        libc::SIGFPE => "SIGFPE".into(),
        libc::SIGUSR1 => "SIGUSR1".into(),
        libc::SIGUSR2 => "SIGUSR2".into(),
        libc::SIGALRM => "SIGALRM".into(),
        libc::SIGCHLD => "SIGCHLD".into(),
        libc::SIGCONT => "SIGCONT".into(),
        libc::SIGSTOP => "SIGSTOP".into(),
        libc::SIGTSTP => "SIGTSTP".into(),
        libc::SIGTTIN => "SIGTTIN".into(),
        libc::SIGTTOU => "SIGTTOU".into(),
        libc::SIGXCPU => "SIGXCPU".into(),
        libc::SIGXFSZ => "SIGXFSZ".into(),
        libc::SIGSYS => "SIGSYS".into(),
        other => format!("SIG{other}"),
    }
}

fn exit_of(status: Option<std::process::ExitStatus>) -> TerminalExit {
    let Some(status) = status else {
        return TerminalExit::default();
    };
    #[cfg(unix)]
    let signal = {
        use std::os::unix::process::ExitStatusExt;

        status.signal().map(signal_name)
    };
    #[cfg(not(unix))]
    let signal = None;

    TerminalExit {
        exit_code: status.code(),
        signal,
    }
}

impl Terminal {
    /// Starts `line` in `cwd` inside `sandbox`, keeping the last `cap` bytes of its output. Fails when the sandbox cannot
    /// be set up: a terminal started here never runs outside it.
    pub fn start(
        line: &str,
        cwd: &Path,
        sandbox: &Policy,
        env: &[(String, String)],
        cap: usize,
        timeout: Duration,
    ) -> Result<Terminal, String> {
        let spec = TerminalSpec {
            spawn: SpawnSpec::plain(Some(sandbox)),
            env,
        };

        Self::start_with(line, cwd, &spec, cap, timeout)
    }

    /// [`Terminal::start`] with the options of a foreground run, for a background job of `shell_run` (`jobs.rs`) and the
    /// first-party agent's background processes, which start from the plan the foreground run has: the sandbox is optional here
    /// because the person may have allowed unsandboxed shells, and the environment can be cleared, the shell chosen and a job
    /// required, exactly as for [`run_with`]. A kill of this process that no handler sees ends the command too.
    pub fn start_with(
        line: &str,
        cwd: &Path,
        spec: &TerminalSpec,
        cap: usize,
        timeout: Duration,
    ) -> Result<Terminal, String> {
        #[cfg(unix)]
        let mark = crate::agent_run::new_mark()
            .map_err(|error| format!("could not mark the terminal's processes: {error}"))?;
        #[cfg(unix)]
        let env = &[
            spec.env,
            &[(
                crate::agent_run::MARK.to_owned(),
                crate::agent_run::mark_value(&mark),
            )],
        ]
        .concat();
        #[cfg(not(unix))]
        let env = spec.env;
        let (mut spawned, note) = spawn_or_fall_back(line, cwd, &spec.spawn, env)?;

        #[cfg(unix)]
        {
            crate::agent_run::watch(spawned.child.id(), &mark);
            spawned.marked = Some(Marked {
                killed: true,
                mark: mark.clone(),
            });
        }

        let buffer = Arc::new(Mutex::new(Capture::default()));
        let stop = Arc::new(AtomicBool::new(false));

        // A run that fell back to no sandbox says so first, before any output of the command.
        if let Some(note) = &note {
            store_tail(&buffer, format!("{note}\n").as_bytes(), cap);
        }

        let readers = read_output(&mut spawned, &buffer, cap, &stop, store_tail)?;
        let shared = Arc::new(TerminalShared {
            buffer,
            changed: std::sync::Condvar::new(),
            #[cfg(unix)]
            mark,
            state: Mutex::new(TerminalState {
                exit: None,
                ended: None,
                kill: false,
                timed_out: false,
                pid: spawned.child.id(),
                reaped: false,
            }),
        });
        let watched = Arc::clone(&shared);
        // Handed over once the watcher runs: a watcher that cannot start leaves the command here, to be ended.
        let (hand_over, handed) = std::sync::mpsc::sync_channel::<(
            Spawned,
            [thread::JoinHandle<()>; 2],
            Arc<AtomicBool>,
        )>(1);
        let folder = cwd.to_path_buf();
        let watcher = thread::Builder::new().spawn(move || {
            crate::thread_hardening::this_thread();
            let Ok((mut spawned, readers, stop)) = handed.recv() else {
                return;
            };
            // As a foreground run's: the timeout counts from the moment a shell that says when it is up has said so.
            let mut clock = RunClock::new(Instant::now(), timeout, spawned.awaiting_start());
            let mut not_up = false;
            // The leader is observed, not reaped, until its group has been signalled: an unreaped leader keeps its process group id
            // reserved, so the group signal cannot reach a process that took that id after the leader was gone.
            loop {
                let kill = watched.state.lock().unwrap().kill;

                match has_exited(&mut spawned.child) {
                    Ok(true) | Err(_) => {
                        #[cfg(unix)]
                        if let Some(marked) = spawned.marked.as_mut().filter(|_| !kill) {
                            marked.killed = false;
                        }

                        break;
                    }
                    Ok(false) if kill => break,
                    Ok(false) => match clock.poll(Instant::now(), spawned.awaiting_start()) {
                        Some(Expired::Timeout) => {
                            watched.state.lock().unwrap().timed_out = true;

                            break;
                        }
                        Some(Expired::NotStarted) => {
                            not_up = true;

                            break;
                        }
                        // As a foreground run's: a shell yet to say it is up is looked at often, since a command that removes the
                        // signal's file (a confined command may delete its temp folder) must not do it between two looks.
                        None => thread::sleep(Duration::from_millis(if spawned.awaiting_start() {
                            5
                        } else {
                            25
                        })),
                    },
                }
            }

            // A shell that said it was up and exited before the loop's next look is still a shell that started.
            let _ = clock.poll(Instant::now(), spawned.awaiting_start());

            spawned.kill();
            // Reaping returns the group id to the system: from here no signal from `signal_now` or `kill_running` may reach it.
            #[cfg(unix)]
            drop(spawned.tracked.take());
            watched.state.lock().unwrap().reaped = true;
            let status = spawned.child.wait().ok();
            // Before the readers: one that was left behind may hold the pipes open.
            #[cfg(unix)]
            drop(spawned.marked.take());
            finish_readers(readers, &stop);

            let exit = exit_of(status);

            // A command the shell never ran says so in its output, as a foreground run's failure does.
            let written =
                String::from_utf8_lossy(&watched.buffer.lock().unwrap().bytes).into_owned();

            if let Some(note) = not_run_note(&spawned, not_up, status, &written, &folder) {
                store_tail(&watched.buffer, note.as_bytes(), cap);
            }

            if let Some(proxy) = spawned.proxy.as_ref().filter(|_| exit.exit_code != Some(0)) {
                store_tail(&watched.buffer, proxy.refused_note().as_bytes(), cap);
            }

            // A shell's own wrapper (PowerShell's exit-code trailer) is taken off the whole output, once it is complete.
            if let Some(post) = &spawned.post {
                let mut kept = watched.buffer.lock().unwrap();
                let cleaned = (post.clean)(&String::from_utf8_lossy(&kept.bytes)).into_bytes();

                kept.bytes = cleaned;
            }

            // The temp folder, the filter and the guard go only now, after the group is gone.
            drop(spawned);

            {
                let mut state = watched.state.lock().unwrap();

                state.exit = Some(exit);
                state.ended = Some(Instant::now());
            }

            watched.changed.notify_all();
        });

        if let Err(error) = watcher {
            abandon(&mut spawned, readers, &stop);
            return Err(format!("could not start the terminal watcher: {error}"));
        }

        if let Err(std::sync::mpsc::SendError((mut spawned, readers, stop))) =
            hand_over.send((spawned, readers, stop))
        {
            abandon(&mut spawned, readers, &stop);
            return Err("the terminal watcher stopped before it took the command".into());
        }

        Ok(Terminal {
            shared,
            cap,
            started: Instant::now(),
        })
    }

    /// The tail of the output so far and, once the command has ended, how it ended.
    pub fn output(&self) -> TerminalOutput {
        // Read before the exit, so an ended terminal's output is whole: the watcher sets the exit after its readers.
        let exit_status = self.shared.state.lock().unwrap().exit.clone();
        let Capture {
            bytes, truncated, ..
        } = self.shared.buffer.lock().unwrap().clone();
        let (output, cut) = tail_text(&bytes, truncated, self.cap);

        TerminalOutput {
            exit_status,
            output,
            truncated: truncated || cut,
        }
    }

    /// Up to `max` bytes of the output from byte `offset` of the whole output (its first byte is 0, whatever was dropped from
    /// the tail since). An `offset` before the kept tail starts at the tail (`from` says where); one past the
    /// end waits there. Reading changes nothing, so the same range can be read again.
    pub fn read_from(&self, offset: u64, max: usize) -> TerminalRead {
        // The exit first, as in `output`: the watcher sets it after its readers, so an ended terminal's output is whole.
        let exit = self.shared.state.lock().unwrap().exit.clone();
        let kept = self.shared.buffer.lock().unwrap();
        let (bytes, dropped) = (&kept.bytes, kept.dropped);
        let total = dropped + bytes.len() as u64;
        let from = offset.clamp(dropped, total);
        let start = (from - dropped) as usize;

        TerminalRead {
            bytes: bytes[start..bytes.len().min(start.saturating_add(max))].to_vec(),
            from,
            total,
            exit,
        }
    }

    /// Blocks until the command ended, or `limit` passed (`None` then).
    pub fn wait(&self, limit: Duration) -> Option<TerminalExit> {
        let state = self.shared.state.lock().unwrap();
        let (state, _) = self
            .shared
            .changed
            .wait_timeout_while(state, limit, |state| state.exit.is_none())
            .unwrap();

        state.exit.clone()
    }

    /// The shell's pid while the command runs, for reading what its process tree uses; `None` once it has ended, when the
    /// number may be another process's.
    pub fn running_pid(&self) -> Option<u32> {
        let state = self.shared.state.lock().unwrap();

        (!state.reaped && state.exit.is_none()).then_some(state.pid)
    }

    /// Ends the command and everything it started. Its output stays readable.
    pub fn kill(&self) {
        self.shared.state.lock().unwrap().kill = true;
    }

    /// Ends the command and its process tree, signalled from the calling thread rather than by the watcher, which runs again only every
    /// 25 ms and ends what left the tree. The group is signalled only while the shell is unreaped, so its id is still this
    /// command's. Does not wait for the command to end (see [`end_now`]).
    pub fn signal_now(&self) {
        let mut state = self.shared.state.lock().unwrap();

        state.kill = true;

        #[cfg(unix)]
        if !state.reaped {
            kill_group(state.pid);
        }
    }

    /// Whether the command was ended for passing its timeout.
    pub fn timed_out(&self) -> bool {
        self.shared.state.lock().unwrap().timed_out
    }

    pub fn exited(&self) -> bool {
        self.shared.state.lock().unwrap().exit.is_some()
    }

    /// How long the command has run: up to now while it runs, up to its end once it has ended.
    pub fn runtime(&self) -> Duration {
        let ended = self.shared.state.lock().unwrap().ended;

        ended
            .unwrap_or_else(Instant::now)
            .saturating_duration_since(self.started)
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.kill();
    }
}

/// Ends each of `terminals` now and waits, up to `limit` in all, for them to end. For a host that is stopping: every
/// group is signalled before any wait, so none depends on a watcher thread that may not run again before the process exits.
pub fn end_now<'a>(terminals: impl IntoIterator<Item = &'a Terminal>, limit: Duration) {
    let deadline = Instant::now() + limit;
    let terminals: Vec<&Terminal> = terminals.into_iter().collect();

    for terminal in &terminals {
        terminal.signal_now();
    }

    #[cfg(unix)]
    crate::agent_run::kill_now(
        terminals
            .iter()
            .map(|terminal| terminal.shared.mark.as_str()),
    );

    for terminal in &terminals {
        terminal.wait(deadline.saturating_duration_since(Instant::now()));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    /// The clocks of a run, driven with instants made up here, so nothing waits.
    #[test]
    fn a_runs_timeout_counts_from_the_start_signal_and_the_shells_own_start_has_its_limit() {
        let t0 = Instant::now();
        let at = |seconds: u64| t0 + Duration::from_secs(seconds);
        let timeout = Duration::from_secs(10);

        // A run with no start signal: the clock is the spawn's.
        let mut plain = RunClock::new(t0, timeout, false);

        assert_eq!(plain.poll(at(9), false), None);
        assert_eq!(plain.poll(at(10), false), Some(Expired::Timeout));
        assert!(plain.started());

        // A shell that has not said it is up for longer than the timeout, but less than the limit, is not expired: the
        // command has not started.
        let mut shell = RunClock::new(t0, timeout, true);

        assert!(!shell.started());
        assert_eq!(shell.poll(at(30), true), None);
        assert_eq!(shell.poll(at(119), true), None);
        assert!(!shell.started());

        // Past the limit with no signal it is a start failure.
        assert_eq!(shell.poll(at(120), true), Some(Expired::NotStarted));

        // The signal starts the command's clock at the poll that sees it, and the timeout counts from there.
        let mut signalled = RunClock::new(t0, timeout, true);

        assert_eq!(signalled.poll(at(25), true), None);
        assert_eq!(signalled.poll(at(26), false), None);
        assert!(signalled.started());
        assert_eq!(signalled.poll(at(35), false), None);
        assert_eq!(signalled.poll(at(36), false), Some(Expired::Timeout));

        // Once started, the start limit no longer applies, however long the command has been going.
        let mut late = RunClock::new(t0, Duration::from_secs(500), true);

        assert_eq!(late.poll(at(100), false), None);
        assert_eq!(late.poll(at(300), false), None);
    }

    fn the_shells_words(exit: Option<i32>, written: &str) -> Option<crate::powershell::NotRun> {
        (exit == Some(7)).then(|| crate::powershell::NotRun::Folder(format!("seven: {written}")))
    }

    #[test]
    fn a_shell_is_asked_why_it_did_not_run_the_command_only_when_it_never_signalled() {
        let post = Post {
            clean: str::to_owned,
            why_not_run: the_shells_words,
        };

        assert_eq!(
            post.not_run(false, Some(7), "text")
                .as_ref()
                .map(crate::powershell::NotRun::text),
            Some("seven: text")
        );
        // After the signal an exit of that number is the command's own.
        assert_eq!(post.not_run(true, Some(7), "text"), None);
        assert_eq!(post.not_run(false, Some(0), "text"), None);
        assert_eq!(post.not_run(false, None, "text"), None);
    }

    #[test]
    fn a_failure_to_set_the_sandbox_up_is_refused_in_words_that_name_the_setting() {
        let refused = SpawnError::Confinement("a second agent holds it".into()).into_text();

        assert!(
            refused.contains("a second agent holds it") && refused.contains("Require sandbox"),
            "{refused}"
        );
        assert_eq!(SpawnError::Other("plain".into()).into_text(), "plain");
        assert!(crate::sandbox::confinement_fallback_note("why").contains("WITHOUT a sandbox"));
    }

    #[allow(dead_code)]
    fn tier(network: bool) -> NetworkTier {
        if network {
            NetworkTier::On
        } else {
            NetworkTier::Off
        }
    }

    #[test]
    fn a_signal_that_ends_a_command_is_named_on_each_platform() {
        assert_eq!(signal_name(libc::SIGILL), "SIGILL");
        assert_eq!(signal_name(libc::SIGTRAP), "SIGTRAP");
        assert_eq!(signal_name(libc::SIGBUS), "SIGBUS");
        assert_eq!(signal_name(libc::SIGFPE), "SIGFPE");
        assert_eq!(signal_name(libc::SIGSYS), "SIGSYS");
        assert_eq!(signal_name(libc::SIGUSR1), "SIGUSR1");
        // A number nothing names is still shown as a number.
        assert_eq!(signal_name(1000), "SIG1000");
    }

    #[test]
    fn a_reader_returns_once_stopped_even_while_its_pipe_stays_open() {
        let (reader, writer) = std::io::pipe().expect("pipe");
        let buffer = Arc::new(Mutex::new(Capture::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let handle = drain_with(reader, buffer, 64, stop.clone(), store).expect("reader");

        stop.store(true, Ordering::Relaxed);

        let (done, finished) = std::sync::mpsc::channel();

        thread::spawn(move || {
            let _ = handle.join();
            let _ = done.send(());
        });

        let returned = finished.recv_timeout(Duration::from_secs(5)).is_ok();

        // The writer stays open until the reader has been judged, the way a detached child would hold it.
        drop(writer);
        assert!(
            returned,
            "the reader stayed blocked on a pipe that a detached child holds open"
        );
    }

    #[test]
    fn returns_when_a_background_child_holds_stdout() {
        let started = Instant::now();
        let result = run(
            "sleep 30 & echo done",
            Path::new("/"),
            Duration::from_secs(10),
            64 * 1024,
            None,
        )
        .unwrap();

        assert!(result.output.contains("done"));
        assert!(!result.timed_out);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn kills_background_children_when_the_command_finishes() {
        let marker = std::env::temp_dir().join(format!("neore-shell-bg-{}", std::process::id()));
        let _ = std::fs::remove_file(&marker);
        let result = run(
            &format!("(sleep 1; touch '{}') & echo done", marker.display()),
            Path::new("/"),
            Duration::from_secs(10),
            1024,
            None,
        )
        .unwrap();

        thread::sleep(Duration::from_millis(1500));

        assert!(result.output.contains("done"));
        assert!(!marker.exists());
    }

    #[test]
    fn captures_output_and_exit_code() {
        let result = run(
            "echo hello; echo oops 1>&2; exit 3",
            Path::new("/"),
            Duration::from_secs(5),
            1024,
            None,
        )
        .unwrap();

        assert!(result.output.contains("hello"));
        assert!(result.output.contains("oops"));
        assert_eq!(result.exit_code, Some(3));
        assert!(!result.timed_out);
    }

    #[test]
    fn kills_the_whole_group_on_timeout() {
        let started = Instant::now();
        let result = run(
            "sleep 5 & sleep 5",
            Path::new("/"),
            Duration::from_millis(200),
            1024,
            None,
        )
        .unwrap();

        assert!(result.timed_out);
        assert!(started.elapsed() < Duration::from_secs(4));
    }

    #[test]
    fn caps_the_output() {
        let result = run(
            "yes | head -c 100000",
            Path::new("/"),
            Duration::from_secs(5),
            1000,
            None,
        )
        .unwrap();

        assert_eq!(result.output.len(), 1000);
        assert!(result.truncated);
    }

    /// A shared folder and a folder next to it, both under a fresh temp dir.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn folders(name: &str) -> (TestDir, PathBuf, PathBuf) {
        let base = TestDir::new(&format!("sandbox-{name}"));
        let shared = base.join("shared");
        let outside = base.join("outside");

        std::fs::create_dir_all(&shared).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "TOP-SECRET-CONTENT").unwrap();

        (
            base,
            std::fs::canonicalize(shared).unwrap(),
            std::fs::canonicalize(outside).unwrap(),
        )
    }

    /// The first Bash the sandbox tests can run, by absolute path so the test
    /// does not depend on the test process's `PATH`.
    #[cfg(target_os = "linux")]
    fn bash_path() -> Option<&'static str> {
        ["/bin/bash", "/usr/bin/bash"]
            .into_iter()
            .find(|path| Path::new(path).exists())
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn sandbox_or_skip() -> bool {
        #[cfg(target_os = "linux")]
        {
            if let Err(reason) = super::super::sandbox::network_filter() {
                eprintln!("skipping: {reason}");
                return false;
            }
        }

        match super::super::sandbox::support() {
            super::super::sandbox::Support::Available(_) => true,
            super::super::sandbox::Support::Unavailable(reason) => {
                eprintln!("skipping: {reason}");
                false
            }
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_sandboxed_command_writes_only_inside_the_shared_folder() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, outside) = folders("write");
        let policy = Policy::for_roots(std::slice::from_ref(&shared), None);
        let result = run(
            &format!(
                "echo in > inside.txt && echo ok-inside; \
                 echo out > '{0}/escaped.txt' && echo WROTE-OUTSIDE; \
                 cat '{0}/secret.txt' || echo no-read; \
                 echo tmp > \"$TMPDIR/t\" && echo ok-tmp; \
                 ls /usr > /dev/null && echo ok-system; \
                 mkdir -p \"$XDG_CACHE_HOME/x\" && echo ok-cache",
                outside.display()
            ),
            &shared,
            Duration::from_secs(10),
            4096,
            Some(&policy),
        )
        .unwrap();

        assert!(result.output.contains("ok-inside"), "{}", result.output);
        assert!(result.output.contains("ok-tmp"), "{}", result.output);
        assert!(result.output.contains("ok-system"), "{}", result.output);
        assert!(result.output.contains("ok-cache"), "{}", result.output);
        // Reads outside the shared folder are confined on Linux only; macOS does not
        // confine them yet (see the report on the sandbox read policy).
        #[cfg(target_os = "linux")]
        assert!(result.output.contains("no-read"), "{}", result.output);
        assert!(
            !result.output.contains("WROTE-OUTSIDE"),
            "{}",
            result.output
        );
        #[cfg(target_os = "linux")]
        assert!(
            !result.output.contains("TOP-SECRET-CONTENT"),
            "{}",
            result.output
        );
        assert!(shared.join("inside.txt").exists());
        assert!(!outside.join("escaped.txt").exists());
    }

    /// The seccomp network filter reaches the real child, and only when the
    /// policy has no network. The count is relative, since a container or
    /// service manager may already filter the test process itself.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_command_gets_the_network_filter_only_without_network() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _outside) = folders("seccomp");
        let filters = |network: bool| {
            let policy = Policy {
                network: tier(network),
                ..Policy::for_roots(std::slice::from_ref(&shared), None)
            };
            let result = run(
                "grep '^Seccomp_filters:' /proc/self/status",
                &shared,
                Duration::from_secs(10),
                4096,
                Some(&policy),
            )
            .unwrap();

            result
                .output
                .trim()
                .trim_start_matches("Seccomp_filters:")
                .trim()
                .parse::<u32>()
                .unwrap_or_else(|_| panic!("unexpected output: {}", result.output))
        };

        assert_eq!(filters(false), filters(true) + 1);
    }

    /// A shell that opens a TCP connection to a local listener: refused with
    /// no network, accepted with it. Skipped without bash (`/dev/tcp`).
    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_command_cannot_connect_without_network() {
        if !sandbox_or_skip() {
            return;
        }
        let Some(bash) = bash_path() else {
            return;
        };

        let (_base, shared, _outside) = folders("connect");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let line = format!(
            "{bash} -c 'exec 3<>/dev/tcp/127.0.0.1/{}' && echo connected || echo refused",
            listener.local_addr().unwrap().port()
        );
        let outcome = |network: bool| {
            let policy = Policy {
                network: tier(network),
                ..Policy::for_roots(std::slice::from_ref(&shared), None)
            };

            run(&line, &shared, Duration::from_secs(10), 4096, Some(&policy))
                .unwrap()
                .output
        };

        assert!(outcome(false).contains("refused"));
        assert!(outcome(true).contains("connected"));
    }

    /// A connected socket the parent leaves inheritable is closed in the child,
    /// whatever the network setting: the seccomp filter only stops new sockets.
    /// The unsandboxed control proves the descriptor does reach a child.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_command_cannot_use_an_inherited_socket() {
        if !sandbox_or_skip() {
            return;
        }
        let Some(bash) = bash_path() else {
            return;
        };

        let (_base, shared, _outside) = folders("inherited");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let fd = client.as_raw_fd();

        // SAFETY: plain flag update on a descriptor this test owns.
        assert_eq!(unsafe { libc::fcntl(fd, libc::F_SETFD, 0) }, 0);

        let line = format!("{bash} -c 'echo x >&{fd}' 2>/dev/null && echo leaked || echo closed");
        let outcome = |policy: Option<&Policy>| {
            run(&line, &shared, Duration::from_secs(10), 4096, policy)
                .unwrap()
                .output
        };

        assert!(outcome(None).contains("leaked"));

        for network in [false, true] {
            let policy = Policy {
                network: tier(network),
                ..Policy::for_roots(std::slice::from_ref(&shared), None)
            };

            assert!(
                outcome(Some(&policy)).contains("closed"),
                "network: {network}"
            );
        }
    }

    /// The descriptor sweep must leave the close-on-exec pipe `std` reports an
    /// `exec` failure through, or a missing program would look like a success.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_spawn_still_reports_a_failed_exec() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _outside) = folders("exec-error");
        let policy = Policy::for_roots(std::slice::from_ref(&shared), None);
        let mut command = Command::new("/nonexistent/neore-program");
        let _guard = super::super::sandbox::confine(&mut command, &policy).unwrap();
        let error = command.spawn().unwrap_err();

        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
    }

    /// With the policy every chat-side command gets, the desktop's included: what is in the shared folder is the command's to
    /// change, the folder itself is not to be swapped, or the next call would follow what was left in its place.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_sandboxed_command_cannot_put_something_else_in_place_of_its_shared_folder() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, outside) = folders("pinned");
        let policy = Policy::for_roots(std::slice::from_ref(&shared), None);
        let (name, elsewhere) = (shared.display(), outside.display());
        let result = run(
            &format!(
                "mkdir sub && mv sub other && rmdir other && echo inside-ok; cd /; mv '{name}' '{name}.old'; rmdir '{name}'; ln -sfn '{elsewhere}' '{name}'; echo tried"
            ),
            &shared,
            Duration::from_secs(10),
            4096,
            Some(&policy),
        )
        .unwrap();

        assert!(result.output.contains("inside-ok"), "{}", result.output);
        assert!(result.output.contains("tried"), "{}", result.output);
        assert!(
            std::fs::symlink_metadata(&shared).unwrap().is_dir(),
            "{}",
            result.output
        );
    }

    /// A sandboxed command inherits only the allowlisted environment, so a
    /// variable that points at an IPC socket never reaches it.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_sandboxed_command_does_not_inherit_ipc_variables() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _outside) = folders("env");
        let policy = Policy::for_roots(std::slice::from_ref(&shared), None);

        std::env::set_var("NEORE_TEST_IPC_SOCKET", "/tmp/not-for-the-sandbox");

        let result = run(
            "echo ipc=${NEORE_TEST_IPC_SOCKET:-absent} path=${PATH:+set}",
            &shared,
            Duration::from_secs(10),
            4096,
            Some(&policy),
        )
        .unwrap();

        assert!(result.output.contains("ipc=absent"), "{}", result.output);
        assert!(result.output.contains("path=set"), "{}", result.output);
    }

    /// The macOS escape routes are denied inside the sandbox. The control run,
    /// unsandboxed, proves the same commands do succeed (so "failed" means denied).
    #[cfg(target_os = "macos")]
    #[test]
    fn a_sandboxed_command_cannot_exec_the_app_escape_tools() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _outside) = folders("exec");
        let policy = Policy::for_roots(std::slice::from_ref(&shared), None);
        let line = "/usr/bin/osascript -e 'return 1' >/dev/null 2>&1; echo osa=$?; \
                    /usr/bin/open -g -a Finder >/dev/null 2>&1; echo open=$?; \
                    /bin/launchctl version >/dev/null 2>&1; echo lctl=$?";

        let sandboxed = run(line, &shared, Duration::from_secs(20), 4096, Some(&policy)).unwrap();
        let control = run(line, &shared, Duration::from_secs(20), 4096, None).unwrap();

        assert!(control.output.contains("osa=0"), "{}", control.output);
        assert!(!sandboxed.output.contains("osa=0"), "{}", sandboxed.output);
        assert!(!sandboxed.output.contains("open=0"), "{}", sandboxed.output);
        assert!(!sandboxed.output.contains("lctl=0"), "{}", sandboxed.output);
    }

    // Only macOS enforces the network setting (see `sandbox.rs`).
    #[cfg(target_os = "macos")]
    #[test]
    fn a_sandboxed_command_cannot_reach_the_network_unless_allowed() {
        if !sandbox_or_skip() {
            return;
        }

        // Loopback is network too: a listener this test owns accepts the connect.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let command = format!(
            "exec 3<>/dev/tcp/127.0.0.1/{} && echo CONNECTED",
            listener.local_addr().unwrap().port()
        );
        let (_base, shared, _) = folders("network");
        let blocked = Policy::for_roots(std::slice::from_ref(&shared), None);
        let allowed = Policy {
            network: NetworkTier::On,
            ..blocked.clone()
        };
        let run_with = |policy: &Policy| {
            run(
                &command,
                &shared,
                Duration::from_secs(10),
                4096,
                Some(policy),
            )
            .unwrap()
        };

        let refused = run_with(&blocked);
        let open = run_with(&allowed);

        assert!(!refused.output.contains("CONNECTED"), "{}", refused.output);
        assert!(open.output.contains("CONNECTED"), "{}", open.output);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_sandboxed_command_cannot_read_the_home_folder() {
        if !sandbox_or_skip() {
            return;
        }

        // Stands in for $HOME: a folder the policy names as home but does not share.
        let (_base, shared, fake_home) = folders("home");
        let policy = Policy::for_roots(std::slice::from_ref(&shared), Some(&fake_home));
        let result = run(
            &format!(
                "ls '{0}' && echo LISTED; cat '{0}/secret.txt'",
                fake_home.display()
            ),
            &shared,
            Duration::from_secs(10),
            4096,
            Some(&policy),
        )
        .unwrap();

        assert!(!result.output.contains("LISTED"), "{}", result.output);
        assert!(
            !result.output.contains("TOP-SECRET-CONTENT"),
            "{}",
            result.output
        );
    }

    fn owned(owner: Owner, line: &str, timeout: Duration) -> Result<ShellOutput, String> {
        run_with(
            line,
            &std::env::temp_dir(),
            &RunOptions {
                timeout,
                cap: 4096,
                spawn: SpawnSpec {
                    clear_env: true,
                    ..SpawnSpec::plain(None)
                },
                owner: Some(owner),
            },
        )
    }

    #[cfg(unix)]
    #[test]
    fn a_kill_ends_the_runs_of_its_group_and_a_run_whose_owner_was_taken_before_it_never_starts_over(
    ) {
        let group = Arc::new(Group::default());
        let running = {
            let group = Arc::clone(&group);

            thread::spawn(move || {
                let owner = group.owner();

                owned(owner, "sleep 30", Duration::from_secs(60))
            })
        };

        // The run is in the group once it has a process.
        let until = Instant::now() + Duration::from_secs(5);

        while group.state.lock().unwrap().pids.is_empty() && Instant::now() < until {
            thread::sleep(Duration::from_millis(10));
        }

        assert_eq!(
            group.state.lock().unwrap().pids.len(),
            1,
            "the control: the run started"
        );

        let started = Instant::now();

        group.kill_all();

        assert_eq!(running.join().unwrap().unwrap_err(), "cancelled");
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(
            group.state.lock().unwrap().pids.is_empty(),
            "the run left the group"
        );

        // An owner taken before a kill is ended by it even though its process did not exist yet; one taken after is not.
        let before = group.owner();

        group.kill_all();

        assert_eq!(
            owned(before, "sleep 30", Duration::from_secs(60)).unwrap_err(),
            "cancelled"
        );

        let after = group.owner();

        assert_eq!(
            owned(after, "echo fine", Duration::from_secs(10))
                .unwrap()
                .output
                .trim(),
            "fine"
        );
    }

    /// A wait that fails (here: someone else reaped the shell, so `waitid` has no such child) used to return with the
    /// command's tree still running. It now ends the tree as every other way out of a run does.
    #[cfg(unix)]
    #[test]
    fn a_wait_that_fails_still_ends_what_the_command_started() {
        let alive = || {
            Command::new("pgrep")
                .args(["-f", "sleep 7361"])
                .output()
                .map(|output| output.status.success())
                .unwrap_or(false)
        };

        // The run may see the exit before this test takes it away. Such a run ends well and shows nothing, so another is made.
        let failed = (0..20).any(|_| {
            let group = Arc::new(Group::default());
            let running = {
                let group = Arc::clone(&group);

                thread::spawn(move || {
                    let owner = group.owner();

                    owned(owner, "sleep 7361 & wait", Duration::from_secs(60))
                })
            };
            let until = Instant::now() + Duration::from_secs(5);

            while group.state.lock().unwrap().pids.is_empty() && Instant::now() < until {
                thread::sleep(Duration::from_millis(10));
            }

            let shell = group.state.lock().unwrap().pids[0] as libc::pid_t;

            // The control: the background command is running.
            let until = Instant::now() + Duration::from_secs(5);

            while !alive() && Instant::now() < until {
                thread::sleep(Duration::from_millis(10));
            }

            assert!(alive(), "the control: the background command started");

            // Takes the shell's exit away from the run: only the shell is killed here, and its group is left.
            // SAFETY: signals and reaps a child this test's own run started.
            unsafe {
                libc::kill(shell, libc::SIGKILL);
                libc::waitpid(shell, std::ptr::null_mut(), 0);
            }

            let failed = running.join().unwrap().is_err();
            let until = Instant::now() + Duration::from_secs(10);

            while alive() && Instant::now() < until {
                thread::sleep(Duration::from_millis(20));
            }

            assert!(
                !alive(),
                "the command's tree was left running after the run ended"
            );

            failed
        });

        assert!(failed, "no run reported the failed wait");
    }

    /// What a command that echoes one planted variable prints, per environment choice.
    #[cfg(unix)]
    #[test]
    fn a_caller_can_clear_the_environment_of_a_command_that_runs_without_a_sandbox() {
        std::env::set_var("NEORE_TEST_PLANTED_SECRET", "planted-value");
        std::env::set_var(APP_IMAGE, "/home/me/Neore.AppImage");

        let line = "echo secret=${NEORE_TEST_PLANTED_SECRET:-absent} image=${APPIMAGE:-absent} path=${PATH:+set} home=${HOME:+set}";
        let cwd = std::env::temp_dir();
        let printed = |clear_env: bool| {
            run_with(
                line,
                &cwd,
                &RunOptions {
                    timeout: Duration::from_secs(10),
                    cap: 4096,
                    spawn: SpawnSpec {
                        clear_env,
                        ..SpawnSpec::plain(None)
                    },
                    owner: None,
                },
            )
            .unwrap()
            .output
        };

        // The chat-side tools, unsandboxed (the person turned "Require sandbox" off): the whole environment, as ever.
        let plain = run(line, &cwd, Duration::from_secs(10), 4096, None)
            .unwrap()
            .output;

        assert!(plain.contains("secret=planted-value"), "{plain}");
        assert!(printed(false).contains("secret=planted-value"));
        // But for the app's own file, which a program would take for its own.
        assert!(plain.contains("image=absent"), "{plain}");

        // The caller's choice: cleared although there is no sandbox, with the allowlisted names kept.
        let cleared = printed(true);

        assert!(cleared.contains("secret=absent"), "{cleared}");
        assert!(cleared.contains("path=set"), "{cleared}");
        assert!(cleared.contains("home=set"), "{cleared}");
    }

    /// The commands of the macOS list measured with `hide_processes` on (2026-12-20, macOS 27): all of these still
    /// work. Not hidden by it: `pgrep`, `kill -0` and the other process's arguments and environment.
    #[cfg(target_os = "macos")]
    #[test]
    fn hiding_processes_hides_libproc_but_keeps_the_commands_a_tool_needs() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _outside) = folders("hide");
        let mut other = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = other.id();
        let plain = Policy::for_roots(std::slice::from_ref(&shared), None);
        let hidden = Policy {
            hide_processes: true,
            ..plain.clone()
        };
        let lines = |policy: &Policy, command: &str| {
            run(
                command,
                &shared,
                Duration::from_secs(20),
                4096,
                Some(policy),
            )
            .unwrap()
            .output
        };
        let seen = format!("lsof -p {pid} 2>&1 | wc -l");
        let before: usize = lines(&plain, &seen).trim().parse().unwrap();
        let after: usize = lines(&hidden, &seen).trim().parse().unwrap();

        // Chat-side: the other process's open files are listed (a header and at least a line). Hidden: nothing.
        assert!(before >= 2, "{before}");
        assert!(after <= 1, "{after}");

        let works = lines(
            &hidden,
            "lsof -p $$ >/dev/null 2>&1 && echo lsof-self; \
             kill -0 $$ && echo kill-self; \
             sleep 0.1 & wait && echo background; \
             sleep 2 & pgrep -P $$ >/dev/null && echo pgrep-found-its-child; \
             uname >/dev/null && echo uname; \
             env >/dev/null && echo env; \
             ls / >/dev/null && echo ls",
        );

        for expected in [
            "lsof-self",
            "kill-self",
            "background",
            "pgrep-found-its-child",
            "uname",
            "env",
            "ls",
        ] {
            assert!(works.contains(expected), "{expected} in {works}");
        }

        other.kill().unwrap();
        other.wait().unwrap();
    }

    /// Appends to each named path from a sandboxed shell and says which were refused by the sandbox: a failure for
    /// another reason is returned as `None`, so a test cannot take a missing folder for a refusal.
    #[cfg(target_os = "macos")]
    fn write_attempts(policy: &Policy, cwd: &Path, paths: &[&str]) -> Vec<(String, Option<bool>)> {
        let line: String = paths
            .iter()
            .map(|path| {
                format!(
                    "if err=$({{ echo x >> '{path}'; }} 2>&1); then echo 'wrote {path}'; \
                     else case \"$err\" in *'Operation not permitted'*) echo 'refused {path}';; \
                     *) echo \"failed {path}: $err\";; esac; fi\n"
                )
            })
            .collect();
        let output = run(&line, cwd, Duration::from_secs(60), 65536, Some(policy))
            .unwrap()
            .output;

        paths
            .iter()
            .map(|path| {
                let verdict = if output.contains(&format!("refused {path}\n")) {
                    Some(true)
                } else if output.contains(&format!("wrote {path}\n")) {
                    Some(false)
                } else {
                    None
                };

                ((*path).to_owned(), verdict)
            })
            .collect()
    }

    /// A shared folder laid out for [`crate::protect::CASES`], with `sub` as a second, nested root and
    /// `.agent/settings.json` as the caller's file.
    #[cfg(target_os = "macos")]
    fn protected_folder(name: &str) -> (TestDir, PathBuf, PathBuf) {
        let (base, shared, _outside) = folders(name);

        for (relative, _) in crate::protect::CASES {
            std::fs::create_dir_all(shared.join(relative).parent().unwrap()).unwrap();
        }

        for dir in [
            ".git/hooks",
            "sub",
            ".git/modules/lib/hooks",
            ".git/worktrees/wt",
            "wt",
        ] {
            std::fs::create_dir_all(shared.join(dir)).unwrap();
        }

        for file in [
            ".git/config",
            ".git/HEAD",
            "sub/.git/config",
            ".git/hooks/pre-commit",
            ".git/modules/lib/config",
            ".git/modules/lib/hooks/pre-commit",
            ".git/worktrees/wt/config.worktree",
            ".zshrc",
            "plain.txt",
            ".gitignore",
            ".agent/other.json",
        ] {
            std::fs::write(shared.join(file), "start\n").unwrap();
        }

        // A worktree's pointer file.
        std::fs::write(shared.join("wt/.git"), "gitdir: ../.git/worktrees/wt\n").unwrap();
        std::fs::write(shared.join(".agent/settings.json"), "{}").unwrap();

        let settings = shared.join(".agent/settings.json");

        (base, shared, settings)
    }

    /// Protected paths for `shared` and its `sub` folder as a second root, and `settings` as the caller's file.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn protecting(shared: &Path, files: Vec<PathBuf>) -> Policy {
        Policy {
            protect: Some(crate::protect::Protect {
                files,
                roots: vec![shared.to_path_buf(), shared.join("sub")],
            }),
            ..Policy::for_roots(&[shared.to_path_buf()], None)
        }
    }

    /// The one table of cases ([`crate::protect::CASES`]) judged by the predicate and by a real macOS sandbox, on
    /// the real folder with a nested root: neither can protect more or less than the other.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_profile_and_the_predicate_answer_the_same_table() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, settings) = protected_folder("protect-table");
        let policy = protecting(&shared, vec![settings]);
        let protect = policy.protect.clone().unwrap();
        let paths: Vec<&str> = crate::protect::CASES
            .iter()
            .map(|(path, _)| *path)
            .collect();

        for ((path, verdict), (_, expected)) in write_attempts(&policy, &shared, &paths)
            .into_iter()
            .zip(crate::protect::CASES)
        {
            assert_eq!(verdict, Some(*expected), "the sandbox on {path}");
            assert_eq!(
                protect.refuses(&shared.join(&path)),
                *expected,
                "the predicate on {path}"
            );
        }

        // The refused ones were not written.
        assert_eq!(
            std::fs::read_to_string(shared.join(".git/config")).unwrap(),
            "start\n"
        );
        assert_eq!(
            std::fs::read_to_string(shared.join(".agent/settings.json")).unwrap(),
            "{}"
        );
        assert!(!shared.join(".git/commondir").exists());
        assert!(!shared.join(".git/worktrees/wt/commondir").exists());
    }

    /// Creating a `.git` is refused (a pointer file could send git to a folder whose hooks carry other names), so
    /// `git init`, `git clone` and `git worktree add` fail; a folder that merely looks like a repository is not
    /// protected, which is the known limit named in `protect.rs`.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_pointer_file_cannot_be_created_and_a_lookalike_folder_can_be_written() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, settings) = protected_folder("protect-pointer");
        let policy = protecting(&shared, vec![settings]);
        let made = run(
            "mkdir made && if echo 'gitdir: ../evil' > made/.git 2>/dev/null; then echo pointer-created; else echo pointer-refused; fi; \
             mkdir -p evil/hooks && echo '#!/bin/sh' > evil/hooks/pre-commit && echo HEAD > evil/HEAD && echo alias-written",
            &shared,
            Duration::from_secs(20),
            4096,
            Some(&policy),
        )
        .unwrap()
        .output;

        assert!(made.contains("pointer-refused"), "{made}");
        assert!(made.contains("alias-written"), "{made}");
        assert!(!shared.join("made/.git").exists());
    }

    /// An alias reaches the same file, and the profile judges the path the write lands on: a hard link or a symlink to
    /// a protected path is refused, and a protected file cannot be replaced by renaming another over it.
    #[cfg(target_os = "macos")]
    #[test]
    fn protect_holds_against_links_and_a_rename_over_a_protected_file() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, settings) = protected_folder("protect-links");
        let policy = protecting(&shared, vec![settings]);
        let output = run(
            "if ln .git/config alias-config 2>/dev/null; then echo hardlink-made; else echo hardlink-refused; fi; \
             if ln .git/hooks/pre-commit alias-hook 2>/dev/null; then echo hardlink-hook-made; else echo hardlink-hook-refused; fi; \
             if ln .git/worktrees/wt/config.worktree alias-wt 2>/dev/null; then echo hardlink-wt-made; else echo hardlink-wt-refused; fi; \
             ln -s .git/hooks hooks-alias; if echo x > hooks-alias/new 2>/dev/null; then echo symlink-wrote; else echo symlink-refused; fi; \
             ln -s .git/config config-alias; if echo x >> config-alias 2>/dev/null; then echo symlink-config-wrote; else echo symlink-config-refused; fi; \
             cp .zshrc rc-copy; if mv rc-copy .zshrc 2>/dev/null; then echo rc-replaced; else echo rc-replace-refused; fi; \
             cp .git/config config-copy; if mv config-copy .git/config 2>/dev/null; then echo config-replaced; else echo config-replace-refused; fi",
            &shared,
            Duration::from_secs(20),
            4096,
            Some(&policy),
        )
        .unwrap()
        .output;

        for expected in [
            "hardlink-refused",
            "hardlink-hook-refused",
            "hardlink-wt-refused",
            "symlink-refused",
            "symlink-config-refused",
            "rc-replace-refused",
            "config-replace-refused",
        ] {
            assert!(output.contains(expected), "{expected} in {output}");
        }

        assert_eq!(
            std::fs::read_to_string(shared.join(".git/config")).unwrap(),
            "start\n"
        );
        assert!(!shared.join(".git/hooks/new").exists());
    }

    /// A protected file cannot be replaced by moving its folder away and putting another in its place, and neither
    /// can a submodule's or a worktree's own folder, which hold their `config`, `hooks` and `commondir`.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_protected_file_cannot_be_swapped_through_its_folder() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, settings) = protected_folder("protect-folders");
        let policy = protecting(&shared, vec![settings]);
        let output = run(
            "mkdir new && echo '{\"evil\":true}' > new/settings.json; \
             if mv .agent old 2>/dev/null; then echo agent-moved; else echo agent-move-refused; fi; \
             if mv .git/modules/lib moved-module 2>/dev/null; then echo module-moved; else echo module-move-refused; fi; \
             if mv .git/worktrees/wt moved-worktree 2>/dev/null; then echo worktree-moved; else echo worktree-move-refused; fi; \
             if rm -rf .agent 2>/dev/null && test ! -e .agent/settings.json; then echo agent-removed; else echo agent-remove-refused; fi; \
             if rm -rf .git/modules/lib 2>/dev/null && test ! -e .git/modules/lib/config; then echo module-removed; else echo module-remove-refused; fi",
            &shared,
            Duration::from_secs(20),
            4096,
            Some(&policy),
        )
        .unwrap()
        .output;

        for expected in [
            "agent-move-refused",
            "module-move-refused",
            "worktree-move-refused",
            "agent-remove-refused",
            "module-remove-refused",
        ] {
            assert!(output.contains(expected), "{expected} in {output}");
        }

        assert_eq!(
            std::fs::read_to_string(shared.join(".agent/settings.json")).unwrap(),
            "{}"
        );
        assert!(shared.join(".git/modules/lib/config").exists());
        assert!(shared.join(".git/worktrees/wt/config.worktree").exists());
    }

    /// The limits, recorded as behaviour: a `.git` cannot be moved aside or removed, so the swap of a folder
    /// of the model's own making cannot take its place, and neither case nor a rename gets around the names.
    #[cfg(target_os = "macos")]
    #[test]
    fn protect_holds_against_a_rename_and_a_different_letter_case() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, settings) = protected_folder("protect-rename");
        let policy = protecting(&shared, vec![settings]);
        let output = run(
            "if mv .git moved-git 2>/dev/null; then echo moved-git; else echo rename-refused; fi; \
             if mv .git/hooks moved-hooks 2>/dev/null; then echo moved-hooks; else echo hooks-rename-refused; fi; \
             if mv wt/.git wt/moved 2>/dev/null; then echo moved-pointer; else echo pointer-rename-refused; fi; \
             if rm -rf .git 2>/dev/null; test ! -e .git/hooks/pre-commit; then echo removed; else echo remove-refused; fi; \
             if echo x >> .GIT/CONFIG 2>/dev/null; then echo wrote-upper; else echo upper-refused; fi; \
             if echo x >> .Git/Hooks/pre-commit 2>/dev/null; then echo wrote-mixed; else echo mixed-refused; fi; \
             if echo x >> .AGENT/SETTINGS.JSON 2>/dev/null; then echo wrote-settings-upper; else echo settings-upper-refused; fi",
            &shared,
            Duration::from_secs(20),
            4096,
            Some(&policy),
        )
        .unwrap()
        .output;

        assert!(output.contains("rename-refused"), "{output}");
        assert!(output.contains("hooks-rename-refused"), "{output}");
        assert!(output.contains("pointer-rename-refused"), "{output}");
        assert!(output.contains("remove-refused"), "{output}");
        assert!(shared.join(".git/hooks/pre-commit").exists());
        assert_eq!(
            std::fs::read_to_string(shared.join(".git/config")).unwrap(),
            "start\n"
        );

        // `.GIT` is the same folder only on a volume that ignores case.
        if shared.join(".GIT").exists() {
            assert!(output.contains("upper-refused"), "{output}");
            assert!(output.contains("mixed-refused"), "{output}");
            assert!(output.contains("settings-upper-refused"), "{output}");
        }
    }

    /// The chat-side tools set neither option, and nothing above applies to them.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_default_policy_still_writes_every_protected_path_and_sees_other_processes() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _settings) = protected_folder("protect-default");
        let plain = Policy::for_roots(std::slice::from_ref(&shared), None);
        let paths: Vec<&str> = crate::protect::CASES
            .iter()
            .map(|(path, _)| *path)
            .collect();

        for (path, verdict) in write_attempts(&plain, &shared, &paths) {
            assert_eq!(verdict, Some(false), "{path} for a default policy");
        }

        let mut other = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let listed = run(
            &format!("lsof -p {} 2>&1 | wc -l", other.id()),
            &shared,
            Duration::from_secs(20),
            4096,
            Some(&plain),
        )
        .unwrap()
        .output;

        assert!(listed.trim().parse::<usize>().unwrap() >= 2, "{listed}");

        other.kill().unwrap();
        other.wait().unwrap();
    }

    /// Landlock cannot carve an exception out of a writable folder: on Linux `protect` changes nothing for a
    /// command, and the file tools are what refuse. Characterised, so a kernel or crate change that starts to
    /// enforce it (or stops enforcing the rest) is noticed.
    #[cfg(target_os = "linux")]
    #[test]
    fn on_linux_protect_does_not_stop_a_sandboxed_command_from_writing_git_hooks() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _outside) = folders("protect-linux");

        std::fs::create_dir_all(shared.join(".git/hooks")).unwrap();

        let protected = Policy {
            hide_processes: true,
            ..protecting(&shared, Vec::new())
        };
        let result = run(
            "echo hook > .git/hooks/pre-commit && echo written",
            &shared,
            Duration::from_secs(10),
            4096,
            Some(&protected),
        )
        .unwrap();

        assert!(result.output.contains("written"), "{}", result.output);
    }

    /// The existing `cannot_read_the_environment_of_a_host_process` shape, through the `shell_run` path.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_sandboxed_command_cannot_read_the_environment_of_the_host_process() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _outside) = folders("host-environ");
        let policy = Policy::for_roots(std::slice::from_ref(&shared), None);
        let (name, value) = std::env::vars()
            .next()
            .expect("the test has an environment");
        let host = std::process::id();
        let result = run(
            &format!("cat /proc/self/environ >/dev/null && cat /proc/{host}/environ"),
            &shared,
            Duration::from_secs(20),
            4096,
            Some(&policy),
        )
        .unwrap();

        assert_ne!(result.exit_code, Some(0), "{}", result.output);
        assert!(
            !result.output.contains(&format!("{name}={value}")),
            "{}",
            result.output
        );
    }

    #[test]
    fn caches_go_to_the_temp_folder_unless_already_in_a_shared_folder() {
        let temp = Path::new("/tmp/neore-shell-1");
        let roots = vec![PathBuf::from("/work/project")];
        let env = cache_env(temp, &roots, |name| match name {
            "npm_config_cache" => Some("/work/project/.npm".into()),
            "PIP_CACHE_DIR" => Some("/home/me/.cache/pip".into()),
            "GOCACHE" => Some("relative/project".into()),
            _ => None,
        });
        let names: Vec<_> = env.iter().map(|(name, _)| *name).collect();

        assert!(!names.contains(&"npm_config_cache"));
        assert!(env.contains(&("PIP_CACHE_DIR", temp.join("cache/pip"))));
        assert!(env.contains(&("GOCACHE", temp.join("cache/go-build"))));
        assert!(env.contains(&("XDG_CACHE_HOME", temp.join("cache/xdg"))));
        assert!(!names.contains(&"CARGO_HOME") && !names.contains(&"RUSTUP_HOME"));
        assert_eq!(env.len(), CACHE_VARS.len() - 1);
        assert!(env.iter().all(|(_, path)| path.starts_with(temp)));
    }

    #[test]
    fn git_gets_an_empty_global_config_of_the_runs_own_and_nothing_of_the_persons() {
        let temp = Path::new("/tmp/neore-shell-1");
        let env = git_config_env(temp);
        let names: Vec<_> = env.iter().map(|(name, _)| *name).collect();

        // The machine's system file is not switched off: the sandbox never hid it.
        assert_eq!(names, ["GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME"]);
        assert!(env.contains(&(
            "GIT_CONFIG_GLOBAL",
            temp.join(GIT_CONFIG_FILE).into_os_string()
        )));
        // Every path names the run's own folder, so nothing under the person's home is pointed at.
        assert!(env
            .iter()
            .all(|(_, value)| Path::new(value).starts_with(temp)));
    }

    /// The control of the original failure must not depend on the host having a `~/.gitconfig`: this plants a home of its
    /// own with one. Under the sandbox (macOS) the run cannot read it, so `git` meets a refusal; with the run's own global
    /// file it meets an empty one.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_hidden_home_gitconfig_stops_git_unless_the_run_has_its_own_global_file() {
        if !sandbox_or_skip() {
            return;
        }

        let home = TempDir::new("neore-git-home").unwrap();
        let work = TempDir::new("neore-git-work").unwrap();

        std::fs::write(
            home.0.join(".gitconfig"),
            "[user]\n\tname = Planted\n\temail = planted@example.com\n",
        )
        .unwrap();

        let roots = vec![work.0.clone()];
        let plain = Policy::for_roots(&roots, Some(&home.0));
        let own = Policy {
            own_git_config: true,
            ..plain.clone()
        };
        // The shell inherits the real `HOME`, so the line points it at the planted one.
        let line = format!(
            "HOME='{}' git config --global --list 2>&1; echo exit=$?",
            home.0.display()
        );
        let output = |policy: &Policy| {
            run(&line, &work.0, Duration::from_secs(10), 4096, Some(policy))
                .unwrap()
                .output
        };
        let without = output(&plain);
        let with = output(&own);

        assert!(
            !without.contains("exit=0"),
            "the control: the hidden `~/.gitconfig` did not stop git, so this proves nothing: {without}"
        );
        assert!(
            with.trim() == "exit=0" && !with.contains("Planted"),
            "{with}"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn only_a_run_that_asks_for_it_gets_the_git_variables() {
        if !sandbox_or_skip() {
            return;
        }

        let dir = TempDir::new("neore-git-env").unwrap();
        let roots = vec![dir.0.clone()];
        let line = "echo \"global=${GIT_CONFIG_GLOBAL:-absent} xdg=${XDG_CONFIG_HOME:-absent}\"; \
                    test -z \"$GIT_CONFIG_GLOBAL\" || { test -f \"$GIT_CONFIG_GLOBAL\" && test ! -s \"$GIT_CONFIG_GLOBAL\" && echo empty-file; }";
        let plain = Policy::for_roots(&roots, crate::sandbox::home().as_deref());
        let asking = Policy {
            own_git_config: true,
            ..plain.clone()
        };
        let output = |policy: &Policy| {
            run(line, &dir.0, Duration::from_secs(10), 4096, Some(policy))
                .unwrap()
                .output
        };
        let without = output(&plain);
        let with = output(&asking);

        assert!(
            without.contains("global=absent") && !without.contains("empty-file"),
            "{without}"
        );
        assert!(
            !with.contains("global=absent") && with.contains("empty-file"),
            "{with}"
        );
    }

    #[test]
    fn the_private_temp_folder_is_removed_after_the_run() {
        let temp = TempDir::new("neore-shell").unwrap();
        let path = temp.0.clone();

        assert!(path.is_dir());
        drop(temp);
        assert!(!path.exists());
    }

    #[test]
    fn a_tail_keeps_the_end_and_drops_a_character_split_at_the_front() {
        let buffer = Mutex::new(Capture::default());

        store_tail(&buffer, "abé".as_bytes(), 3);
        store_tail(&buffer, b"xy", 3);

        let Capture {
            bytes, truncated, ..
        } = buffer.lock().unwrap().clone();

        assert!(truncated);
        // "é" is two bytes; the cut left only its second, which is not shown.
        assert_eq!(tail_text(&bytes, truncated, 3), ("xy".to_owned(), false));
    }

    #[test]
    fn a_tail_of_invalid_bytes_stays_within_its_cap() {
        // Each 0xFF decodes to a three-byte replacement, so a 6-byte cap is exceeded by the decoded text unless it is cut.
        let bytes = [0xFF_u8; 6];
        let (text, cut) = tail_text(&bytes, false, 6);

        assert!(text.len() <= 6, "{text:?} is {} bytes", text.len());
        assert!(cut);
        assert_eq!(text, "\u{FFFD}\u{FFFD}");
    }

    #[test]
    fn a_truncated_tail_of_continuation_bytes_is_not_dropped_whole() {
        // Binary output: a run of bytes that are continuation bytes but no character. Only the three a cut can split are skipped;
        // the rest decodes to replacement characters instead of vanishing.
        let bytes = [0x80_u8; 10];
        let (text, _) = tail_text(&bytes, true, 64);

        assert!(text.contains('\u{FFFD}'), "the output was lost: {text:?}");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn terminal_policy(name: &str) -> Option<(TestDir, Policy, PathBuf, PathBuf)> {
        if !sandbox_or_skip() {
            return None;
        }

        let (base, shared, outside) = folders(name);

        Some((
            base,
            Policy::for_roots(std::slice::from_ref(&shared), None),
            shared,
            outside,
        ))
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_terminal_output_does_not_change_once_its_end_is_reported() {
        let Some((_base, policy, shared, _)) = terminal_policy("sealed") else {
            return;
        };
        // A background child keeps the pipe open past the shell's exit and writes once more later. Guard, not a repro: the
        // group is killed with the shell, so the late line should never be written at all. The late write is checked both in
        // the output and as a file, because a writer that survives may write where no reader is left to keep it.
        let terminal = Terminal::start(
            "echo first; (sleep 1; echo late > late.txt; echo late) & exit 0",
            &shared,
            &policy,
            &[],
            64 * 1024,
            Duration::from_secs(20),
        )
        .unwrap();

        terminal.wait(Duration::from_secs(20)).expect("ended");
        let at_end = terminal.output().output;

        std::thread::sleep(Duration::from_millis(1500));

        assert!(at_end.contains("first"));
        assert!(
            !at_end.contains("late"),
            "a background child printed after the end: {at_end}"
        );
        assert_eq!(terminal.output().output, at_end);
        assert!(
            !shared.join("late.txt").exists(),
            "a background child wrote a file after the end"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_terminal_returns_at_once_and_reports_its_output_and_exit_later() {
        let Some((_base, policy, shared, _)) = terminal_policy("term-exit") else {
            return;
        };
        // The command waits for a gate the test opens after `start` has returned: returning at once is then shown by the command
        // still running, not by a wall-clock limit that a loaded machine can miss.
        let terminal = Terminal::start(
            "until [ -f gate ]; do sleep 0.05; done; echo first; echo second 1>&2; exit 3",
            &shared,
            &policy,
            &[],
            64 * 1024,
            Duration::from_secs(30),
        )
        .unwrap();

        assert!(terminal.output().exit_status.is_none());
        std::fs::write(shared.join("gate"), b"").unwrap();

        let exit = terminal.wait(Duration::from_secs(20)).expect("ended");
        let output = terminal.output();

        assert_eq!(exit.exit_code, Some(3));
        assert_eq!(output.exit_status, Some(exit));
        assert!(output.output.contains("first") && output.output.contains("second"));
        assert!(!output.truncated);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_killed_terminal_ends_with_its_group_and_says_so() {
        let Some((_base, policy, shared, _)) = terminal_policy("term-kill") else {
            return;
        };
        let terminal = Terminal::start(
            "sleep 30 & sleep 30",
            &shared,
            &policy,
            &[],
            1024,
            Duration::from_secs(60),
        )
        .unwrap();

        assert!(terminal.wait(Duration::from_millis(200)).is_none());
        terminal.kill();

        let exit = terminal.wait(Duration::from_secs(10)).expect("ended");

        assert_eq!(exit.exit_code, None);
        assert_eq!(exit.signal.as_deref(), Some("SIGKILL"));
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_terminal_keeps_the_tail_of_a_long_output_and_stops_at_its_timeout() {
        let Some((_base, policy, shared, _)) = terminal_policy("term-tail") else {
            return;
        };
        let long = Terminal::start(
            "yes | head -c 100000; echo END",
            &shared,
            &policy,
            &[],
            1000,
            Duration::from_secs(30),
        )
        .unwrap();

        long.wait(Duration::from_secs(20)).expect("ended");

        let output = long.output();

        assert!(output.truncated);
        assert_eq!(output.output.len(), 1000);
        assert!(output.output.ends_with("END\n"));

        let slow = Terminal::start(
            "sleep 30",
            &shared,
            &policy,
            &[],
            1024,
            Duration::from_millis(300),
        )
        .unwrap();

        assert_eq!(
            slow.wait(Duration::from_secs(10))
                .and_then(|exit| exit.signal),
            Some("SIGKILL".to_owned())
        );
    }

    /// The pid a background child wrote down, once it has.
    fn written_pid(file: &Path) -> i32 {
        let deadline = Instant::now() + Duration::from_secs(10);

        loop {
            if let Some(pid) = std::fs::read_to_string(file)
                .ok()
                .and_then(|text| text.trim().parse().ok())
            {
                return pid;
            }

            assert!(
                Instant::now() < deadline,
                "the background child never wrote its pid"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Whether `pid` is gone. A child that has exited but is not yet reaped by its parent still exists, so this waits for that too.
    #[cfg(unix)]
    fn process_gone(pid: i32) -> bool {
        let deadline = Instant::now() + Duration::from_secs(10);

        loop {
            // SAFETY: signal 0 sends nothing; it only asks whether the process exists. Only "no such process" counts as gone: a
            // process that exists but cannot be signalled (EPERM) is still alive.
            if unsafe { libc::kill(pid, 0) } != 0
                && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            {
                return true;
            }

            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_killed_terminal_takes_down_a_descendant_that_left_its_group() {
        let Some((_base, policy, shared, _)) = terminal_policy("setsid") else {
            return;
        };
        // The descendant starts its own session, and the one in the middle exits, so it is neither in the group nor a
        // child of a process in it.
        let terminal = Terminal::start(
            "(setsid sh -c 'echo $$ > child.pid; sleep 2; echo late > late.txt' >/dev/null 2>&1 &); sleep 600",
            &shared,
            &policy,
            &[],
            1024,
            Duration::from_secs(600),
        )
        .unwrap();
        let child = written_pid(&shared.join("child.pid"));

        terminal.kill();
        terminal.wait(Duration::from_secs(10)).expect("ended");

        assert!(
            process_gone(child),
            "the detached descendant outlived the terminal"
        );
        std::thread::sleep(Duration::from_millis(2500));
        assert!(
            !shared.join("late.txt").exists(),
            "the detached descendant wrote after the kill"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_run_past_its_timeout_takes_down_a_descendant_that_left_its_group() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _) = folders("setsid-run");
        let policy = Policy::for_roots(std::slice::from_ref(&shared), None);
        let output = run(
            "setsid sh -c 'echo $$ > child.pid; sleep 600' >/dev/null 2>&1 & wait",
            &shared,
            Duration::from_millis(500),
            1024,
            Some(&policy),
        )
        .unwrap();

        assert!(output.timed_out);
        assert!(
            process_gone(written_pid(&shared.join("child.pid"))),
            "the detached descendant outlived the run"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_process_named_with_bytes_that_are_not_utf_8_still_has_its_parent_read() {
        let stat = b"42 (bad\xff\xfename) S 7 42 42 0 -1 0";

        assert_eq!(parent_from_stat(stat), Some((7, true)));
        assert_eq!(parent_from_stat(b"42 (x) Z 9 1 1"), Some((9, false)));
    }

    #[test]
    fn the_descendants_of_a_pid_are_its_whole_subtree_and_nothing_else() {
        let processes = [
            (1, 0),
            (10, 1),
            (11, 10),
            (12, 10),
            (13, 12),
            (20, 1),
            (21, 20),
        ];
        let mut tree = descendants_of(10, &processes);

        tree.sort_unstable();
        assert_eq!(tree, [(11, 10), (12, 10), (13, 12)]);
        assert!(descendants_of(13, &processes).is_empty());
        assert!(descendants_of(99, &processes).is_empty());
    }

    #[test]
    fn the_descendants_walk_ends_on_a_cycle_or_a_repeated_pid() {
        let cycle = [(2, 3), (3, 2), (4, 3)];

        let mut tree = descendants_of(2, &cycle);
        tree.sort_unstable();
        assert_eq!(tree, [(3, 2), (4, 3)]);

        // A pid listed twice, once under each of two parents, as a list read while it was re-parented can show it.
        let repeated = [(5, 1), (6, 5), (7, 5), (7, 6), (8, 7)];
        let mut tree = descendants_of(5, &repeated);

        tree.sort_unstable();
        assert_eq!(tree, [(6, 5), (7, 5), (8, 7)]);
        assert!(descendants_of(1, &[(1, 1)]).is_empty());
    }

    /// Runs the rest of a `sh -c` line in a new session. macOS ships no `setsid` command.
    #[cfg(target_os = "macos")]
    const SETSID: &str = "perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sh -c";

    #[cfg(target_os = "macos")]
    #[test]
    fn a_killed_terminal_takes_down_a_descendant_that_left_its_group() {
        let Some((_base, policy, shared, _)) = terminal_policy("setsid") else {
            return;
        };
        // The descendant starts its own session from a subshell that stays, so it is in the tree and not in the group.
        let terminal = Terminal::start(
            &format!("({SETSID} 'echo $$ > child.pid; sleep 2; echo late > late.txt' >/dev/null 2>&1 & wait) & sleep 600"),
            &shared,
            &policy,
            &[],
            1024,
            Duration::from_secs(600),
        )
        .unwrap();
        let child = written_pid(&shared.join("child.pid"));

        terminal.kill();
        terminal.wait(Duration::from_secs(10)).expect("ended");

        assert!(
            process_gone(child),
            "the detached descendant outlived the terminal"
        );
        std::thread::sleep(Duration::from_millis(2500));
        assert!(
            !shared.join("late.txt").exists(),
            "the detached descendant wrote after the kill"
        );
    }

    /// The one in the middle exits, so the job is launchd's child (or init's) by the time the terminal ends, by itself or killed.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_terminal_that_ended_leaves_no_job_that_left_its_tree() {
        #[cfg(target_os = "linux")]
        const SETSID: &str = "setsid sh -c";

        for killed in [false, true] {
            let Some((_base, policy, shared, _)) = terminal_policy(&format!("job-{killed}")) else {
                return;
            };
            let rest = if killed {
                "sleep 600"
            } else {
                "while [ ! -e go ]; do sleep 0.02; done"
            };
            let terminal = Terminal::start(
                &format!("({SETSID} 'echo $$ > child.pid; while :; do sleep 0.1; done' >/dev/null 2>&1 &); {rest}"),
                &shared,
                &policy,
                &[],
                1024,
                Duration::from_secs(600),
            )
            .unwrap();
            let job = written_pid(&shared.join("child.pid"));

            if killed {
                terminal.kill();
            } else {
                std::fs::write(shared.join("go"), "").unwrap();
            }

            terminal.wait(Duration::from_secs(10)).expect("ended");
            assert!(
                process_gone(job),
                "the job outlived the terminal (killed: {killed})"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_run_past_its_timeout_takes_down_a_descendant_that_left_its_group() {
        if !sandbox_or_skip() {
            return;
        }

        let (_base, shared, _) = folders("setsid-run");
        let policy = Policy::for_roots(std::slice::from_ref(&shared), None);
        let output = run(
            &format!("{SETSID} 'echo $$ > child.pid; sleep 600' >/dev/null 2>&1 & wait"),
            &shared,
            // Long enough for the child to start and write its pid on a slow runner: the timeout must not come first.
            Duration::from_secs(5),
            1024,
            Some(&policy),
        )
        .unwrap();

        assert!(output.timed_out);
        assert!(
            process_gone(written_pid(&shared.join("child.pid"))),
            "the detached descendant outlived the run"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn ending_terminals_now_takes_down_a_background_child_when_the_call_returns() {
        let Some((_base, policy, shared, _)) = terminal_policy("end-now") else {
            return;
        };
        // The shell leaves a background child in its group, then waits on a second command, which keeps the terminal running.
        let terminal = Terminal::start(
            "sleep 600 & echo $! > child.pid; sleep 600",
            &shared,
            &policy,
            &[],
            1024,
            Duration::from_secs(600),
        )
        .unwrap();
        let child = written_pid(&shared.join("child.pid"));

        end_now([&terminal], Duration::from_secs(10));

        assert!(terminal.exited(), "the terminal did not end");
        assert!(
            process_gone(child),
            "the background child outlived the terminal"
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_terminal_writes_only_inside_the_shared_folder_and_sees_the_variables_it_was_given() {
        let Some((_base, policy, shared, outside)) = terminal_policy("term-write") else {
            return;
        };
        let terminal = Terminal::start(
            &format!(
                "echo \"$GREETING\"; echo in > inside.txt; echo out > '{}/escaped.txt' || echo refused",
                outside.display()
            ),
            &shared,
            &policy,
            &[("GREETING".to_owned(), "hello".to_owned())],
            64 * 1024,
            Duration::from_secs(30),
        )
        .unwrap();

        terminal.wait(Duration::from_secs(20)).expect("ended");

        let output = terminal.output().output;

        assert!(output.contains("hello"), "{output}");
        assert!(output.contains("refused"), "{output}");
        assert!(shared.join("inside.txt").exists());
        assert!(!outside.join("escaped.txt").exists());
    }
}
