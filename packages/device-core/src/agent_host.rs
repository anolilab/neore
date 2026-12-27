//! A coding agent (ACP) on the server, run by `neore-host` (ssh-environments.md §7, S7).
//!
//! The desktop has already checked the agent and the folder against the approvals the person gave in the local
//! window, and it speaks the protocol with the agent itself: the host only owns the process. It starts the agent
//! beside its sandbox, not inside it (the agent needs its model API, and runs its own tools under its own permission
//! modes; acp-agent-host.md §6), relays the agent's stdout and stderr back as chunk frames of the request that
//! started it (`frame.rs`: tag 1 stdout, tag 2 stderr) and feeds its stdin from the chunk frames the desktop sends
//! for that request. The request ends, with how the agent ended, when the agent does.
//!
//! What the host decides, because only this machine can:
//! - The working folder is resolved on THIS filesystem and must sit inside the shared folders the request names.
//! - The environment is built here, from this process's own (a list, not a copy: [`crate::agent_env`]), plus
//!   `SSH_AUTH_SOCK` when forwarding put one there, plus the variables the person set, which are validated again.
//! - The agent runs in a process group of its own. A stop signals the group (SIGTERM, then SIGKILL after a grace
//!   period), and the group is killed again when the agent exits, so the shells and tools it left die with it. A host
//!   that loses its desktop (the pipe ends) or is told to stop kills every agent group the same way. What left the group
//!   (`setsid`, `nohup … &`) carries the run's mark and is ended after it ([`crate::agent_run`]).
//! - The agent starts at a lower priority than the host and, on Linux, with an out-of-memory score that makes the kernel
//!   take it before the host or the session around it ([`AgentPriority`]), both relative to the host's own so an agent is
//!   never above it. What it starts inherits both.

// Everything below `run_agent` is for Unix; a Windows server refuses the request, and what only it uses is unused there.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::agent_env::{app_vars, built_env, default_ctype, validate_env_var};
use crate::frame::{CHUNK_HEADER_BYTES, CHUNK_TAG, STDERR_TAG};
use crate::outbox::Outbox;

mod launch;

use launch::plan_launch;

/// Agents running on one host at once.
pub const MAX_AGENTS: usize = 8;
const MAX_ARGS: usize = 50;
const MAX_ARG_BYTES: usize = 1000;
pub(crate) const MAX_ENV_VARS: usize = 100;
/// Bytes of an agent's output per chunk frame.
const CHUNK_BYTES: usize = 32 * 1024;
/// How long a polite stop waits before the group is killed.
const TERM_GRACE: Duration = Duration::from_secs(2);
/// How long the host waits for the output pipes to drain after the agent is gone. A descendant that left the group and
/// still holds a pipe must not keep the request open.
const DRAIN_GRACE: Duration = Duration::from_secs(1);
/// How often a thread waiting on a pipe looks up to see whether it is told to stop.
const POLL_SLICE: Duration = Duration::from_millis(100);
/// Bytes of the desktop's input an agent may leave unread before it is stopped: an agent that does not read its stdin
/// must not make the host keep what the desktop keeps sending.
pub const INPUT_BUDGET: usize = 8 * 1024 * 1024;

/// How much nicer than the host an agent runs, and the highest niceness there is.
#[cfg(unix)]
const AGENT_NICE_DELTA: libc::c_int = 10;
#[cfg(unix)]
const MAX_NICE: libc::c_int = 19;

/// How far an agent's `oom_score_adj` (Linux, -1000 to 1000) is raised above the host's, and its ceiling.
#[cfg(target_os = "linux")]
const AGENT_OOM_SCORE_DELTA: i32 = 500;
#[cfg(target_os = "linux")]
const MAX_OOM_SCORE_ADJ: i32 = 1000;

/// The niceness an agent gets when the host runs at `host`: below the host's, never above it.
#[cfg(unix)]
pub fn agent_niceness(host: libc::c_int) -> libc::c_int {
    host.saturating_add(AGENT_NICE_DELTA).min(MAX_NICE)
}

