//! N-API addon around `device-core`, for the Electron shell (`apps/desktop`).
//!
//! The surface is what the shell needs and nothing more: pairing, the servers
//! reached over SSH, the signed manifest, executing one relayed call, the local
//! approval and settings commands, and the audit tail. Envelope signing and verification are not
//! exported; they happen inside `execute`, `pair` and `manifest`.
//!
//! Structured values cross as JSON strings (the Rust serde types are the one
//! definition of the wire shape). Blocking work (a prompt can wait five
//! minutes, a shell command runs for up to ten) runs on tokio's blocking pool,
//! not libuv's four threads, and every promise settles: a panic or join error
//! rejects it.

#[cfg(target_os = "macos")]
mod touch_id;

use std::collections::HashMap;
use std::panic::{self, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use device_core::acp::AcpUpdate;
use device_core::acp_call::OriginSession;
use device_core::acp_install::InstallRequest;
use device_core::acp_install_npm::NpmInstallRequest;
use device_core::acp_install_uv::UvInstallRequest;
use device_core::acp_permission::PermissionRequest;
use device_core::acp_question::{Answer as QuestionAnswer, QuestionRequest};
use device_core::acp_terminal::TerminalRequest;
use device_core::acp_worktree::RunEvent;
use device_core::engine::{FilesRequest, HostSpec, LoadAgent, SettingsUpdate};
use device_core::envelope::Signed;
use device_core::fs::MediaRead;
use device_core::install::{Bundle, Root};
use device_core::media::Kind;
use device_core::request_rules::GitOutput;
use device_core::shell::{self, Terminal};
use device_core::token_usage::Source;
use device_core::unattended::OriginPlace;
use device_core::usage::{self, Identity};
use device_core::{DeviceState, Event};
use napi::bindgen_prelude::{
    spawn_blocking, Buffer, Env, Error, Function, PromiseRaw, Result, ToNapiValue,
};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi_derive::napi;

/// The highest integer a JS number holds exactly; prompt ids stay far below it.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn to_json<T: serde::Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|error| Error::from_reason(error.to_string()))
}

/// A running session a prompt nobody typed is about to reach.
#[napi(object, js_name = "OriginSession")]
pub struct OriginSessionJs {
    pub agent_key: String,
    /// What the agent called itself in its handshake.
    pub agent_name: String,
    /// The agent's process has had no prompt before, and its session was opened anew.
    pub is_first: bool,
    /// The id of the call that brought the prompt.
    pub call_id: String,
    /// The folder it runs in.
    pub folder: String,
    /// The agent's own id of it.
    pub native_session_id: String,
    pub session_id: String,
}

/// What git printed in a session's worktree (`GitOutput` in `request_rules/git.rs`).
#[napi(object)]
pub struct WorktreeGit {
    pub config: String,
    pub folders: String,
    pub index: String,
}

/// The origin of a call, as `acpPrepare` gave it (JSON).
fn call_origin(json: &str) -> Result<device_core::envelope::CallOrigin> {
    serde_json::from_str(json).map_err(|_| Error::from_reason("unknown origin"))
}

/// Runs `task` on the blocking pool and settles the promise with its result.
fn blocking<'env, T, F>(env: &'env Env, task: F) -> Result<PromiseRaw<'env, T>>
where
    T: 'static + Send + ToNapiValue,
    F: FnOnce() -> std::result::Result<T, String> + Send + 'static,
{
    env.spawn_future(async move {
        spawn_blocking(task)
            .await
            .map_err(|error| Error::from_reason(format!("device task failed: {error}")))?
            .map_err(Error::from_reason)
    })
}

/// The source the desktop names; none for everything.
fn usage_source(name: Option<String>) -> Result<Option<Source>> {
    name.map(|name| Source::try_from(name).map_err(Error::from_reason))
        .transpose()
}

/// Runs a reading of the coding agents' logs on a thread of its own, whose priority it lowers, and settles the promise with its answer.
fn reading<'env>(
    env: &'env Env,
    read: impl FnOnce() -> std::result::Result<String, String> + Send + 'static,
) -> Result<PromiseRaw<'env, String>> {
    let (done, answer) = napi::tokio::sync::oneshot::channel();

    std::thread::Builder::new()
        .name("agent-usage".into())
        .spawn(move || done.send(read()))
        .map_err(|_| Error::from_reason("no_thread"))?;

    env.spawn_future(async move {
        // Dropped without a word when the thread panicked.
        answer
            .await
            .unwrap_or_else(|_| Err("failed".to_owned()))
            .map_err(Error::from_reason)
    })
}

/// Whether a relative, `/`-separated path holds a credential name on the shared list (`device_core::secret_names`):
/// the one list every reader of a person's folder uses, so the desktop keeps no copy of it.
#[napi]
pub fn is_secret_path(path: String) -> bool {
    device_core::secret_names::is_secret_path(&path)
}

/// Puts what the desktop fetched into the person's repository (`device_core::fs::git_store`): the finished pack, and a remote-tracking ref
/// with its log line. Resolves to `false` when the ref is not where the request says any more. `request` is JSON.
#[napi]
pub fn git_receive<'env>(env: &'env Env, request: String) -> Result<PromiseRaw<'env, bool>> {
    blocking(env, move || device_core::fs::git_store::receive(&request))
}

/// What a tool file is, for "is this still the file the person confirmed": take it for `node` and `npm` when the
/// person confirms an npm agent install (in the confirmation, not just before the install runs) and pass the two
/// values back unchanged as `nodeIdentity` and `npmIdentity` of `acpInstallNpm`, which refuses a tool that is no
/// longer that file. `null` when the path names no file. The value is opaque.
#[napi]
pub fn tool_identity(path: String) -> Option<String> {
    device_core::acp_install_npm::tool_identity(std::path::Path::new(&path))
}

/// A new mark for the processes of one coding agent, and the variable to set in its environment as `[name, value, mark]`
/// (`device_core::agent_run`). `null` where the system ends an agent's processes by itself (Windows).
#[napi]
pub fn agent_run_mark() -> Result<Option<Vec<String>>> {
    #[cfg(unix)]
    {
        use device_core::agent_run::{mark_value, new_mark, MARK};

        let mark = new_mark().map_err(|error| Error::from_reason(error.to_string()))?;

        Ok(Some(vec![MARK.to_owned(), mark_value(&mark), mark]))
    }
    #[cfg(not(unix))]
    {
        Ok(None)
    }
}

/// The agent `pid` was started with `mark`: what it starts from now on is followed.
#[napi]
pub fn agent_run_watch(pid: u32, mark: String) {
    #[cfg(unix)]
    device_core::agent_run::watch(pid, &mark);
    #[cfg(not(unix))]
    let _ = (pid, mark);
}

/// The agent of `mark` is gone. Resolves once everything it left running has ended, by itself or killed after a grace.
#[napi]
pub fn agent_run_end<'env>(env: &'env Env, mark: String) -> Result<PromiseRaw<'env, ()>> {
    blocking(env, move || {
        #[cfg(unix)]
        device_core::agent_run::end(&mark, device_core::agent_run::LEFT_GRACE);
        #[cfg(not(unix))]
        let _ = mark;

        Ok(())
    })
}

/// Kills every agent and every terminal of this app with everything they started, before it returns: the app is quitting.
#[napi]
pub fn agent_runs_kill() {
    #[cfg(unix)]
    device_core::agent_run::kill_all();
}

/// Whether the system asks programs to save power (`device_core::low_power`).
#[napi]
pub fn low_power_mode() -> bool {
    device_core::low_power::is_on()
}

/// A process by its pid and its start (`device_core::usage::Identity`). `started` is opaque: only to be compared and given back.
#[napi(object)]
pub struct ProcessIdentity {
    pub pid: u32,
    pub started: f64,
}

/// What one process uses (`device_core::usage`), times in seconds and memory in KiB. The three figures are missing where the system
/// does not tell them; `reaped`, the time of the children it has waited for, always is on Windows.
#[napi(object)]
pub struct ProcessUsage {
    pub pid: u32,
    pub ppid: u32,
    pub started: f64,
    /// Its process group; 0 on Windows.
    pub group: u32,
    /// The name of its program: no path, no argument.
    pub name: String,
    /// The root of the Linux scope it runs in, whose row has its figures already.
    pub within: Option<u32>,
    /// There is one of it per person (`gpg-agent`, `ssh`), so it is nobody's leftover.
    pub serves_everyone: bool,
    /// It has ended, and its parent has not asked how yet.
    pub has_ended: bool,
    pub cpu: Option<f64>,
    pub reaped: Option<f64>,
    pub memory_kb: Option<f64>,
    /// Bytes read from and written to disks since its start, where the system tells.
    pub disk_read: Option<f64>,
    pub disk_written: Option<f64>,
}

/// One sample of the processes in `roots` with everything below them, and of those in `known` that still run, wherever they stand
/// now, and on macOS of the members of the process groups in `groups`. On Linux the row of an agent in a scope of its own has the
/// figures of the whole scope, and those with `within` are not to be added to it.
#[napi]
pub fn process_usage<'env>(
    env: &'env Env,
    roots: Vec<u32>,
    known: Vec<ProcessIdentity>,
    groups: Vec<u32>,
    disk: Option<bool>,
) -> Result<PromiseRaw<'env, Vec<ProcessUsage>>> {
    blocking(env, move || {
        let known: Vec<Identity> = known
            .iter()
            .map(|id| Identity {
                pid: id.pid,
                started: id.started as u64,
            })
            .collect();
        let rows = usage::read(&usage::Request {
            roots: &roots,
            known: &known,
            groups: &groups,
            disk: disk.unwrap_or(false),
        })
        .map_err(|error| error.to_string())?;

        Ok(rows
            .into_iter()
            .map(|row| {
                let disk = row.figures.as_ref().and_then(|figures| figures.disk);

                ProcessUsage {
                    pid: row.id.pid,
                    ppid: row.parent,
                    started: row.id.started as f64,
                    group: row.group,
                    serves_everyone: row.serves_everyone(),
                    has_ended: row.has_ended,
                    within: row.within,
                    name: row.name,
                    cpu: row.figures.as_ref().map(|figures| figures.cpu),
                    reaped: row.figures.as_ref().and_then(|figures| figures.reaped),
                    memory_kb: row.figures.map(|figures| figures.memory_kb as f64),
                    disk_read: disk.map(|disk| disk.read as f64),
                    disk_written: disk.map(|disk| disk.written as f64),
                }
            })
            .collect())
    })
}

/// Ends a process that an agent started (`device_core::usage::stop`), judged by its pid and its start right before. `signalled`, `gone`
/// (it had ended, or the pid is another process's by now) or `refused`.
#[napi]
pub fn process_stop(process: ProcessIdentity, force: bool) -> &'static str {
    let id = Identity {
        pid: process.pid,
        started: process.started as u64,
    };

    match usage::stop(id, force) {
        usage::Stopped::Signalled => "signalled",
        usage::Stopped::Gone => "gone",
        usage::Stopped::Refused => "refused",
    }
}

/// A request id from JS: an exact positive integer.
fn request_id(id: f64) -> Result<u64> {
    if id.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(&id) {
        Ok(id as u64)
    } else {
        Err(Error::from_reason("invalid request id"))
    }
}