/// The `oom_score_adj` an agent gets when the host has `host`: the OOM killer takes the agent before the host, and the
/// host's own score is never lowered for it (a host below 0 counts as 0). Raising one's own score needs no privilege.
#[cfg(target_os = "linux")]
pub fn agent_oom_score_adj(host: i32) -> i32 {
    host.max(0)
        .saturating_add(AGENT_OOM_SCORE_DELTA)
        .min(MAX_OOM_SCORE_ADJ)
}

/// What an agent's priority is, worked out in the host before the fork (allocating is fine there) so the child only
/// makes plain syscalls.
#[cfg(unix)]
pub struct AgentPriority {
    nice: libc::c_int,
    #[cfg(target_os = "linux")]
    oom_score_adj: String,
}

#[cfg(unix)]
impl AgentPriority {
    /// Relative to the host's own niceness and (Linux) `oom_score_adj`, so an agent is never above the host.
    pub fn relative_to_host() -> Self {
        // SAFETY: `getpriority` takes no pointers.
        let nice = unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) };

        #[cfg(target_os = "linux")]
        let score = std::fs::read_to_string("/proc/self/oom_score_adj")
            .ok()
            .and_then(|text| text.trim().parse::<i32>().ok())
            .unwrap_or(0);
        #[cfg(not(target_os = "linux"))]
        let score = 0;

        Self::from_host(nice, score)
    }

    /// The priority for a host at `nice` and `oom_score_adj` (ignored off Linux).
    pub fn from_host(nice: libc::c_int, oom_score_adj: i32) -> Self {
        #[cfg(not(target_os = "linux"))]
        let _ = oom_score_adj;

        Self {
            nice: agent_niceness(nice),
            #[cfg(target_os = "linux")]
            oom_score_adj: agent_oom_score_adj(oom_score_adj).to_string(),
        }
    }

    /// Lowers the calling process's priority and raises its out-of-memory score. Runs in the child between `fork` and
    /// `exec` (so the agent never runs a moment unlowered), which allows only async-signal-safe calls: plain syscalls,
    /// no allocation, no locks. Best effort by design: an agent at the normal priority is better than one that cannot
    /// start (a container may refuse `setpriority` or have no writable `/proc`), so a failure is not reported.
    pub fn apply(&self) {
        // SAFETY: `setpriority` takes no pointers.
        unsafe {
            libc::setpriority(libc::PRIO_PROCESS, 0, self.nice);
        }

        #[cfg(target_os = "linux")]
        // SAFETY: the path is NUL-terminated and the buffer is the score formatted before the fork; `open`, `write`
        // and `close` are async-signal-safe.
        unsafe {
            let fd = libc::open(
                c"/proc/self/oom_score_adj".as_ptr(),
                libc::O_WRONLY | libc::O_CLOEXEC,
            );

            if fd >= 0 {
                libc::write(
                    fd,
                    self.oom_score_adj.as_ptr().cast(),
                    self.oom_score_adj.len(),
                );
                libc::close(fd);
            }
        }
    }
}

/// What the desktop asks the host to start.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentParams {
    #[serde(default)]
    pub args: Vec<String>,
    pub command: String,
    /// Absolute, on this machine, inside one of `roots`.
    pub cwd: String,
    /// The variables the person set (global, then the agent's own), and Claude Code's entrypoint name: applied on top
    /// of the built environment.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// The shared folders for this server.
    pub roots: Vec<String>,
    /// "Require sandbox for shell commands" turned OFF for this server, stored inverted like the desktop's: a request that
    /// leaves it out requires a sandbox. Read only for the first-party agent, whose policy the host builds.
    #[serde(default)]
    pub allow_unsandboxed_shell: bool,
    /// "Allow network for shell commands" turned ON for this server. Left out, the network is blocked. First-party only.
    #[serde(default)]
    pub allow_shell_network: bool,
    /// The person trusts what the project tells coding agents to run by itself (`project_settings.rs`). Left out, it is not trusted: a
    /// desktop from before that question cannot have asked it.
    #[serde(default)]
    pub trusts_project: bool,
    /// The gateway token a mint gave this session and the gateway's address, for the first-party agent only, in fields of
    /// their own so the person's variables and their limit never carry them. The host writes the token to the agent's
    /// standard input and the address into its policy. Both or neither; any other agent is refused a start that has them.
    /// `AgentParams` has no `Debug`, so the token cannot reach a log through this struct.
    #[serde(default)]
    pub gateway_token: Option<String>,
    #[serde(default)]
    pub gateway_url: Option<String>,
}

/// Variables the host sets itself, from what this machine has. The person's list is ignored for them: with forwarding on,
/// `SSH_AUTH_SOCK` is the socket the person approved for this server, and another value would point the agent's SSH
/// clients at a socket of someone else's choosing.
const HOST_SET: [&str; 1] = ["SSH_AUTH_SOCK"];

/// The environment the agent starts with on this machine: the built one, `SSH_AUTH_SOCK` if forwarding is on, then
/// the person's variables.
fn agent_environment(
    own: impl Iterator<Item = (String, String)>,
    user: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, String> {
    if user.len() > MAX_ENV_VARS {
        return Err(format!("at most {MAX_ENV_VARS} variables"));
    }

    let own: Vec<(String, String)> = own.collect();
    let mut env = built_env(own.iter().cloned());

    // Forwarding is the person's opt-in for this server. With it off the launch has no agent socket, so nothing is
    // passed on.
    if let Some((_, socket)) = own.iter().find(|(name, _)| name == "SSH_AUTH_SOCK") {
        env.insert("SSH_AUTH_SOCK".to_owned(), socket.clone());
    }

    for (name, value) in user {
        validate_env_var(name, value)?;

        // Left out, not refused: a variable set for the person's own agents (a password manager's socket, say) also
        // reaches the servers' agents, and must not make every start there fail.
        if HOST_SET.contains(&name.as_str()) {
            continue;
        }

        env.insert(name.clone(), value.clone());
    }

    default_ctype(&mut env, cfg!(target_os = "macos"));

    Ok(env)
}

/// The working folder on this machine: an existing folder inside the shared folders.
fn working_folder(params: &AgentParams) -> Result<PathBuf, String> {
    if !std::path::Path::new(&params.cwd).is_absolute() {
        return Err("the agent's folder is not an absolute path".into());
    }

    let roots = crate::host::request_roots(&params.roots)?;
    let folder = crate::fs::resolve_existing(&params.cwd, &roots)?;

    if !folder.is_dir() {
        return Err(format!("{}: not a folder", params.cwd));
    }

    Ok(folder)
}

fn validate_command(params: &AgentParams) -> Result<(), String> {
    if params.command.trim().is_empty()
        || params.command.len() > MAX_ARG_BYTES
        || params.command.contains('\0')
    {
        return Err("the agent needs a command".into());
    }

    if params.args.len() > MAX_ARGS
        || params
            .args
            .iter()
            .any(|arg| arg.len() > MAX_ARG_BYTES || arg.contains('\0'))
    {
        return Err("agent arguments: at most 50, each up to 1000 bytes".into());
    }

    Ok(())
}

/// One chunk frame: the tag, the request id, the bytes.
fn chunk_frame(tag: u8, id: u64, bytes: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(CHUNK_HEADER_BYTES + bytes.len());

    frame.push(tag);
    frame.extend_from_slice(&id.to_be_bytes());
    frame.extend_from_slice(bytes);
    frame
}

/// What the desktop's chunk frames for an agent's stdin arrive on, and how many of their bytes are still unread.
pub struct AgentInput {
    pub bytes: Receiver<Vec<u8>>,
    /// Added to by whoever queues a chunk, taken from by the thread that writes it to the agent.
    pub queued: Arc<AtomicUsize>,
}

/// How the agent ended: its exit code and signal. A wait that failed is a failure of the request, not an exit.
fn exit_report(status: std::io::Result<std::process::ExitStatus>) -> Result<Value, String> {
    let status = status.map_err(|error| format!("could not wait for the agent: {error}"))?;

    #[cfg(unix)]
    let signal = std::os::unix::process::ExitStatusExt::signal(&status);
    #[cfg(not(unix))]
    let signal: Option<i32> = None;

    Ok(json!({ "code": status.code(), "signal": signal }))
}

/// What `/bin/sh` runs before it becomes the agent (`exec`, so the agent keeps the pid and leads the group). It ends the agent's group when
/// this process is gone, however it went (a crash or a kill that no handler sees): a subshell in the group reads descriptor 3, a pipe whose
/// other end only this process holds, and at its end asks the group to end and kills it two seconds later. The desktop starts its agents
/// the same way (`LIFELINE` in `apps/desktop/src/acp/process.ts`, where it is explained). The agent's program and arguments are the
/// shell's own arguments, never part of its text. `sh` sets a `PWD`, which the environment built here has only when the person set one:
/// theirs waits in [`LAUNCH_PWD`] meanwhile.
#[cfg(unix)]
const LIFELINE: &str = "\
( ( trap '' TERM; read -r _ <&3; kill -s TERM 0; /bin/sleep 2 || sleep 2; kill -s KILL 0 ) </dev/null & ) >/dev/null 2>&1; exec 3<&-; \
unset PWD; if [ -n \"${NEORE_LAUNCH_PWD+x}\" ]; then export PWD=\"$NEORE_LAUNCH_PWD\"; unset NEORE_LAUNCH_PWD; fi; exec \"$@\"";
#[cfg(unix)]
const LAUNCH_PWD: &str = "NEORE_LAUNCH_PWD";

/// The shell that becomes the agent could only say that a program is missing on the agent's own error output, so it is looked for first: at
/// its path, or by its name on the agent's `PATH`.
#[cfg(unix)]
fn check_program(launch: &launch::Launch, cwd: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    let runs = |path: &std::path::Path| {
        std::fs::metadata(path)
            .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
    };
    let found = if launch.program.components().count() > 1 {
        runs(&cwd.join(&launch.program))
    } else {
        launch.env.get("PATH").is_some_and(|path| {
            std::env::split_paths(path).any(|dir| runs(&cwd.join(dir).join(&launch.program)))
        })
    };

    found
        .then_some(())
        .ok_or_else(|| "there is no such program, or it may not be run".to_owned())
}

/// Runs the agent until it exits or `stop` is set, relaying its output as chunk frames of request `id` on `outbox`
/// and feeding its stdin from `input` (the stream ending closes it). Returns how it ended. An error is a request
/// that could not be served: nothing was started, or the agent could not be waited for (its group is killed then).
/// Every thread it starts has ended when it returns.
#[cfg(unix)]
pub fn run_agent(
    params: &AgentParams,
    id: u64,
    outbox: &Outbox,
    input: AgentInput,
    stop: &AtomicBool,
) -> Result<Value, String> {
    use std::os::unix::process::CommandExt;

    validate_command(params)?;

    let cwd = working_folder(params)?;
    let env = agent_environment(app_vars(std::env::vars_os()), &params.env)?;
    let mut launch = plan_launch(params, &cwd, env, crate::login_path::login_path)?;

    check_program(&launch, &cwd)
        .map_err(|error| format!("could not start {}: {error}", params.command))?;

    if let Some(pwd) = launch.env.remove("PWD") {
        launch.env.insert(LAUNCH_PWD.to_owned(), pwd);
    }
    let mark = crate::agent_run::new_mark()
        .map_err(|error| format!("could not mark the agent's processes: {error}"))?;
    // The write end stays here until the agent is gone; both ends are close-on-exec, so no other agent holds it.
    let (lifeline, _held) =
        std::io::pipe().map_err(|error| format!("could not make the agent's lifeline: {error}"))?;
    let mut command = Command::new("/bin/sh");

    command
        .args(["-c", LIFELINE, "sh"])
        .arg(&launch.program)
        .args(&launch.args)
        .current_dir(&cwd)
        .env_clear()
        .envs(&launch.env)
        .env(crate::agent_run::MARK, crate::agent_run::mark_value(&mark))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);

    let priority = AgentPriority::relative_to_host();

    let lifeline_fd = std::os::fd::AsRawFd::as_raw_fd(&lifeline);

    // SAFETY: `apply` and `give_lifeline` make only async-signal-safe syscalls, which is all that may run between fork and exec.
    unsafe {
        command.pre_exec(move || {
            priority.apply();

            crate::shell::give_lifeline(lifeline_fd)
        });
    }

    let mut child = command
        .spawn()
        .map_err(|error| format!("could not start {}: {error}", params.command))?;
    let pid = child.id();
    // Noted for as long as the agent lives, so a host told to stop (SIGTERM) ends it with its group.
    let _tracked = crate::shell::Tracked::new(pid);

    crate::agent_run::watch(pid, &mark);

    let failed = Arc::new(AtomicBool::new(false));
    // The agent is gone: the writer of its stdin has nothing left to write to.
    let exited = Arc::new(AtomicBool::new(false));
    // The output has had its chance to drain: a pump still waiting on a pipe a descendant holds open stops now.
    let drained = Arc::new(AtomicBool::new(false));
    let mut threads = Vec::new();

    if let Some(pipe) = child.stdin.take() {
        let exited = Arc::clone(&exited);

        let preamble = launch.preamble.map(String::into_bytes);

        threads.push(thread::spawn(move || {
            feed_stdin(pipe, preamble, &input, &exited);
        }));
    }

    let mut pumps = Vec::new();

    for (pipe, tag) in [
        (child.stdout.take().map(Pipe::Out), CHUNK_TAG),
        (child.stderr.take().map(Pipe::Err), STDERR_TAG),
    ] {
        let Some(pipe) = pipe else { continue };
        let (outbox, failed, drained) = (outbox.clone(), Arc::clone(&failed), Arc::clone(&drained));

        pumps.push(thread::spawn(move || {
            pump_output(pipe, tag, id, &outbox, &failed, &drained);
        }));
    }

    let mut terminated: Option<Instant> = None;
    let mut killed = false;

    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) => {}
            Err(error) => {
                // Nobody can say how it ended, and nothing watches it any more: it does not keep running.
                signal_group(pid, libc::SIGKILL);

                break Err(error);
            }
        }

        if (stop.load(Ordering::SeqCst) || failed.load(Ordering::SeqCst)) && terminated.is_none() {
            signal_group(pid, libc::SIGTERM);
            terminated = Some(Instant::now());
        }

        if let Some(since) = terminated {
            if !killed && since.elapsed() >= TERM_GRACE {
                signal_group(pid, libc::SIGKILL);
                killed = true;
            }
        }

        thread::sleep(Duration::from_millis(20));
    };

    exited.store(true, Ordering::SeqCst);
    // The leader is gone; what it started in its group goes too.
    signal_group(pid, libc::SIGKILL);
    // And what left the group, before the pipes are drained: it may hold them.
    crate::agent_run::end(&mark, crate::agent_run::LEFT_GRACE);

    let deadline = Instant::now() + DRAIN_GRACE;

    while pumps.iter().any(|pump| !pump.is_finished()) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }

    drained.store(true, Ordering::SeqCst);
    threads.extend(pumps);

    for thread in threads {
        let _ = thread.join();
    }

    exit_report(status)
}