/// A file an agent's reply refers to (`acpReadMedia`). `status` is `read`, `too_large` or `refused`; `bytes` is set
/// only for `read`, and nothing else is filled for `refused`.
#[napi(object)]
pub struct AcpMedia {
    pub bytes: Option<Buffer>,
    /// `image` (shown in the message) or `file` (offered for download).
    pub kind: String,
    pub mime: String,
    pub name: String,
    pub size: f64,
    pub status: String,
}

/// One answer of the files view (`folderFiles`): `meta` is JSON, `bytes` is set only for a read that gave text, an image or a PDF.
#[napi(object)]
pub struct HostFilesAnswer {
    pub bytes: Option<Buffer>,
    pub meta: String,
}

/// The coding agent session that uses the most of one thing the computer is short of.
#[napi(object)]
pub struct LoadReportAgent {
    pub session_id: String,
    pub agent: String,
    /// Memory in MiB, or the share of all processor cores in percent.
    pub amount: u32,
    /// The turn it runs, if it runs one.
    pub turn_id: Option<String>,
}

impl From<LoadReportAgent> for LoadAgent {
    fn from(value: LoadReportAgent) -> Self {
        Self {
            session_id: value.session_id,
            agent: value.agent,
            amount: value.amount,
            turn_id: value.turn_id,
        }
    }
}

fn media_result(read: MediaRead) -> AcpMedia {
    let kind = |kind: Kind| match kind {
        Kind::Image => "image",
        Kind::File => "file",
    };

    match read {
        MediaRead::Read(file) => AcpMedia {
            bytes: Some(Buffer::from(file.bytes)),
            kind: kind(file.kind).to_owned(),
            mime: file.mime.to_owned(),
            name: file.name,
            size: file.size as f64,
            status: "read".to_owned(),
        },
        MediaRead::TooLarge { mime, name, size } => AcpMedia {
            bytes: None,
            kind: "file".to_owned(),
            mime: mime.to_owned(),
            name,
            size: size as f64,
            status: "too_large".to_owned(),
        },
        MediaRead::Refused => AcpMedia {
            bytes: None,
            kind: String::new(),
            mime: String::new(),
            name: String::new(),
            size: 0.0,
            status: "refused".to_owned(),
        },
    }
}

/// Terminals the computer's coding agents run at once, across every session. The main process caps each session lower.
const MAX_TERMINALS: usize = 32;

/// The longest a `acpTerminalWait` waits: past the longest a terminal may run, so it always settles with the exit.
const TERMINAL_WAIT: Duration = Duration::from_secs(11 * 60);
/// How long quitting waits for the agent's terminals to end once their groups are signalled.
const STOP_WAIT: Duration = Duration::from_secs(2);
/// How long quitting waits for the starts still in progress to settle before it ends the terminals without them.
const START_WAIT: Duration = Duration::from_secs(5);

#[derive(Default)]
struct Slots {
    running: HashMap<u64, Arc<Terminal>>,
    /// Starts that have reserved a place and are still spawning: they count against the cap like a running terminal.
    starting: usize,
    /// Set by `close`. No start reserves a place or spawns after it, and `stop` drains once every reserved one has
    /// settled or [`START_WAIT`] has passed.
    stopping: bool,
    /// Set once `stop` has drained: a terminal that settles later is ended by its own start.
    drained: bool,
}

/// The terminals coding agents started, by handle, and the starts still spawning.
#[derive(Default)]
struct Terminals {
    slots: Mutex<Slots>,
    settled: Condvar,
}

impl Terminals {
    /// Reserves a place before the spawn: starts that run together count each other, so they cannot all pass the check and
    /// spawn past the cap.
    fn reserve(&self) -> std::result::Result<(), String> {
        let mut slots = self.slots.lock().unwrap();

        if slots.stopping {
            return Err("the app is shutting down".into());
        }

        if slots.running.len() + slots.starting >= MAX_TERMINALS {
            return Err("too many terminals are running".into());
        }

        slots.starting += 1;

        Ok(())
    }

    /// Gives up a reservation and keeps what it started, under one lock. A terminal started once shutdown has begun is kept
    /// too, so `stop` (waiting for this) ends it with the rest, and the start is refused.
    fn settle(
        &self,
        handle: u64,
        started: std::result::Result<Terminal, String>,
    ) -> std::result::Result<u64, String> {
        let mut slots = self.slots.lock().unwrap();

        slots.starting -= 1;
        self.settled.notify_all();

        let terminal = started?;

        if slots.drained {
            drop(slots);
            shell::end_now(std::iter::once(&terminal), STOP_WAIT);

            return Err("the app is shutting down".into());
        }

        slots.running.insert(handle, Arc::new(terminal));

        if slots.stopping {
            return Err("the app is shutting down".into());
        }

        Ok(handle)
    }

    fn get(&self, handle: u64) -> Option<Arc<Terminal>> {
        self.slots.lock().unwrap().running.get(&handle).cloned()
    }

    fn remove(&self, handle: u64) -> Option<Arc<Terminal>> {
        self.slots.lock().unwrap().running.remove(&handle)
    }

    /// Reserves a place, runs `run` with every spawn it makes gated on `admit`, and keeps what it started.
    fn start(
        self: &Arc<Self>,
        handle: u64,
        run: impl FnOnce() -> std::result::Result<Terminal, String>,
    ) -> std::result::Result<u64, String> {
        self.reserve()?;

        let gate = Arc::clone(self);
        // Settled even when the start panics: `stop` waits for every reservation.
        let started = panic::catch_unwind(AssertUnwindSafe(|| {
            shell::with_spawn_gate(move || gate.admit(), run)
        }))
        .unwrap_or_else(|_| Err("the terminal failed to start".into()));

        self.settle(handle, started)
    }

    /// Asked under the slots lock right before a start spawns: once `close` has run, a start that reaches its spawn is
    /// refused, so a start `stop` stopped waiting for never spawns.
    fn admit(&self) -> std::result::Result<(), String> {
        if self.slots.lock().unwrap().stopping {
            return Err("the app is shutting down".into());
        }

        Ok(())
    }

    /// Admits no further start.
    fn close(&self) {
        self.slots.lock().unwrap().stopping = true;
    }

    /// Waits up to [`START_WAIT`] for every reserved start to settle, then ends every terminal and waits for them.
    /// Signalled here, not left to the watchers: quitting exits the process right after this returns. Call after
    /// `close`.
    ///
    /// A start still blocked after the wait (a folder on a hung mount) does not hold quitting up: `stop` returns without
    /// it, and when it resumes it is refused at its spawn by `admit`, so it starts nothing.
    fn stop(&self) {
        let slots = self.slots.lock().unwrap();
        let (mut slots, _) = self
            .settled
            .wait_timeout_while(slots, START_WAIT, |slots| slots.starting > 0)
            .unwrap();

        slots.drained = true;

        let ended: Vec<Arc<Terminal>> = slots
            .running
            .drain()
            .map(|(_, terminal)| terminal)
            .collect();

        drop(slots);
        shell::end_now(ended.iter().map(|terminal| terminal.as_ref()), STOP_WAIT);
    }
}

#[napi]
pub struct DeviceCore {
    state: Arc<DeviceState>,
    next_terminal: AtomicU64,
    terminals: Arc<Terminals>,
}

#[napi]
impl DeviceCore {
    /// `dataDir` holds `device.json` and the audit log. `onEvent` receives a JSON
    /// string per engine event: `{"type":"prompt","prompt":…}`,
    /// `{"type":"progress",…}` or `{"type":"changed"}`. It is called from engine
    /// threads and must not block. `hostBundle` is the folder with the `neore-host` binaries this build ships and
    /// their checksums; without it a server's host software cannot be installed from here.
    #[napi(constructor)]
    pub fn new(
        data_dir: String,
        on_event: Function<String, ()>,
        host_bundle: Option<String>,
    ) -> Result<Self> {
        // Weak: the sink never keeps the Node process alive by itself.
        let sink = on_event
            .build_threadsafe_function::<String>()
            .callee_handled::<false>()
            .weak::<true>()
            .build_callback(|context| Ok(context.value))?;
        let state = DeviceState::new(
            std::path::Path::new(&data_dir),
            Box::new(move |event: Event| {
                if let Ok(json) = serde_json::to_string(&event) {
                    let _ = sink.call(json, ThreadsafeFunctionCallMode::NonBlocking);
                }
            }),
        );
        // A bundle that cannot be read is kept as the reason an install is refused, not as a failure to start.
        let state = match host_bundle {
            Some(folder) => {
                state.with_host_bundle(Bundle::load(std::path::Path::new(&folder)), Root::Home)
            }
            None => state,
        };

        #[cfg(target_os = "macos")]
        let state = state.with_touch_id(Arc::new(touch_id::TouchId));
        let state = Arc::new(state);

        // Reconnects a server the user connected when its link drops, and reaps what a lost session left running.
        state.supervise();

        Ok(DeviceCore {
            next_terminal: AtomicU64::new(1),
            state,
            terminals: Arc::default(),
        })
    }

    /// `{ accountLabel, deviceId, platform }` (JSON).
    #[napi]
    pub fn status(&self) -> Result<String> {
        to_json(&self.state.status())
    }

    /// Stores the pairing once the user confirms it in the approval window.
    /// Resolves `false` when declined or unanswered.
    #[napi]
    pub fn pair<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        secret: String,
        account_label: String,
    ) -> Result<PromiseRaw<'env, bool>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || state.pair(&device_id, &secret, &account_label))
    }

    /// The program that connects a coding agent to this app's own MCP server: the shipped host binary, after it was hashed.
    #[napi]
    pub fn mcp_bridge_program<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || state.mcp_bridge_program())
    }

    /// The signed tool manifest (`{ payload, signature }`, JSON): this computer's, or the named server's, which
    /// is signed with that server's own secret. `takes_simulators`: whether the backend knows that kind of tool; without it they
    /// are left out.
    #[napi]
    pub fn manifest<'env>(
        &self,
        env: &'env Env,
        device_id: Option<String>,
        takes_simulators: Option<bool>,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let signed =
                state.manifest_taken_by(device_id.as_deref(), takes_simulators == Some(true))?;

            serde_json::to_string(&signed).map_err(|error| error.to_string())
        })
    }

    /// Signs one turn post for the backend's ingest route (hex HMAC under the `turn` domain). Refuses a payload
    /// that is not a turn post for this paired computer, so it cannot sign anything else.
    #[napi]
    pub fn sign_turn(&self, payload: String) -> Result<String> {
        self.state.sign_turn(&payload).map_err(Error::from_reason)
    }

    /// Whether this is the backend's signed notice that the device (this computer, or one of its servers) was removed from the account.
    /// False for every doubt: only a notice signed with that device's own secret holds.
    #[napi]
    pub fn removal_notice_holds(
        &self,
        device_id: String,
        payload: String,
        signature: String,
    ) -> bool {
        self.state
            .removal_notice_holds(&device_id, &payload, &signature)
    }

    /// Signs one request to the backend's device upload route (hex HMAC under the `upload` domain). Refuses a
    /// payload that is not an upload request for this paired computer.
    #[napi]
    pub fn sign_upload(&self, payload: String) -> Result<String> {
        self.state.sign_upload(&payload).map_err(Error::from_reason)
    }

    /// The signed load warnings of this computer (`{ payload, signature }`, JSON): three booleans and the heaviest coding
    /// agent beside a raised memory or processor warning, under the `load` domain.
    #[napi]
    pub fn sign_load_report(
        &self,
        low_memory: bool,
        low_disk: bool,
        high_cpu: bool,
        memory_agent: Option<LoadReportAgent>,
        cpu_agent: Option<LoadReportAgent>,
    ) -> Result<String> {
        let signed = self
            .state
            .sign_load_report(
                low_memory,
                low_disk,
                high_cpu,
                memory_agent.map(Into::into),
                cpu_agent.map(Into::into),
            )
            .map_err(Error::from_reason)?;

        serde_json::to_string(&signed).map_err(|error| Error::from_reason(error.to_string()))
    }

    /// Signs one question or report to the backend's worktree route (hex HMAC under the `worktree_state` domain). Refuses a
    /// payload that is not one for this paired computer, or that holds anything but worktree ids and their outcomes.
    #[napi]
    pub fn sign_worktree_state(&self, payload: String) -> Result<String> {
        self.state
            .sign_worktree_state(&payload)
            .map_err(Error::from_reason)
    }

    /// The switch that lets this computer tell the account what coding agents used here, what is ticked under it, and what it owes the
    /// backend: `{ deviceId, since, sources: { <source>: <since> }, owed: [{ deviceId, source }] }`, JSON. A source is `claude_codex`, `pi` or `opencode`; null is all.
    #[napi]
    pub fn agent_usage_status(&self) -> Result<String> {
        to_json(&self.state.agent_usage_status())
    }

    /// Counts what the agents' own logs hold for the days of `request` (JSON: `{ days: [{ from, to, key }], neoreSessions, prices, source }`) and
    /// resolves with the rows as the backend takes them (`{ days, isDatabaseUnread, unreadFiles, unreadLines }`, JSON). Rejects with one fixed word, `off`
    /// while the switch or the source is off. It can take minutes, so it has a thread of its own and no other work waits for it; `agentUsageCancel` ends it.
    #[napi]
    pub fn agent_usage_read<'env>(
        &self,
        env: &'env Env,
        request: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        reading(env, move || state.agent_usage_read(&request))
    }

    /// Counts what each agent used in the five-hour window of its plan that goes on now. `request` (JSON): `{ claude?: { resetsAt? }, codex?:
    /// { resetsAt? }, prices }`, where an agent that is absent is not read. Resolves with `{ claude, codex }` (JSON), each null or `{ from, to,
    /// models: [{ model, tokens, costMicrodollars? }], unreadFiles, unreadLines }`. Rejects as `agentUsageRead`, with `busy` when another
    /// reading does not end within seconds.
    #[napi]
    pub fn agent_usage_windows<'env>(
        &self,
        env: &'env Env,
        request: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        reading(env, move || state.agent_usage_windows(&request))
    }

    /// Ends the reading under way, if any, and the wait for one: its promise rejects with `cancelled`.
    #[napi]
    pub fn agent_usage_cancel(&self) {
        self.state.agent_usage_cancel();
    }

    /// The backend holds nothing of `device_id` any more: it confirmed the deletion of `source` (null: of everything), or (`removed`) the computer was removed
    /// from the account.
    #[napi]
    pub fn agent_usage_settled(
        &self,
        device_id: String,
        source: Option<String>,
        removed: bool,
    ) -> Result<()> {
        self.state
            .agent_usage_settled(&device_id, usage_source(source)?, removed)
            .map_err(Error::from_reason)
    }

    /// The deletion of what `device_id` sent of `source` (null: everything) was asked for and is still owed. `unknown`: whether the backend answered as for a computer it does not
    /// know (a bare 401); absent for no answer. True when the deletion is given up now, and its key with it.
    #[napi]
    pub fn agent_usage_unsettled(
        &self,
        device_id: String,
        source: Option<String>,
        unknown: Option<bool>,
    ) -> Result<bool> {
        self.state
            .agent_usage_unsettled(&device_id, usage_source(source)?, unknown)
            .map_err(Error::from_reason)
    }

    /// Signs one post to the backend's usage route (hex HMAC under the `agent_usage` domain). Refuses everything but rows of numbers of this
    /// computer of what is ticked, and a deletion while that very one is owed.
    #[napi]
    pub fn sign_agent_usage(&self, payload: String) -> Result<String> {
        self.state
            .sign_agent_usage(&payload)
            .map_err(Error::from_reason)
    }

    /// Signs one post about a dev server this computer shares (hex HMAC under the `preview` domain). Refuses a payload that is not one for
    /// this paired computer, or that holds anything but the ids of the session and the share and a port.
    #[napi]
    pub fn sign_preview(&self, payload: String) -> Result<String> {
        self.state
            .sign_preview(&payload)
            .map_err(Error::from_reason)
    }

    /// Reads a file that an agent's reply refers to, if it is inside the folder the agent was approved for and an
    /// allowed type. The pair must be an approved one; the path is checked and opened in Rust, never in the page.
    /// Runs on the blocking pool: the file can be large.
    #[napi]
    pub fn acp_read_media<'env>(
        &self,
        env: &'env Env,
        agent_key: String,
        folder: String,
        reference: String,
    ) -> Result<PromiseRaw<'env, AcpMedia>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            Ok(media_result(
                state.acp_read_media(&agent_key, &folder, &reference),
            ))
        })
    }

    /// Verifies, asks about (through `onEvent`), runs and signs one relayed call.
    /// Resolves the signed result (`{ payload, signature }`, JSON).
    #[napi]
    pub fn execute<'env>(
        &self,
        env: &'env Env,
        envelope: String,
        signature: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let signed = state.execute(&Signed {
                payload: envelope,
                signature,
            })?;

            serde_json::to_string(&signed).map_err(|error| error.to_string())
        })
    }

    /// Connects a server that is not paired yet, asking the person at the local window to trust its key and for a
    /// key passphrase. Resolves what the server reported (`{ platform, sandboxAvailable, … }`, JSON).
    #[napi]
    pub fn host_probe<'env>(
        &self,
        env: &'env Env,
        spec: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let spec: HostSpec = serde_json::from_str(&spec).map_err(|_| "invalid server")?;
            let probe = state.host_probe(&spec)?;

            serde_json::to_string(&probe).map_err(|error| error.to_string())
        })
    }

    /// Stores the probed server as a device of its own, with the secret the backend minted for it, once the user
    /// confirms it in the local window. Resolves `false` when declined.
    #[napi]
    pub fn host_pair<'env>(
        &self,
        env: &'env Env,
        spec: String,
        device_id: String,
        secret: String,
    ) -> Result<PromiseRaw<'env, bool>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let spec: HostSpec = serde_json::from_str(&spec).map_err(|_| "invalid server")?;

            state.host_pair(&spec, &device_id, &secret)
        })
    }

    /// Connects a paired server, or tries again once reconnecting gave up; from then on a lost link is retried in
    /// the background. `retry` is the Retry of the local window and starts the attempts over; a page's connect
    /// counts as one more attempt of the window. Resolves what the server reported (JSON).
    #[napi]
    pub fn host_connect<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        retry: bool,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let probe = state.host_connect(&device_id, retry)?;

            serde_json::to_string(&probe).map_err(|error| error.to_string())
        })
    }

    /// The `ssh` arguments of an interactive shell on a paired server (a JSON array), once it is connected and its
    /// key is trusted. The desktop runs `ssh` with them on a pseudo-terminal.
    #[napi]
    pub fn host_terminal<'env>(
        &self,
        env: &'env Env,
        device_id: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let args = state.host_terminal(&device_id)?;

            serde_json::to_string(&args).map_err(|error| error.to_string())
        })
    }

    /// The same arguments for a new shell on a connection that is still up. Never connects; rejects when it is not.
    #[napi]
    pub fn host_terminal_attach<'env>(
        &self,
        env: &'env Env,
        device_id: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let args = state.host_terminal_attach(&device_id)?;

            serde_json::to_string(&args).map_err(|error| error.to_string())
        })
    }

    /// Makes a port the server serves to itself reachable from this computer alone; resolves the port here.
    #[napi]
    pub fn host_forward<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        port: u32,
    ) -> Result<PromiseRaw<'env, u32>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let port = u16::try_from(port).map_err(|_| "that is not a port".to_owned())?;

            state.host_forward(&device_id, port).map(u32::from)
        })
    }

    /// Ends every forward to a server.
    #[napi]
    pub fn host_forward_close<'env>(
        &self,
        env: &'env Env,
        device_id: String,
    ) -> Result<PromiseRaw<'env, ()>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            state.host_forward_close(&device_id);

            Ok(())
        })
    }

    /// Installs the pinned `neore-host` on a paired server and removes its other versions; refused while a session
    /// is open to it. Resolves `{ alreadyCurrent, version }` (JSON).
    #[napi]
    pub fn host_upgrade<'env>(
        &self,
        env: &'env Env,
        device_id: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let report = state.host_upgrade(&device_id)?;

            serde_json::to_string(&report).map_err(|error| error.to_string())
        })
    }

    /// One page of a folder on a connected server (`{ entries, next, host, … }`, JSON), for the file tree of the
    /// local window. `after` is the `next` of the page before.
    #[napi]
    pub fn host_files_list<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        path: String,
        after: Option<String>,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let page = state.host_files_list(&device_id, &path, after.as_deref())?;

            serde_json::to_string(&page).map_err(|error| error.to_string())
        })
    }

    /// The folders inside an absolute path on a connected server (`{ path, parent, entries, next, host }`, JSON).
    #[napi]
    pub fn host_browse<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        path: String,
        after: Option<String>,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let page = state.host_browse(&device_id, &path, after.as_deref())?;

            serde_json::to_string(&page).map_err(|error| error.to_string())
        })
    }

    /// The files of an approved folder on a connected server that tell coding agents to run something by themselves (a list, JSON).
    #[napi]
    pub fn host_project_settings<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        folder_id: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            serde_json::to_string(&state.host_project_settings(&device_id, &folder_id)?)
                .map_err(|error| error.to_string())
        })
    }

    /// Creates an absolute folder on a connected server (`{ path, created, … }`, JSON).
    #[napi]
    pub fn host_make_dir<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        path: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let made = state.host_make_dir(&device_id, &path)?;

            serde_json::to_string(&made).map_err(|error| error.to_string())
        })
    }

    /// Deletes the saved sessions of Neore's own agent on THIS computer that have these ids. Resolves how many went. Local
    /// window and the unpair only; the mechanism and its limits are those of `agent_sessions::delete`. On the blocking pool: a
    /// file that something holds is retried a moment apart.
    #[napi]
    pub fn agent_sessions_forget<'env>(
        &self,
        env: &'env Env,
        ids: Vec<String>,
    ) -> Result<PromiseRaw<'env, u32>> {
        blocking(env, move || {
            device_core::agent_sessions::delete(device_core::agent_sessions::Which::Ids(&ids))
                .map(|removed| removed as u32)
        })
    }

    /// Deletes every saved session of Neore's own agent on THIS computer, whoever opened it: only the local window's explicit
    /// button asks for this.
    #[napi]
    pub fn agent_sessions_forget_all<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, u32>> {
        blocking(env, move || {
            device_core::agent_sessions::delete(device_core::agent_sessions::Which::All)
                .map(|removed| removed as u32)
        })
    }

    /// The same for the ids named, on a connected server, through its host connection (`forget_sessions`). Nothing is connected
    /// for it: a server that is not connected rejects with `unreachable`, an older host with `outdated` and a host that could not
    /// delete with `failed` (the whole message, no path).
    #[napi]
    pub fn host_forget_sessions<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        ids: Vec<String>,
    ) -> Result<PromiseRaw<'env, u32>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            state
                .host_forget_sessions(&device_id, &ids)
                .map(|removed| removed as u32)
        })
    }

    /// Every saved session on a connected server, whoever opened it (same rejections).
    #[napi]
    pub fn host_forget_all_sessions<'env>(
        &self,
        env: &'env Env,
        device_id: String,
    ) -> Result<PromiseRaw<'env, u32>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            state
                .host_forget_all_sessions(&device_id)
                .map(|removed| removed as u32)
        })
    }

    /// A file of a connected server as text (`{ text, truncated, host, path }`, JSON).
    #[napi]
    pub fn host_file_read<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        path: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let read = state.host_file_read(&device_id, &path)?;

            serde_json::to_string(&read).map_err(|error| error.to_string())
        })
    }

    /// Downloads a folder of a connected server as one tar archive into `destination`, a file path the person chose.
    /// Resolves what the archive holds (`{ files, folders, bytes, skipped, unreadable, host }`, JSON).
    #[napi]
    pub fn host_download<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        path: String,
        destination: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let summary =
                state.host_download(&device_id, &path, std::path::Path::new(&destination))?;

            serde_json::to_string(&summary).map_err(|error| error.to_string())
        })
    }

    #[napi]
    pub fn host_disconnect(&self, device_id: String) {
        self.state.host_disconnect(&device_id);
    }

    /// Forgets a server on this computer: its secret, folders and connection.
    #[napi]
    pub fn host_remove(&self, device_id: String) -> Result<()> {
        self.state
            .host_remove(&device_id)
            .map_err(Error::from_reason)
    }

    /// Drops a server's pinned host key so the next connection asks again.
    #[napi]
    pub fn host_forget_key(&self, device_id: String) -> Result<()> {
        self.state
            .host_forget_key(&device_id)
            .map_err(Error::from_reason)
    }

    /// The prompt the approval window should show (JSON), or `null`.
    #[napi]
    pub fn prompt_current(&self) -> Result<Option<String>> {
        match self.state.prompt_current() {
            Some(prompt) => to_json(&prompt).map(Some),
            None => Ok(None),
        }
    }

    /// A panel's answer to a `browser` or `simulator` event, by its `id`: JSON `{ "ok": … }` or `{ "error": "…" }`. One that comes too late
    /// is dropped.
    #[napi]
    pub fn panel_answer(&self, id: f64, answer: String) -> Result<()> {
        if !(id.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(&id)) {
            return Err(Error::from_reason("invalid panel question id"));
        }

        self.state
            .panel_answer(id as u64, &answer)
            .map_err(Error::from_reason)
    }

    /// Answers one prompt: `deny`, `once` or `always`.
    #[napi]
    pub fn prompt_answer(&self, id: f64, answer: String) -> Result<()> {
        // JS numbers are doubles: accept only exact positive integers.
        if !(id.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(&id)) {
            return Err(Error::from_reason("invalid prompt id"));
        }

        self.state
            .prompt_answer(id as u64, &answer)
            .map_err(Error::from_reason)
    }

    /// Answers a passphrase or `sudo` prompt with what the user typed (`keep`: the chat may use a `sudo` password again;
    /// `save`: it is saved for Touch ID once `sudo` accepted it, where the prompt offered that).
    /// Not a plain answer: the text goes to ssh or sudo and, saved, encrypted into this Mac's keychain. It goes nowhere
    /// else, and is never part of a prompt, an event or a log.
    #[napi]
    pub fn prompt_secret(
        &self,
        id: f64,
        secret: String,
        keep: Option<bool>,
        save: Option<bool>,
    ) -> Result<()> {
        if !(id.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(&id)) {
            return Err(Error::from_reason("invalid prompt id"));
        }

        self.state
            .prompt_secret(
                id as u64,
                secret,
                keep.unwrap_or(false),
                save.unwrap_or(false),
            )
            .map_err(Error::from_reason)
    }

    /// Asks for a finger for the `sudo` prompt on show, and answers it with the password saved for Touch ID. Resolves
    /// `{ again, answered, text }` (JSON), never the password; the prompt waits on when it was not answered.
    #[napi]
    pub fn prompt_touch_id<'env>(
        &self,
        env: &'env Env,
        id: f64,
        keep: Option<bool>,
    ) -> Result<PromiseRaw<'env, String>> {
        if !(id.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(&id)) {
            return Err(Error::from_reason("invalid prompt id"));
        }

        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let answer = state.prompt_touch_id(id as u64, keep.unwrap_or(false))?;

            serde_json::to_string(&answer).map_err(|error| error.to_string())
        })
    }

    /// The agent whose environment named this session (`NEORE_SUDO_SESSION`) is process `pid`: only what it starts may ask
    /// for the `sudo` password.
    #[napi]
    pub fn sudo_session_started(&self, session: String, pid: u32) {
        self.state.sudo_session_started(&session, pid);
    }

    /// The agent process whose environment named this session (`NEORE_SUDO_SESSION`) ended: its `sudo` password is wiped.
    #[napi]
    pub fn sudo_session_ended(&self, session: String) {
        self.state.sudo_session_ended(&session);
    }

    /// Denies every prompt still waiting. Call when the approval window closes.
    #[napi]
    pub fn deny_prompts(&self) {
        self.state.deny_prompts();
    }

    /// The shared folders, rules, servers and sandbox setting (JSON).
    #[napi]
    pub fn settings_get(&self) -> Result<String> {
        to_json(&self.state.settings_view())
    }

    /// Whether account guidance is switched on for this computer (no id) or the named server, from the saved settings.
    /// No folder is touched, so it is cheap enough to ask right before a message is handed to an agent.
    #[napi]
    pub fn acp_context_allowed(&self, device_id: Option<String>) -> bool {
        self.state.acp_context_allowed(device_id.as_deref())
    }

    /// Why a call that nobody typed may not run now (`key_starts_off`), or nothing when it may. `origin` is what the call `callId` was prepared with (JSON), `agentKey` and
    /// `folder` where it runs. Asked right before the agent gets the prompt.
    #[napi]
    pub fn origin_refusal(
        &self,
        origin: String,
        call_id: String,
        agent_key: String,
        folder: String,
    ) -> Result<Option<String>> {
        let origin = call_origin(&origin)?;
        let at = OriginPlace::of_session(&origin, &agent_key, &folder);

        Ok(self
            .state
            .origin_refusal(&call_id, &origin, &at)
            .map(str::to_owned))
    }

    /// The last step before the agent gets a prompt nobody typed: notes it on disk by the agent's own id of the session (`nativeSessionId`) and marks the
    /// running session. Answers why the prompt must stay, or nothing when it may leave.
    #[napi]
    pub fn origin_prompt_leaves(
        &self,
        origin: String,
        session: OriginSessionJs,
    ) -> Result<Option<String>> {
        Ok(self
            .state
            .origin_prompt_leaves(
                &OriginSession {
                    agent_key: &session.agent_key,
                    agent_name: &session.agent_name,
                    is_first: session.is_first,
                    call_id: &session.call_id,
                    folder: &session.folder,
                    native_session_id: &session.native_session_id,
                    session_id: &session.session_id,
                },
                &call_origin(&origin)?,
            )
            .map(str::to_owned))
    }

    /// A session of an agent on this computer opened, by the agent's own id of it. `byOrigin`: a prompt nobody typed made its chat, with no saved session to go on from; `from`: the
    /// saved session its start asked for, to be forked when `isFork`. Answers whether such a prompt began the chat, as this computer noted it.
    #[napi]
    pub fn origin_session_opened(
        &self,
        id: String,
        by_origin: bool,
        from: Option<String>,
        is_fork: bool,
    ) -> bool {
        self.state
            .origin_session_opened(&id, by_origin, from.as_deref(), is_fork)
    }

    /// Whether a prompt nobody typed began the chat of an agent's saved session, by the agent's own id of it, as this computer noted it.
    #[napi]
    pub fn origin_session_started(&self, id: String) -> bool {
        self.state.origin_session_started(&id)
    }

    /// The epoch of the guidance consent for this computer (no id) or the named server, as saved now: it moves with every pairing
    /// and unpair and with a change of that target's own switch, not another's. A prepared call carries the one it was judged
    /// under (`acpPrepare`), and is dropped at dispatch if this is another.
    #[napi]
    pub fn guidance_epoch(&self, device_id: Option<String>) -> f64 {
        self.state.guidance_epoch(device_id.as_deref()) as f64
    }

    /// Applies a `SettingsUpdate` (JSON). Validation is in Rust.
    #[napi]
    pub fn settings_update(&self, update: String) -> Result<String> {
        let update: SettingsUpdate = serde_json::from_str(&update)
            .map_err(|_| Error::from_reason("invalid settings update"))?;
        let view = self
            .state
            .settings_update(update)
            .map_err(Error::from_reason)?;

        to_json(&view)
    }

    /// The pairing epoch: it moves with every pairing and unpair. A confirmation is good only under the epoch it was given under.
    #[napi]
    pub fn pairing_epoch(&self) -> f64 {
        self.state.pairing_epoch() as f64
    }

    /// Whether the person has switched on the review of other tools' MCP config files, from the saved settings.
    #[napi]
    pub fn mcp_import_allowed(&self) -> bool {
        self.state.mcp_import_allowed()
    }

    /// Plans a read of the named tools' MCP config files (tool ids and `user` or `project`, never a path) and keeps the plan
    /// (JSON back: `{ id, detail }`, `detail` naming every file and where a link really leads, for the confirmation).
    /// Refused while the switch is off. Resolves paths on a worker thread: a hung mount must not stall the app.
    #[napi]
    pub fn mcp_import_plan<'env>(
        &self,
        env: &'env Env,
        tools: Vec<String>,
        scope: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);
        let scope = match scope.as_str() {
            "user" => device_core::mcp_import::Scope::User,
            "project" => device_core::mcp_import::Scope::Project,
            _ => return Err(Error::from_reason("the scope is user or project")),
        };

        blocking(env, move || {
            let tools: Vec<&str> = tools.iter().map(String::as_str).collect();
            let (id, detail) = state.mcp_import_plan(&tools, scope)?;

            serde_json::to_string(&serde_json::json!({ "detail": detail, "id": id }))
                .map_err(|error| error.to_string())
        })
    }

    /// Reads the files of a confirmed plan, once (JSON back: one listing per file, with names and addresses and no value).
    /// Refused when the switch was turned off or any setting changed since the plan.
    #[napi]
    pub fn mcp_import_run<'env>(
        &self,
        env: &'env Env,
        id: f64,
    ) -> Result<PromiseRaw<'env, String>> {
        let id = request_id(id)?;
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let listings = state.mcp_import_run(id)?;

            serde_json::to_string(&listings).map_err(|error| error.to_string())
        })
    }

    /// Drops a plan that was not confirmed.
    #[napi]
    pub fn mcp_import_discard(&self, id: f64) -> Result<()> {
        self.state.mcp_import_discard(request_id(id)?);

        Ok(())
    }

    /// Plans a read of the USER-level config files of the named tools for command servers, for the `device` window's own review
    /// (JSON back: `{ id, detail }`, as `mcp_import_plan`). There is no scope: a project file is never read for a command, and the
    /// page's switch does not gate it because no page asks. Only the local window's channels call this.
    #[napi]
    pub fn mcp_commands_plan<'env>(
        &self,
        env: &'env Env,
        tools: Vec<String>,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let tools: Vec<&str> = tools.iter().map(String::as_str).collect();
            let (id, detail) = state.mcp_commands_plan(&tools)?;

            serde_json::to_string(&serde_json::json!({ "detail": detail, "id": id }))
                .map_err(|error| error.to_string())
        })
    }

    /// Reads the files of a confirmed commands plan (JSON back: one listing per file with the command line of each server that may
    /// be ticked and variable NAMES; a variable value never leaves the core).
    #[napi]
    pub fn mcp_commands_run<'env>(
        &self,
        env: &'env Env,
        id: f64,
    ) -> Result<PromiseRaw<'env, String>> {
        let id = request_id(id)?;
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let files = state.mcp_commands_run(id)?;

            serde_json::to_string(&files).map_err(|error| error.to_string())
        })
    }

    /// Adds the ticked servers (`<file>:<entry>` ids of the last read) to this computer's local server settings after the files
    /// hash as they did when the person looked (JSON back: `{ added, skipped }`, names only).
    #[napi]
    pub fn mcp_commands_add<'env>(
        &self,
        env: &'env Env,
        id: f64,
        ids: Vec<String>,
    ) -> Result<PromiseRaw<'env, String>> {
        let id = request_id(id)?;
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let added = state.mcp_commands_add(id, &ids)?;

            serde_json::to_string(&added).map_err(|error| error.to_string())
        })
    }

    /// Drops a commands review without reading or writing anything.
    #[napi]
    pub fn mcp_commands_discard(&self, id: f64) -> Result<()> {
        self.state.mcp_commands_discard(request_id(id)?);

        Ok(())
    }

    /// The registered coding agents and the names of their environment variables, never the values (JSON).
    #[napi]
    pub fn acp_view(&self) -> Result<String> {
        to_json(&self.state.acp_view())
    }

    /// Applies an `AcpUpdate` (JSON): save or remove an agent, set or remove a variable. Validation is in Rust.
    #[napi]
    pub fn acp_update(&self, update: String) -> Result<String> {
        // The update can carry a variable's value; a parse error must not quote it.
        let update: AcpUpdate = serde_json::from_str(&update)
            .map_err(|_| Error::from_reason("invalid agent update"))?;
        let view = self.state.acp_update(update).map_err(Error::from_reason)?;

        to_json(&view)
    }

    /// The keyed hash of each approved folder's repository by folder id (a JSON object), for the offers of the next manifest. Replaces what was set
    /// before, and says whether that was something else; refuses all of it when a value is not 32 hex digits, so an address can never be sent in its place.
    #[napi]
    pub fn acp_set_repo_keys(&self, keys: String) -> Result<bool> {
        let keys = serde_json::from_str(&keys)
            .map_err(|_| Error::from_reason("a repository key is not of the right shape"))?;

        self.state
            .acp_set_repo_keys(keys)
            .map_err(Error::from_reason)
    }

    /// Records a git worktree the main process just made (`WorktreeRegistration`, JSON; the entry back as JSON). The core
    /// makes the path itself and checks the disk. Not reachable through `settings_update` or `acp_update`.
    #[napi]
    pub fn acp_worktree_register(&self, request: String) -> Result<String> {
        let entry = self
            .state
            .acp_worktree_register(&request)
            .map_err(Error::from_reason)?;

        to_json(&entry)
    }

    /// What `rel` is in a session root's folder (a JSON stamp, or `null` when nothing is there), through the confined
    /// writer. The folder comes from the approval and only while its checkpoints switch is on; a link anywhere on the way
    /// refuses. Throws a fixed phrase (`not_enabled`, `outside_folder`, `path`, `secret`, `io`, `unsupported_platform`).
    #[napi]
    pub fn checkpoint_stat(
        &self,
        folder_id: String,
        worktree_id: Option<String>,
        rel: String,
    ) -> Result<Option<String>> {
        self.state
            .checkpoint_stat(&folder_id, worktree_id.as_deref(), &rel)
            .map_err(Error::from_reason)
    }

    /// Writes one file of a restore: made beside the name and renamed over it, never through a link. `expect` is `any`,
    /// `absent` or the JSON stamp the capture read; a file that is not that is left alone and the call throws `changed`.
    #[napi]
    pub fn checkpoint_write_file(
        &self,
        folder_id: String,
        worktree_id: Option<String>,
        rel: String,
        bytes: Buffer,
        executable: bool,
        expect: String,
    ) -> Result<()> {
        self.state
            .checkpoint_write_file(
                &folder_id,
                worktree_id.as_deref(),
                &rel,
                &bytes,
                executable,
                &expect,
            )
            .map_err(Error::from_reason)
    }

    /// Makes `rel` a link to `target` (kept as text, never followed) under the same rules as `checkpointWriteFile`.
    #[napi]
    pub fn checkpoint_write_link(
        &self,
        folder_id: String,
        worktree_id: Option<String>,
        rel: String,
        target: String,
        expect: String,
    ) -> Result<()> {
        self.state
            .checkpoint_write_link(&folder_id, worktree_id.as_deref(), &rel, &target, &expect)
            .map_err(Error::from_reason)
    }

    /// Removes a file or a link (never a folder, never what a link points to) under the same rules.
    #[napi]
    pub fn checkpoint_remove(
        &self,
        folder_id: String,
        worktree_id: Option<String>,
        rel: String,
        expect: String,
    ) -> Result<()> {
        self.state
            .checkpoint_remove(&folder_id, worktree_id.as_deref(), &rel, &expect)
            .map_err(Error::from_reason)
    }

    /// Puts back the file that a write (`isReplaced`) or a removal the app stopped in had moved aside, and says whether it did. Nothing is
    /// touched when the name is taken or no leftover beside it is the file of the stamp `expect`. Throws `changed` when that file is there
    /// and is not to go back: written to since, or the new file had been put in place and is gone; `aside_denied` when it is there and may
    /// not be put back now.
    #[napi]
    pub fn checkpoint_put_back(
        &self,
        folder_id: String,
        worktree_id: Option<String>,
        rel: String,
        expect: String,
        is_replaced: bool,
    ) -> Result<bool> {
        self.state
            .checkpoint_put_back(
                &folder_id,
                worktree_id.as_deref(),
                &rel,
                &expect,
                is_replaced,
            )
            .map_err(Error::from_reason)
    }

    /// Removes a folder a restore emptied; one that holds anything stays.
    #[napi]
    pub fn checkpoint_remove_empty_dir(
        &self,
        folder_id: String,
        worktree_id: Option<String>,
        rel: String,
    ) -> Result<()> {
        self.state
            .checkpoint_remove_empty_dir(&folder_id, worktree_id.as_deref(), &rel)
            .map_err(Error::from_reason)
    }

    /// What `rel` is in the approved folder (no `worktree_id`) or in one of its registered worktrees, as JSON (`kind`, `mode`, `size`,
    /// `sha256`, `hardLinked`), or the text `null` when nothing is there. Never follows a link; on a worker thread (it reads the file to hash
    /// it). Only while the folder's worktrees switch is on. Throws a fixed phrase.
    #[napi]
    pub fn acp_move_observe_async<'env>(
        &self,
        env: &'env Env,
        folder_id: String,
        worktree_id: Option<String>,
        rel: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            Ok(state
                .acp_move_observe(&folder_id, worktree_id.as_deref(), &rel)?
                .unwrap_or_else(|| "null".to_owned()))
        })
    }

    /// Copies one file or link from the approved folder into its registered worktree, byte for byte and mode for mode, with no link followed
    /// at any component of either, and only while the source looks as `expect` (the JSON of the plan's look of it: `size`, `mtimeNs`, `ino`, `mode`) says;
    /// the JSON of what was read from the source comes back. On a worker thread. Throws a fixed phrase.
    #[napi]
    pub fn acp_move_copy_async<'env>(
        &self,
        env: &'env Env,
        folder_id: String,
        worktree_id: String,
        rel: String,
        expect: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let look = serde_json::from_str::<device_core::fs::writer::SourceLook>(&expect)
                .map_err(|_| "io".to_owned())?;

            state.acp_move_copy(&folder_id, &worktree_id, &rel, Some(&look))
        })
    }

    /// Removes a file or link from a registered worktree, never from the approved folder.
    #[napi]
    pub fn acp_move_remove(
        &self,
        folder_id: String,
        worktree_id: String,
        rel: String,
    ) -> Result<()> {
        self.state
            .acp_move_remove(&folder_id, &worktree_id, &rel)
            .map_err(Error::from_reason)
    }

    /// Removes a folder of a registered worktree when it is empty.
    #[napi]
    pub fn acp_move_remove_empty_dir(
        &self,
        folder_id: String,
        worktree_id: String,
        rel: String,
    ) -> Result<()> {
        self.state
            .acp_move_remove_empty_dir(&folder_id, &worktree_id, &rel)
            .map_err(Error::from_reason)
    }

    /// Where a session of this agent works, by the ids the offers name: the approved folder, or its registered worktree when
    /// `worktree_id` is given and the folder's switch is on. The core alone makes this step; it refuses what it does not cover.
    #[napi]
    pub fn acp_session_root(
        &self,
        agent_key: String,
        folder_id: String,
        worktree_id: Option<String>,
    ) -> Result<String> {
        self.state
            .acp_session_root(&agent_key, &folder_id, worktree_id.as_deref())
            .map_err(Error::from_reason)
    }

    /// Why the worktree may not be retired now, as one fixed word, or `null` when it may (`acp_retire.rs`): judged against the registry, the approvals and
    /// the folder's switch as they are at this call. Asked inside the worktree's lock before each step of a retire.
    #[napi]
    pub fn acp_retire_refusal(
        &self,
        folder_id: String,
        worktree_id: String,
        thread_id: String,
        run_id: String,
        kept_thread_id: String,
    ) -> Option<String> {
        self.state
            .acp_retire_refusal(&device_core::acp_retire::Retire {
                folder_id: &folder_id,
                kept_thread_id: &kept_thread_id,
                run_id: &run_id,
                thread_id: &thread_id,
                worktree_id: &worktree_id,
            })
            .map(str::to_owned)
    }

    /// Marks a worktree whose folder git is about to delete, or takes the mark back (`false` when none was registered under
    /// that folder and id). A marked one runs no session and takes none of the folder's places. `branch` and `commit`, both or neither: where its work is.
    #[napi]
    pub fn acp_worktree_removing(
        &self,
        folder_id: String,
        id: String,
        is_removing: bool,
        branch: Option<String>,
        commit: Option<String>,
    ) -> Result<bool> {
        let work = branch
            .zip(commit)
            .map(|(branch, commit)| device_core::acp_worktree::WorktreeWork { branch, commit });

        self.state
            .acp_worktree_removing(&folder_id, &id, is_removing, work)
            .map_err(Error::from_reason)
    }

    /// Forgets a worktree once its folder is gone (`false` when none was registered under that folder and id).
    #[napi]
    pub fn acp_worktree_unregister(&self, folder_id: String, id: String) -> Result<bool> {
        self.state
            .acp_worktree_unregister(&folder_id, &id)
            .map_err(Error::from_reason)
    }

    /// A fresh folder for one registry download (its path). Only a file inside it can be installed.
    #[napi]
    pub fn acp_install_stage(&self) -> Result<String> {
        self.state.acp_install_stage().map_err(Error::from_reason)
    }

    /// Verifies a downloaded registry archive against its published SHA-256, unpacks it, and registers the agent
    /// with its pinned version (`InstallRequest`, JSON). Not reachable through `acp_update`. Validation is in Rust.
    #[napi]
    pub fn acp_install(&self, request: String) -> Result<String> {
        // The request can carry variable values; a parse error must not quote them.
        let request: InstallRequest = serde_json::from_str(&request)
            .map_err(|_| Error::from_reason("invalid install request"))?;
        let view = self
            .state
            .acp_install(request)
            .map_err(Error::from_reason)?;

        to_json(&view)
    }

    /// Verifies a downloaded npm tarball against the package index's integrity, installs it with npm without
    /// running any lifecycle script, and registers the agent pinned, with the hash of the installed files
    /// (`NpmInstallRequest`, JSON). Not reachable through `acp_update`. Validation is in Rust.
    ///
    /// Asynchronous: npm can run for minutes, and the thread that calls this is the app's main thread.
    #[napi]
    pub fn acp_install_npm<'env>(
        &self,
        env: &'env Env,
        request: String,
    ) -> Result<PromiseRaw<'env, String>> {
        // The request can carry variable values; a parse error must not quote them.
        let request: NpmInstallRequest = serde_json::from_str(&request)
            .map_err(|_| Error::from_reason("invalid install request"))?;
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let view = state.acp_install_npm(request)?;

            serde_json::to_string(&view).map_err(|error| error.to_string())
        })
    }

    /// Verifies a downloaded Python wheel against the package index's SHA-256, installs it and its dependencies with uv from
    /// wheels alone, and registers the agent pinned, with the hash of the installed files (`UvInstallRequest`, JSON). Not
    /// reachable through `acp_update`. Validation is in Rust. Asynchronous, as `acpInstallNpm` is.
    #[napi]
    pub fn acp_install_uv<'env>(
        &self,
        env: &'env Env,
        request: String,
    ) -> Result<PromiseRaw<'env, String>> {
        // The request can carry variable values; a parse error must not quote them.
        let request: UvInstallRequest = serde_json::from_str(&request)
            .map_err(|_| Error::from_reason("invalid install request"))?;
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let view = state.acp_install_uv(request)?;

            serde_json::to_string(&view).map_err(|error| error.to_string())
        })
    }

    /// Deletes the installed versions of an agent other than the pinned one. Run it after closing the sessions
    /// the install took the approval from.
    #[napi]
    pub fn acp_install_prune(&self, agent_key: String) {
        self.state.acp_install_prune(&agent_key);
    }

    /// What to spawn for an agent (JSON): command, arguments, folder and environment. `folder` absent is a
    /// version probe. The environment holds secrets: it goes to the main process and nowhere else. An installed npm
    /// agent's files are hashed on the calling thread here; use `acpSpawnPlanAsync` where that thread is the app's.
    #[napi]
    pub fn acp_spawn_plan(&self, agent_key: String, folder: Option<String>) -> Result<String> {
        let plan = self
            .state
            .acp_spawn_plan(&agent_key, folder.as_deref())
            .map_err(Error::from_reason)?;

        to_json(&plan)
    }

    /// `acpSpawnPlan` on a worker thread: an installed npm agent's files are hashed first, which can take long
    /// on a big dependency tree, so the app's main thread must not do it.
    ///
    /// `gatewayToken` and `gatewayUrl` are the token a mint gave this session and the gateway's address (the desktop's
    /// build-time constant), both or neither, for Neore's own agent in a folder on the gateway route: the core refuses
    /// them anywhere else. The token comes back only in the plan's `secrets` and `secretsLine`.
    #[napi]
    pub fn acp_spawn_plan_async<'env>(
        &self,
        env: &'env Env,
        agent_key: String,
        folder: Option<String>,
        gateway_token: Option<String>,
        gateway_url: Option<String>,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);
        let gateway = device_core::agent_policy::GatewayStart::from_parts(
            gateway_token.as_deref(),
            gateway_url.as_deref(),
        )
        .map_err(Error::from_reason)?;

        blocking(env, move || {
            let plan =
                state.acp_spawn_plan_with(&agent_key, folder.as_deref(), gateway.as_ref())?;

            serde_json::to_string(&plan).map_err(|error| error.to_string())
        })
    }

    /// The environment the repository's setup script runs with in the new worktree `folder` (`acp_setup_env`), JSON. Off the calling
    /// thread: the first answer of a run asks the login shell for its `PATH`.
    #[napi]
    pub fn acp_setup_env_async<'env>(
        &self,
        env: &'env Env,
        folder: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            serde_json::to_string(&state.acp_setup_env(&folder)?).map_err(|error| error.to_string())
        })
    }

    /// The files of an approved folder that tell coding agents to run something by themselves, by their place in the project, as the refusal of a start names them.
    /// Off the calling thread: it reads files.
    #[napi]
    pub fn acp_project_settings_async<'env>(
        &self,
        env: &'env Env,
        folder_id: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            serde_json::to_string(&state.acp_project_settings(&folder_id)?)
                .map_err(|error| error.to_string())
        })
    }

    /// What an agent needs to work at `folder` without the project's own settings (`Alone`, JSON; `null` where that cannot be said). Off the calling thread: it
    /// reads files.
    #[napi]
    pub fn acp_project_alone_async<'env>(
        &self,
        env: &'env Env,
        agent_key: String,
        folder: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            serde_json::to_string(&state.acp_project_alone(&agent_key, &folder)?)
                .map_err(|error| error.to_string())
        })
    }

    /// The `PATH` with the person's own git, where what it says of this session's worktree is needed for a rule of theirs; nothing where it is not, or cannot be told. Off the
    /// calling thread: it may ask the login shell.
    #[napi]
    pub fn unattended_git_path_async<'env>(
        &self,
        env: &'env Env,
        session_id: String,
    ) -> Result<PromiseRaw<'env, Option<String>>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || Ok(state.unattended_git_path(&session_id)))
    }

    /// Whether the grant of this call still stands: asked right before a rule's yes goes to the agent.
    #[napi]
    pub fn unattended_grant_stands(&self, session_id: String, call_id: String) -> bool {
        self.state.unattended_grant_stands(&session_id, &call_id)
    }

    /// Takes what git printed in a session's worktree: before its agent starts (no `callId`), and again before the prompt of a run leaves. Off the calling thread: it
    /// walks the worktree.
    #[napi]
    pub fn unattended_git_async<'env>(
        &self,
        env: &'env Env,
        session_id: String,
        call_id: Option<String>,
        git: WorktreeGit,
    ) -> Result<PromiseRaw<'env, ()>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            state.unattended_git(
                &session_id,
                call_id.as_deref(),
                &GitOutput {
                    config: &git.config,
                    folders: &git.folders,
                    index: &git.index,
                },
            );

            Ok(())
        })
    }

    /// Whether a rule of the person's answers a request (its parameters as the agent sent them, JSON) of the turn that came with this call: `{ change, optionId }`
    /// (JSON), or nothing when it waits. Off the calling thread: it reads the disk, and writes the change down first.
    #[napi]
    pub fn unattended_allows_async<'env>(
        &self,
        env: &'env Env,
        session_id: String,
        call_id: String,
        params: String,
    ) -> Result<PromiseRaw<'env, Option<String>>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let params = serde_json::from_str(&params).map_err(|error| error.to_string())?;

            state
                .unattended_allows(&session_id, &call_id, &params)
                .map(|allowed| serde_json::to_string(&allowed).map_err(|error| error.to_string()))
                .transpose()
        })
    }

    /// Notes what the run of this chat did on the worktree made for it: `begins`, `rests`, or `taken` by somebody who wrote in the chat.
    #[napi(ts_args_type = "threadId: string, event: 'begins' | 'rests' | 'taken'")]
    pub fn acp_worktree_run(&self, thread_id: String, event: String) -> Result<bool> {
        let event = match event.as_str() {
            "begins" => RunEvent::Begins,
            "rests" => RunEvent::Rests,
            "taken" => RunEvent::Taken,
            _ => return Err(Error::from_reason("unknown event of a run")),
        };

        self.state
            .acp_worktree_run(&thread_id, event)
            .map_err(Error::from_reason)
    }

    /// What the run of this call left, in numbers (JSON `{ changed, placesLeft, placesTaken, runLater }`), or nothing when its prompt never left.
    #[napi]
    pub fn unattended_counts(&self, call_id: String) -> Result<Option<String>> {
        self.state
            .unattended_counts(&call_id)
            .map(|counts| to_json(&counts))
            .transpose()
    }

    /// No rule answers for the turn of this session any more.
    #[napi]
    pub fn unattended_rules_end(&self, session_id: String) {
        self.state.unattended_rules_end(&session_id);
    }

    /// Why each rule would answer nothing for this agent, in words for the person (JSON). `agentName` is what it called itself, if it has started.
    #[napi]
    pub fn unattended_rules_of(
        &self,
        agent_key: String,
        agent_name: Option<String>,
    ) -> Result<String> {
        to_json(
            &self
                .state
                .unattended_rules_of(&agent_key, agent_name.as_deref()),
        )
    }

    /// Whether the project an agent works in, at `folder`, is what the person accepted of it: a word of `Standing` (`project_settings/files.rs`). Rejects for a folder the agent is not approved for. Off the calling thread: it reads files.
    #[napi]
    pub fn acp_project_standing_async<'env>(
        &self,
        env: &'env Env,
        agent_key: String,
        folder: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            let standing = state.acp_project_standing(&agent_key, &folder)?;

            Ok(standing.word().to_owned())
        })
    }

    /// What the question whether to trust the project of an approved folder names, and what a yes to it trusts (`ProjectLook`, JSON). Off the calling
    /// thread: it reads files.
    #[napi]
    pub fn acp_project_look_async<'env>(
        &self,
        env: &'env Env,
        folder_id: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            serde_json::to_string(&state.acp_project_look(&folder_id)?)
                .map_err(|error| error.to_string())
        })
    }

    /// Registers, changes or removes a coding agent of a server, or approves it for a folder shared with the server
    /// (an `acpUpdate` operation, JSON; JSON back: `{ agents, consents }` of that server). Local window only.
    #[napi]
    pub fn host_acp_update(&self, device_id: String, update: String) -> Result<String> {
        let update: AcpUpdate = serde_json::from_str(&update)
            .map_err(|_| Error::from_reason("invalid coding-agent update"))?;
        let result = self
            .state
            .host_acp_update(&device_id, update)
            .map_err(Error::from_reason)?;

        to_json(&result)
    }

    /// What to start for an approved agent on a server (JSON, like `acpSpawnPlan`): the person's variables only, since
    /// the server builds the rest of the environment from its own. Refuses a pair the person did not approve for it.
    #[napi]
    pub fn acp_host_spawn_plan(
        &self,
        device_id: String,
        agent_key: String,
        folder: String,
    ) -> Result<String> {
        let (plan, _) = self
            .state
            .acp_host_spawn_plan(&device_id, &agent_key, &folder)
            .map_err(Error::from_reason)?;

        to_json(&plan)
    }

    /// Checks, off the calling thread, that the host binary on a server is the one this build ships, when the agent there
    /// is Neore's own (for any other agent it answers at once). It runs ssh and never asks the person anything. A pass
    /// lets the one `hostAgentStart` for that agent through that follows; `hostAgentStart` itself runs no ssh.
    #[napi]
    pub fn host_agent_check_async<'env>(
        &self,
        env: &'env Env,
        device_id: String,
        agent_key: String,
        folder: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            state.host_agent_check(&device_id, &agent_key, &folder)?;

            Ok(String::new())
        })
    }

    /// Starts an approved agent on a connected server under `handle`, a number the caller chose and has not used. Its
    /// output and end arrive as `hostAgent` and `hostAgentEnded` events. Returns the plan (JSON).
    ///
    /// `gatewayToken` and `gatewayUrl`: as for `acpSpawnPlanAsync`; they go to the server in fields of the start request of
    /// their own and are refused for any agent but Neore's own on the gateway route.
    #[napi]
    pub fn host_agent_start(
        &self,
        device_id: String,
        handle: f64,
        agent_key: String,
        folder: String,
        gateway_token: Option<String>,
        gateway_url: Option<String>,
    ) -> Result<String> {
        let gateway = device_core::agent_policy::GatewayStart::from_parts(
            gateway_token.as_deref(),
            gateway_url.as_deref(),
        )
        .map_err(Error::from_reason)?;
        let plan = self
            .state
            .host_agent_start_with(
                &device_id,
                request_id(handle)?,
                &agent_key,
                &folder,
                gateway.as_ref(),
            )
            .map_err(Error::from_reason)?;

        to_json(&plan)
    }

    /// Bytes for the agent's stdin; an empty buffer closes it.
    #[napi]
    pub fn host_agent_write(&self, handle: f64, bytes: Buffer) -> Result<()> {
        self.state
            .host_agent_write(request_id(handle)?, &bytes)
            .map_err(Error::from_reason)
    }

    /// Stops the agent's whole process group on its server. Its end arrives as an event.
    #[napi]
    pub fn host_agent_stop(&self, handle: f64) -> Result<()> {
        self.state.host_agent_stop(request_id(handle)?);

        Ok(())
    }

    /// Registers a permission request from a coding agent and resolves with the outcome the agent receives
    /// (JSON `{"outcome":"selected","optionId":…}` or `{"outcome":"cancelled"}`) once the user has answered it
    /// in the device window, the session was cancelled, or the request timed out.
    #[napi]
    pub fn acp_permission_ask<'env>(
        &self,
        env: &'env Env,
        request: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let request: PermissionRequest = serde_json::from_str(&request)
            .map_err(|_| Error::from_reason("invalid permission request"))?;
        let state = Arc::clone(&self.state);
        // Queued here, on the calling thread: when the promise exists the request is in the queue, so a stop that
        // follows cannot cancel an empty one. Only the wait runs on the blocking pool.
        let started = state.acp_permission_start(request);

        blocking(env, move || {
            let outcome = match started {
                Ok(waiting) => state.acp_permission_wait(waiting),
                Err(outcome) => outcome,
            };

            serde_json::to_string(&outcome).map_err(|error| error.to_string())
        })
    }

    /// The coding-agent requests waiting for the device window (JSON). No "always" option is listed.
    #[napi]
    pub fn acp_permissions(&self) -> Result<String> {
        to_json(&self.state.acp_permissions())
    }

    /// Answers one request with the agent's own option id. Only "allow once" and "reject once" are accepted.
    #[napi]
    pub fn acp_permission_answer(&self, id: f64, option_id: String) -> Result<()> {
        self.state
            .acp_permission_answer(request_id(id)?, &option_id)
            .map_err(Error::from_reason)
    }

    /// Says no to one request.
    #[napi]
    pub fn acp_permission_decline(&self, id: f64) -> Result<()> {
        self.state
            .acp_permission_decline(request_id(id)?)
            .map_err(Error::from_reason)
    }

    /// Allows exactly the named requests, each once. Resolves how many it answered.
    #[napi]
    pub fn acp_permission_answer_batch(&self, ids: Vec<f64>) -> Result<u32> {
        let ids = ids
            .into_iter()
            .map(request_id)
            .collect::<Result<Vec<u64>>>()?;

        self.state
            .acp_permission_answer_batch(&ids)
            .map(|answered| answered as u32)
            .map_err(Error::from_reason)
    }

    /// Answers every waiting request of one session cancelled. Call when the session is cancelled or ends.
    #[napi]
    pub fn acp_permission_cancel_session(&self, session_id: String) {
        self.state.acp_permission_cancel_session(&session_id);
    }

    /// The agent withdrew one request of a session: it is answered cancelled. `false` when it is already gone.
    #[napi]
    pub fn acp_permission_cancel(&self, session_id: String, request_id: String) -> bool {
        self.state.acp_permission_cancel(&session_id, &request_id)
    }

    /// Registers a form question from a coding agent (a `QuestionRequest`, JSON) and resolves with the outcome (JSON
    /// `{"outcome":"answered","answers":[…]}`, `declined`, `cancelled` or `expired`) once it is answered in the device
    /// window or by the backend, the session was cancelled, the window closed, or the wait ran out.
    #[napi]
    pub fn acp_question_ask<'env>(
        &self,
        env: &'env Env,
        request: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let request: QuestionRequest = serde_json::from_str(&request)
            .map_err(|_| Error::from_reason("invalid question request"))?;
        let state = Arc::clone(&self.state);
        // Queued here, on the calling thread (see `acp_permission_ask`): once the promise exists the question is in
        // the queue, and only the wait runs on the blocking pool.
        let started = state.acp_question_start(request);

        blocking(env, move || {
            serde_json::to_string(&state.acp_question_wait(started))
                .map_err(|error| error.to_string())
        })
    }

    /// The form questions waiting for the device window (JSON).
    #[napi]
    pub fn acp_questions(&self) -> Result<String> {
        to_json(&self.state.acp_questions())
    }

    /// The window's answer to one question (`answers` is JSON `[{ id, value }]`), checked against the question's own
    /// fields. Throws `already_answered` when it is gone and a short reason when an answer does not fit, which leaves
    /// the question waiting.
    #[napi]
    pub fn acp_question_answer(&self, id: f64, answers: String) -> Result<()> {
        let answers: Vec<QuestionAnswer> = serde_json::from_str(&answers)
            .map_err(|_| Error::from_reason("the answers are not a list of id and value"))?;

        self.state
            .acp_question_answer(request_id(id)?, answers)
            .map_err(Error::from_reason)
    }

    /// The window's "Decline" for one question.
    #[napi]
    pub fn acp_question_decline(&self, id: f64) -> Result<()> {
        self.state
            .acp_question_decline(request_id(id)?)
            .map_err(Error::from_reason)
    }

    /// Answers every waiting question of one session cancelled. Call when the session is cancelled or ends.
    #[napi]
    pub fn acp_question_cancel_session(&self, session_id: String) {
        self.state.acp_question_cancel_session(&session_id);
    }

    /// The agent withdrew one question of a session: it is answered cancelled. `false` when it is already gone.
    #[napi]
    pub fn acp_question_cancel(&self, session_id: String, request_id: String) -> bool {
        self.state.acp_question_cancel(&session_id, &request_id)
    }

    /// Answers the question the backend named (`answers` is JSON `[{ id, value }]`). Throws `already_answered` when it
    /// is no longer waiting, and a short reason naming a field when an answer does not fit.
    #[napi]
    pub fn acp_question_answer_remote(
        &self,
        session_id: String,
        request_id: String,
        answers: String,
    ) -> Result<()> {
        let answers: Vec<QuestionAnswer> = serde_json::from_str(&answers)
            .map_err(|_| Error::from_reason("the answers are not a list of id and value"))?;

        self.state
            .acp_question_answer_remote(&session_id, &request_id, answers)
            .map_err(Error::from_reason)
    }

    /// Declines the question the backend named. Throws `already_answered` when it is no longer waiting.
    #[napi]
    pub fn acp_question_decline_remote(
        &self,
        session_id: String,
        request_id: String,
    ) -> Result<()> {
        self.state
            .acp_question_decline_remote(&session_id, &request_id)
            .map_err(Error::from_reason)
    }

    /// Judges a files ticket (`{ payload, signature }`) as a read would and reads nothing: JSON `{ folderId, folderLabel }` of the
    /// folder it is for, or an error. The window asks the person about that folder before the first read.
    #[napi]
    pub fn folder_files_check(&self, payload: String, signature: String) -> Result<String> {
        let check = self
            .state
            .folder_files_check(&Signed { payload, signature })
            .map_err(Error::from_reason)?;

        to_json(&check)
    }

    /// One list, read, save or search of the open session's folder for the window (`request` is JSON `{ op, rel?, after?, limit?, query? }`),
    /// judged against a signed files ticket. Runs on the blocking pool: a file can be large. The answer goes back to the caller only.
    #[napi]
    pub fn folder_files<'env>(
        &self,
        env: &'env Env,
        payload: String,
        signature: String,
        request: String,
    ) -> Result<PromiseRaw<'env, HostFilesAnswer>> {
        let state = Arc::clone(&self.state);
        let request: FilesRequest = serde_json::from_str(&request)
            .map_err(|_| Error::from_reason("the files request is malformed"))?;

        blocking(env, move || {
            let answer = state.folder_files(&Signed { payload, signature }, &request)?;

            Ok(HostFilesAnswer {
                bytes: answer.bytes.map(Buffer::from),
                meta: answer.meta,
            })
        })
    }

    /// The agent of a session a verified `acp_start` announced has started. `false` for any other id: the report alone opens
    /// nothing. Call it once the agent answered its handshake.
    #[napi]
    pub fn acp_session_opened(&self, session_id: String) -> bool {
        self.state.acp_session_opened(&session_id)
    }

    /// A session ended or its start failed. Idempotent; call it whenever a session's agent is gone.
    #[napi]
    pub fn acp_session_closed(&self, session_id: String) {
        self.state.acp_session_closed(&session_id);
    }

    /// Checks one relayed coding-agent command (`acp_start`, `acp_send`, `acp_cancel`, `acp_permission_answer`, `acp_set_config`, `acp_clone`, `acp_commit`)
    /// without acting on it or spending its nonce (JSON `{ callId, expiresAt, command, refusal }`). The main process
    /// writes its receipt, acts on `command`, then asks for the result with `acp_sign`.
    #[napi]
    pub fn acp_prepare(&self, envelope: String, signature: String) -> Result<String> {
        let prepared = self
            .state
            .acp_prepare(&Signed {
                payload: envelope,
                signature,
            })
            .map_err(Error::from_reason)?;

        to_json(&prepared)
    }

    /// The signed result of a coding-agent command: `accepted`, or the reason it was not carried out
    /// (`{ payload, signature }`, JSON).
    #[napi]
    pub fn acp_sign(&self, envelope: String, signature: String, outcome: String) -> Result<String> {
        let signed = self
            .state
            .acp_sign(
                &Signed {
                    payload: envelope,
                    signature,
                },
                &outcome,
            )
            .map_err(Error::from_reason)?;

        to_json(&signed)
    }

    /// The signed result of an `acp_commit` that was carried out, with the one line of detail it made (branch, commit id,
    /// repository address, tab separated). Throws for any other call and for a detail that is not one short line.
    #[napi]
    pub fn acp_sign_detail(
        &self,
        envelope: String,
        signature: String,
        detail: String,
    ) -> Result<String> {
        let signed = self
            .state
            .acp_sign_detail(
                &Signed {
                    payload: envelope,
                    signature,
                },
                &detail,
            )
            .map_err(Error::from_reason)?;

        to_json(&signed)
    }

    /// The signed result of an `acp_restore`: a plan's list of rows or a result phrase with counts, as one closed JSON
    /// document of at most 16 KiB and 200 paths. Throws for any other call and for anything else.
    #[napi]
    pub fn acp_sign_list(
        &self,
        envelope: String,
        signature: String,
        body: String,
    ) -> Result<String> {
        let signed = self
            .state
            .acp_sign_list(
                &Signed {
                    payload: envelope,
                    signature,
                },
                &body,
            )
            .map_err(Error::from_reason)?;

        to_json(&signed)
    }

    /// Answers the coding-agent request the backend named, under the device window's rules. Throws
    /// `already_answered` when it is no longer waiting.
    #[napi]
    pub fn acp_permission_answer_remote(
        &self,
        session_id: String,
        request_id: String,
        option_id: String,
    ) -> Result<()> {
        self.state
            .acp_permission_answer_remote(&session_id, &request_id, &option_id)
            .map_err(Error::from_reason)
    }

    /// Says no to the coding-agent request the backend named, as the device window's "no" does: the agent's reject-once
    /// option, or a cancel when it offered none. Throws `already_answered` when it is no longer waiting.
    #[napi]
    pub fn acp_permission_decline_remote(
        &self,
        session_id: String,
        request_id: String,
    ) -> Result<()> {
        self.state
            .acp_permission_decline_remote(&session_id, &request_id)
            .map_err(Error::from_reason)
    }

    /// Starts a coding agent's terminal, which the person allowed (`terminal/create`; a `TerminalRequest`, JSON), in the
    /// shell sandbox. Resolves its handle at once; the command runs on. Rejects, with nothing started, for an agent not
    /// approved for the folder, a working folder outside it, too many terminals, or a computer with no sandbox.
    #[napi]
    pub fn acp_terminal_start<'env>(
        &self,
        env: &'env Env,
        request: String,
    ) -> Result<PromiseRaw<'env, f64>> {
        let request: TerminalRequest = serde_json::from_str(&request)
            .map_err(|_| Error::from_reason("invalid terminal request"))?;
        let state = Arc::clone(&self.state);
        let terminals = Arc::clone(&self.terminals);
        let handle = self.next_terminal.fetch_add(1, Ordering::Relaxed);

        blocking(env, move || {
            terminals
                .start(handle, || state.acp_terminal_start(&request))
                .map(|handle| handle as f64)
        })
    }

    /// Whether a coding agent's terminal could start in `folder` on this computer (a sandbox that can run it, and the folder
    /// shared with its tools). The desktop offers `terminal` to an agent only when this is true.
    #[napi]
    pub fn acp_terminal_available(&self, folder: String) -> bool {
        self.state.acp_terminal_available(&folder)
    }

    /// What a terminal printed so far (its tail) and, once it ended, how (`{ output, truncated, exitStatus }`, JSON).
    #[napi]
    pub fn acp_terminal_output(&self, handle: f64) -> Result<String> {
        to_json(&self.terminal(handle)?.output())
    }

    /// Resolves how a terminal's command ended (`{ exitCode, signal }`, JSON), once it has.
    #[napi]
    pub fn acp_terminal_wait<'env>(
        &self,
        env: &'env Env,
        handle: f64,
    ) -> Result<PromiseRaw<'env, String>> {
        let terminal = self.terminal(handle)?;

        blocking(env, move || {
            let exit = terminal
                .wait(TERMINAL_WAIT)
                .ok_or("the terminal did not end")?;

            serde_json::to_string(&exit).map_err(|error| error.to_string())
        })
    }

    /// The pid of a terminal's shell while its command runs, to read what its tree uses.
    #[napi]
    pub fn acp_terminal_pid(&self, handle: f64) -> Result<Option<u32>> {
        Ok(self.terminal(handle)?.running_pid())
    }

    /// Ends a terminal's command and everything it started. Its output stays readable until it is released.
    #[napi]
    pub fn acp_terminal_kill(&self, handle: f64) -> Result<()> {
        self.terminal(handle)?.kill();

        Ok(())
    }

    /// Ends a terminal and forgets it. A handle that is already gone is not an error.
    #[napi]
    pub fn acp_terminal_release(&self, handle: f64) -> Result<()> {
        if let Some(terminal) = self.terminals.remove(request_id(handle)?) {
            terminal.kill();
        }

        Ok(())
    }

    /// The most recent audit lines, newest first (each a JSON object).
    #[napi]
    pub fn audit_tail(&self) -> Vec<String> {
        self.state.audit_tail()
    }

    /// Stops local MCP servers idle for ten minutes. Call about once a minute. Resolves when the sweep is done, and
    /// runs on the blocking pool: a server that is mid-call holds its lock, and the main thread must not wait for it.
    #[napi]
    pub fn reap_idle_servers<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, bool>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            state.reap_idle_servers();

            Ok(true)
        })
    }

    /// Shell commands left running in the background.
    #[napi]
    pub fn running_shell_jobs(&self) -> u32 {
        u32::try_from(self.state.running_jobs()).unwrap_or(u32::MAX)
    }

    /// The shell commands started as servers that still run, and those still running that wake their chat (`wake`):
    /// `[{ id, threadId, wake? }]`, JSON.
    #[napi]
    pub fn shell_servers(&self) -> String {
        let rows: Vec<serde_json::Value> = self
            .state
            .shell_servers()
            .into_iter()
            .map(|job| {
                if job.wakes {
                    serde_json::json!({ "id": job.id, "threadId": job.thread, "wake": true })
                } else {
                    serde_json::json!({ "id": job.id, "threadId": job.thread })
                }
            })
            .collect();

        serde_json::Value::from(rows).to_string()
    }

    /// The ends of background commands that wake their chat, not yet taken by the backend, each signed for it under the
    /// `job_end` domain: `[{ jobId, payload, signature }]`, JSON.
    #[napi]
    pub fn shell_wake_reports(&self) -> String {
        let rows: Vec<serde_json::Value> = self
            .state
            .shell_wake_reports()
            .into_iter()
            .map(|(id, signed)| {
                serde_json::json!({ "jobId": id, "payload": signed.payload, "signature": signed.signature })
            })
            .collect();

        serde_json::Value::from(rows).to_string()
    }

    /// The backend took the end of this command: it is not reported again.
    #[napi]
    pub fn settle_shell_wake_report(&self, job_id: String) {
        self.state.settle_shell_wake_report(&job_id);
    }

    /// These commands' chats are still there, so they may go on without a read. Never past their longest life.
    #[napi]
    pub fn keep_shell_servers(&self, ids: Vec<String>) {
        self.state.keep_shell_servers(&ids);
    }

    /// Stops every background shell command. For a computer removed on the web. Runs on the blocking pool: it waits
    /// for their processes to end.
    #[napi]
    pub fn stop_shell_jobs<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, bool>> {
        let state = Arc::clone(&self.state);

        blocking(env, move || {
            state.stop_jobs();

            Ok(true)
        })
    }

    /// Stops every local MCP server and every agent's terminal. Call on quit.
    #[napi]
    pub fn stop(&self) {
        self.terminals.close();
        self.state.stop_servers();
        self.terminals.stop();
    }
}