#[cfg(not(unix))]
pub fn run_agent(
    _params: &AgentParams,
    _id: u64,
    _outbox: &Outbox,
    _input: AgentInput,
    _stop: &AtomicBool,
) -> Result<Value, String> {
    Err("coding agents are not supported on a Windows server yet".into())
}

/// Whether this host can run agents.
pub const SUPPORTED: bool = cfg!(unix);

#[cfg(unix)]
enum Pipe {
    Err(std::process::ChildStderr),
    Out(std::process::ChildStdout),
}

#[cfg(unix)]
impl Read for Pipe {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Pipe::Err(pipe) => pipe.read(buffer),
            Pipe::Out(pipe) => pipe.read(buffer),
        }
    }
}

#[cfg(unix)]
impl std::os::fd::AsRawFd for Pipe {
    fn as_raw_fd(&self) -> std::os::fd::RawFd {
        match self {
            Pipe::Err(pipe) => pipe.as_raw_fd(),
            Pipe::Out(pipe) => pipe.as_raw_fd(),
        }
    }
}

/// Waits up to [`POLL_SLICE`] for `fd` to be ready for `events`. `Ok(false)` is the timeout.
#[cfg(unix)]
fn ready(fd: std::os::fd::RawFd, events: libc::c_short) -> std::io::Result<bool> {
    let mut poll = libc::pollfd {
        fd,
        events,
        revents: 0,
    };

    // SAFETY: one valid pollfd, and a count of one.
    let result = unsafe { libc::poll(&mut poll, 1, POLL_SLICE.as_millis() as libc::c_int) };

    if result < 0 {
        let error = std::io::Error::last_os_error();

        return if error.kind() == std::io::ErrorKind::Interrupted {
            Ok(false)
        } else {
            Err(error)
        };
    }

    Ok(result > 0)
}