impl DeviceCore {
    fn terminal(&self, handle: f64) -> Result<Arc<Terminal>> {
        self.terminals
            .get(request_id(handle)?)
            .ok_or_else(|| Error::from_reason("that terminal is gone"))
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use std::path::PathBuf;
    use std::thread;

    use device_core::sandbox::{self, Policy, Support};

    use super::*;

    #[test]
    fn stop_ends_a_terminal_that_was_still_spawning_when_it_began() {
        if let Support::Unavailable(reason) = sandbox::support() {
            eprintln!("skipping: {reason}");
            return;
        }

        let dir = std::env::temp_dir().join(format!("neore-node-stop-{}", std::process::id()));

        std::fs::create_dir_all(&dir).unwrap();

        let dir: PathBuf = std::fs::canonicalize(dir).unwrap();
        let policy = Policy::for_roots(std::slice::from_ref(&dir), None);
        let terminals = Arc::new(Terminals::default());

        terminals.reserve().unwrap();

        let stopping = Arc::clone(&terminals);
        let stopper = thread::spawn(move || {
            stopping.close();
            stopping.stop();
        });

        while !terminals.slots.lock().unwrap().stopping {
            thread::sleep(Duration::from_millis(5));
        }

        assert!(
            terminals.reserve().is_err(),
            "a start was admitted during shutdown"
        );
        thread::sleep(Duration::from_millis(100));
        assert!(
            !stopper.is_finished(),
            "stop returned while a start was spawning"
        );

        let terminal = Terminal::start(
            "echo $$ > shell.pid; sleep 600",
            &dir,
            &policy,
            &[],
            1024,
            Duration::from_secs(600),
        )
        .unwrap();
        let pid = loop {
            if let Some(pid) = std::fs::read_to_string(dir.join("shell.pid"))
                .ok()
                .filter(|text| text.ends_with('\n'))
            {
                break pid.trim().to_owned();
            }

            thread::sleep(Duration::from_millis(10));
        };

        assert!(terminals.settle(7, Ok(terminal)).is_err());
        stopper.join().unwrap();

        // Checked at once: the drained terminal is dropped, and a drop alone would end the command only later.
        let alive = std::process::Command::new("kill")
            .args(["-0", &pid])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success();

        let _ = std::fs::remove_dir_all(&dir);
        assert!(!alive, "the command outlived stop");
        assert!(terminals.slots.lock().unwrap().running.is_empty());
    }

    #[test]
    fn stop_returns_past_a_blocked_start_and_that_start_never_spawns() {
        if let Support::Unavailable(reason) = sandbox::support() {
            eprintln!("skipping: {reason}");
            return;
        }

        let dir = std::env::temp_dir().join(format!("neore-node-blocked-{}", std::process::id()));

        std::fs::create_dir_all(&dir).unwrap();

        let dir: PathBuf = std::fs::canonicalize(dir).unwrap();
        let policy = Policy::for_roots(std::slice::from_ref(&dir), None);
        let terminals = Arc::new(Terminals::default());
        let (entered, blocked) = std::sync::mpsc::channel::<()>();
        let (resume, resumed) = std::sync::mpsc::channel::<()>();
        let (report, reported) = std::sync::mpsc::channel::<std::result::Result<(), String>>();
        let starting = Arc::clone(&terminals);
        let folder = dir.clone();
        let start = thread::spawn(move || {
            starting.start(7, move || {
                entered.send(()).unwrap();
                resumed.recv().unwrap();

                let started = Terminal::start(
                    "sleep 600",
                    &folder,
                    &policy,
                    &[],
                    1024,
                    Duration::from_secs(600),
                );

                report
                    .send(started.as_ref().map(|_| ()).map_err(Clone::clone))
                    .unwrap();
                started
            })
        });

        blocked.recv().unwrap();

        let began = std::time::Instant::now();

        terminals.close();
        terminals.stop();

        let waited = began.elapsed();

        resume.send(()).unwrap();

        let started = start.join().unwrap();
        let spawn = reported.recv().unwrap();

        let _ = std::fs::remove_dir_all(&dir);
        assert!(waited >= START_WAIT, "stop did not wait for the start");
        assert!(
            waited < START_WAIT + Duration::from_secs(2),
            "stop waited past its bound: {waited:?}"
        );
        assert_eq!(
            spawn,
            Err("the app is shutting down".into()),
            "the start spawned after stop returned"
        );
        assert_eq!(started, Err("the app is shutting down".into()));

        let slots = terminals.slots.lock().unwrap();

        assert_eq!(slots.starting, 0);
        assert!(slots.running.is_empty());
    }
}