/// Relays one of the agent's output pipes as chunk frames until it ends, `done` is set, or nobody reads the output
/// any more (`failed` is set then). It looks up every [`POLL_SLICE`], so a descendant that left the agent's group and
/// holds the pipe open cannot keep this thread, or the request, alive past `done`.
#[cfg(unix)]
fn pump_output<R: Read + std::os::fd::AsRawFd>(
    mut pipe: R,
    tag: u8,
    id: u64,
    outbox: &Outbox,
    failed: &AtomicBool,
    done: &AtomicBool,
) {
    let mut buffer = vec![0u8; CHUNK_BYTES];

    loop {
        match ready(pipe.as_raw_fd(), libc::POLLIN) {
            Ok(true) => {}
            Ok(false) if done.load(Ordering::SeqCst) => break,
            Ok(false) => continue,
            Err(_) => break,
        }

        match pipe.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                if !relay(outbox, &chunk_frame(tag, id, &buffer[..read]), done) {
                    // The desktop is gone, or the connection stopped taking output: nobody reads the agent.
                    failed.store(true, Ordering::SeqCst);

                    break;
                }
            }
        }

        if done.load(Ordering::SeqCst) {
            break;
        }
    }
}

/// Queues an output frame, waiting for room while the connection is behind (that holds the agent back, which is the
/// point) and giving up once `done` says the request is over.
#[cfg(unix)]
fn relay(outbox: &Outbox, frame: &[u8], done: &AtomicBool) -> bool {
    loop {
        match outbox.offer(frame) {
            Ok(()) => return true,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if done.load(Ordering::SeqCst) {
                    return false;
                }

                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return false,
        }
    }
}

/// Writes the desktop's input to the agent's stdin until the stream ends, the agent exits or the pipe closes. The pipe
/// is non-blocking, so an agent that does not read it cannot hold this thread past its own exit.
#[cfg(unix)]
fn feed_stdin(
    mut pipe: std::process::ChildStdin,
    preamble: Option<Vec<u8>>,
    input: &AgentInput,
    exited: &AtomicBool,
) {
    use std::os::fd::AsRawFd;

    let fd = pipe.as_raw_fd();

    // SAFETY: plain fcntl calls on a descriptor this thread owns.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);

        libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
    }

    // The first-party agent's keys go first, before any of the desktop's bytes are taken from the queue.
    if let Some(line) = preamble {
        if write_until_exit(&mut pipe, &line, exited).is_err() {
            return;
        }
    }

    loop {
        match input.bytes.recv_timeout(POLL_SLICE) {
            Ok(bytes) => {
                input.queued.fetch_sub(bytes.len(), Ordering::SeqCst);

                if write_until_exit(&mut pipe, &bytes, exited).is_err() {
                    break;
                }
            }
            Err(RecvTimeoutError::Timeout) if !exited.load(Ordering::SeqCst) => {}
            Err(_) => break,
        }
    }
}

#[cfg(unix)]
fn write_until_exit(
    pipe: &mut std::process::ChildStdin,
    mut bytes: &[u8],
    exited: &AtomicBool,
) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;

    while !bytes.is_empty() {
        match pipe.write(bytes) {
            Ok(written) => bytes = &bytes[written..],
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if exited.load(Ordering::SeqCst) {
                    return Err(error);
                }

                ready(pipe.as_raw_fd(), libc::POLLOUT)?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }

    Ok(())
}

/// Signals the process group `process_group(0)` made for the agent. ESRCH (already gone) is the goal, not an error.
#[cfg(unix)]
fn signal_group(pid: u32, signal: libc::c_int) {
    // SAFETY: plain syscall with no memory arguments; the group is one this process made.
    unsafe {
        libc::kill(-(pid as libc::pid_t), signal);
    }
}

#[cfg(test)]
mod tests;
