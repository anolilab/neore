//! `neore-host`: the headless executor behind the desktop. It reads framed requests on stdin, runs the
//! file and shell actions the desktop already verified and approved, and answers on stdout (`frame.rs`).
//!
//! It trusts exactly that pipe. It never sees a signed call, a prompt, a pairing or a keychain, and it
//! binds no socket. What it enforces is what only the machine it runs on can: the shared folders each
//! request names (with the home guard checked against its own `$HOME`) and the sandbox this machine
//! supports. A `shell_run` that needs a sandbox this machine lacks is refused before anything spawns.
//!
//! The first frame it sends is the handshake, with the sandbox support the desktop's approval prompt
//! needs. Then one response per request, in completion order, matched by `id`. A `tar` request answers with
//! chunk frames (`frame.rs`) first, then its response; `list` is one folder of the file tree, a page at a time.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::actions::{
    self, cap_utf8, plan_builtin_with, shareable_roots, Outcome, ShellSettings, MAX_OUTPUT_BYTES,
    MAX_ROOTS,
};
use crate::agent_host::{self, AgentInput, AgentParams, INPUT_BUDGET};
use crate::agent_sessions;
use crate::archive;
use crate::frame::{read_frame, stream_chunk_of, CHUNK_HEADER_BYTES, CHUNK_TAG};
use crate::fs;
use crate::launch;
use crate::outbox::Outbox;
use crate::sandbox::{self, Support};

/// 2: the `reap` request. 3: the `list`, `tar` and `cancel` requests and chunk frames. 4: the `browse` and `mkdir`
/// requests. The `agent` request (S7) is announced by [`Outgoing::Hello::agents`] instead of a new number, so a host
/// without it still connects; so is `forget_sessions` (S3b): a host that does not know it answers "unknown op", which the
/// desktop words as a server that could not be cleaned, and the person's connection is not refused for it.
pub const PROTOCOL_VERSION: u32 = 4;
/// Requests being served at once; a further one is refused, not queued behind a ten-minute command.
const MAX_IN_FLIGHT: usize = 8;
/// Bytes of an archive per chunk frame.
const CHUNK_BYTES: usize = 256 * 1024;
/// Bytes waiting for the pipe to the desktop before the producers are held back. The reader refuses and closes past
/// this and the urgent headroom: a pipe that stalled is not coming back for a cancel.
const OUTBOX_BYTES: usize = 8 * 1024 * 1024;

/// What the host sends: the handshake, one response per request, and events (none yet).
#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Outgoing {
    Hello {
        /// Whether this host runs coding agents (the `agent` request).
        agents: bool,
        platform: &'static str,
        /// This host refuses an agent in a project whose own agent settings the person has not trusted.
        #[serde(rename = "projectSettings")]
        project_settings: bool,
        protocol: u32,
        sandbox: SandboxReport,
        version: &'static str,
    },
    Response {
        id: u64,
        ok: bool,
        /// The action's outcome (`run`) or the reap report when `ok`. A failed action is still `ok`: its status
        /// says so.
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        /// Why the request itself could not be served, when not `ok`.
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Event {
        data: Value,
        name: String,
    },
}

/// Whether `shell_run` can be sandboxed on this machine, and by what or why not. `available` is what a
/// default request (sandbox required, network blocked) gets, so a machine with Landlock but no seccomp
/// filter reports why it would refuse.
#[derive(Serialize)]
pub struct SandboxReport {
    pub available: bool,
    pub detail: String,
}

impl SandboxReport {
    pub fn probe() -> Self {
        let support = sandbox::support();

        match (
            &support,
            sandbox::policy_for_call(&support, false, sandbox::NetworkTier::Off, &[], None),
        ) {
            (Support::Available(detail), Ok(_)) => SandboxReport {
                available: true,
                detail: detail.clone(),
            },
            (Support::Available(_), Err(reason)) => SandboxReport {
                available: false,
                detail: reason,
            },
            (Support::Unavailable(detail), _) => SandboxReport {
                available: false,
                detail: detail.clone(),
            },
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Incoming {
    Request {
        id: u64,
        op: String,
        #[serde(default)]
        params: Value,
    },
}

/// One action to plan and run. Everything the host enforces comes from here; it keeps no configuration.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunParams {
    /// "Require sandbox for shell commands" turned OFF, stored inverted like the desktop's setting: a
    /// request that leaves it out requires a sandbox.
    #[serde(default)]
    pub allow_unsandboxed_shell: bool,
    /// "Allow network for shell commands" turned ON. Left out, the network is blocked where it can be.
    #[serde(default)]
    pub allow_shell_network: bool,
    /// The chat the call is of, so that a write is held to what that chat last read here. An older desktop names none.
    #[serde(default)]
    pub chat: Option<String>,
    pub input: Value,
    /// Milliseconds before the call expires.
    pub remaining_ms: u64,
    /// The shared folders for this call.
    pub roots: Vec<String>,
    pub tool: String,
}

/// The shared folders a request names, checked against this machine: at most [`MAX_ROOTS`], its home known, and
/// none that exposes it.
pub(crate) fn request_roots(roots: &[String]) -> Result<Vec<PathBuf>, String> {
    if roots.len() > MAX_ROOTS {
        return Err(format!("at most {MAX_ROOTS} folders"));
    }

    // Without a home directory the home guard cannot be checked and a macOS sandbox would not hide it.
    if actions::canonical_home().is_none() {
        return Err(
            "this machine's home directory is unknown, so the shared folders cannot be checked"
                .into(),
        );
    }

    Ok(shareable_roots(roots))
}

/// What each chat has read on this machine, for as long as this host runs.
static READS: std::sync::LazyLock<crate::reads::Reads> = std::sync::LazyLock::new(Default::default);

/// Plans and runs one action on this machine. The desktop's engine does the same through
/// [`actions::plan_builtin`] and [`actions::run`], after its own checks.
pub fn run_request(params: RunParams) -> Outcome {
    run_request_from(params, Instant::now())
}

/// [`run_request`] for a machine that runs its own calls with nobody to approve them (`headless/work.rs`): in `roots`, which
/// it has checked itself and which are not resolved again here, with a command kept from the services around it and one
/// that `owner` may end from outside.
#[cfg(feature = "headless")]
pub(crate) fn run_request_owned(
    params: RunParams,
    roots: &[PathBuf],
    owner: crate::shell::Owner,
) -> Outcome {
    let remaining = Duration::from_millis(params.remaining_ms);

    run_planned(
        params,
        roots,
        remaining,
        &actions::Confinement {
            isolate_ipc: true,
            ..actions::Confinement::default()
        },
        actions::RunAs {
            owner: Some(owner),
            ..actions::RunAs::default()
        },
    )
}

/// [`run_request`] for a request that arrived at `received`: the time spent waiting for a worker counts
/// against `remaining_ms`.
fn run_request_from(params: RunParams, received: Instant) -> Outcome {
    let remaining = Duration::from_millis(params.remaining_ms).saturating_sub(received.elapsed());
    let roots = match request_roots(&params.roots) {
        Ok(roots) => roots,
        Err(error) => return Outcome::failed(error),
    };

    run_planned(
        params,
        &roots,
        remaining,
        &actions::Confinement::default(),
        actions::RunAs::default(),
    )
}

/// Plans and runs one action in `roots`, which are checked and real.
fn run_planned(
    params: RunParams,
    roots: &[PathBuf],
    remaining: Duration,
    confinement: &actions::Confinement,
    run_as: actions::RunAs,
) -> Outcome {
    if remaining.is_zero() {
        return Outcome::failed("approved after the request expired");
    }

    let shell = ShellSettings {
        allow_unsandboxed: params.allow_unsandboxed_shell,
        network: sandbox::NetworkTier::from_allowed(params.allow_shell_network),
    };

    match plan_builtin_with(&params.tool, &params.input, roots, shell, confinement) {
        None => Outcome::failed(format!("{} is not a tool of this device", params.tool)),
        Some(Err(error)) => Outcome::failed(error),
        Some(Ok(action)) => {
            let chat = params.chat.as_deref();

            if let Some(refusal) = READS.refusal(chat, &action) {
                return Outcome::failed(refusal);
            }

            let began = READS.begin();
            let mut outcome = actions::run_as(action, roots, remaining, None, run_as);

            READS.note(chat, began, outcome.seen.take());

            capped(outcome)
        }
    }
}

/// The caps the desktop's engine puts on every result, so the same call reads the same either way.
fn capped(mut outcome: Outcome) -> Outcome {
    if let Some(output) = outcome.output.take() {
        let (output, cut) = cap_utf8(&output, MAX_OUTPUT_BYTES);

        outcome.truncated |= cut;
        outcome.output = Some(output);
    }

    outcome.error = outcome
        .error
        .filter(|error| !error.is_empty())
        .map(|error| cap_utf8(&error, 1000).0);

    outcome
}

/// Queues a response from a worker, waiting for room: a worker may be held back by a slow pipe.
fn send(outbox: &Outbox, frame: &Outgoing) -> io::Result<()> {
    outbox.send(&serde_json::to_vec(frame).map_err(io::Error::other)?)
}

/// Queues a response from the loop that reads requests, which must never wait on the pipe: it serves every request
/// and every cancel. A pipe too far behind for even this is a connection to end.
fn send_now(outbox: &Outbox, frame: &Outgoing) -> io::Result<()> {
    outbox.offer_urgent(&serde_json::to_vec(frame).map_err(io::Error::other)?)
}

fn refuse(id: u64, error: impl Into<String>) -> Outgoing {
    Outgoing::Response {
        id,
        ok: false,
        result: None,
        error: Some(error.into()),
    }
}

/// The `reap` request: the launches to stop, by id.
#[derive(Deserialize)]
struct ReapParams {
    launches: Vec<String>,
}

fn serve_reap(params: Value, id: u64, own: Option<&str>) -> Outgoing {
    let Ok(params) = serde_json::from_value::<ReapParams>(params) else {
        return refuse(id, "invalid reap params");
    };
    let Some(dir) = launch::run_dir() else {
        return refuse(id, "this machine's home directory is unknown");
    };

    Outgoing::Response {
        id,
        ok: true,
        result: serde_json::to_value(launch::reap(&dir, &params.launches, own)).ok(),
        error: None,
    }
}

/// The folder a `list` or `tar` request is about.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilesParams {
    /// The last name of the previous page: the listing goes on after it.
    #[serde(default)]
    after: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    /// Absolute, or relative to the first shared folder; empty is that folder.
    #[serde(default)]
    path: String,
    roots: Vec<String>,
}

impl FilesParams {
    fn folder(&self) -> Result<(Vec<PathBuf>, PathBuf), String> {
        let roots = request_roots(&self.roots)?;
        let folder = fs::resolve_existing(&self.path, &roots)?;

        Ok((roots, folder))
    }
}

fn answered(id: u64, result: Result<Value, String>) -> Outgoing {
    match result {
        Ok(result) => Outgoing::Response {
            id,
            ok: true,
            result: Some(result),
            error: None,
        },
        Err(error) => refuse(id, cap_utf8(&error, 1000).0),
    }
}

/// Parameters of `browse`: an absolute folder, and the page to read after `after`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowseParams {
    #[serde(default)]
    after: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MakeDirParams {
    path: String,
}

/// Lists the folders inside an absolute path. Not confined to the shared folders: see `fs::browse_dirs`.
fn serve_browse(params: Value, id: u64) -> Outgoing {
    let Ok(params) = serde_json::from_value::<BrowseParams>(params) else {
        return refuse(id, "invalid browse params");
    };
    let limit = params
        .limit
        .unwrap_or(fs::MAX_PAGE_ENTRIES)
        .clamp(1, fs::MAX_PAGE_ENTRIES);

    answered(
        id,
        fs::browse_dirs(&params.path, params.after.as_deref(), limit),
    )
}

/// Parameters of `project_settings`: an approved folder, and the shared folders it must be in.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectSettingsParams {
    path: String,
    roots: Vec<String>,
}

/// Names the files of a project that tell coding agents to run something by themselves, for the question whether the person trusts it.
fn serve_project_settings(params: Value, id: u64) -> Outgoing {
    let Ok(params) = serde_json::from_value::<ProjectSettingsParams>(params) else {
        return refuse(id, "invalid project_settings params");
    };

    answered(
        id,
        request_roots(&params.roots)
            .and_then(|roots| fs::resolve_existing(&params.path, &roots))
            .map(|folder| serde_json::json!(crate::project_settings::found(&folder))),
    )
}

/// Creates an absolute folder, and its missing parents. See `fs::make_dir`.
fn serve_mkdir(params: Value, id: u64) -> Outgoing {
    let Ok(params) = serde_json::from_value::<MakeDirParams>(params) else {
        return refuse(id, "invalid mkdir params");
    };

    answered(id, fs::make_dir(&params.path))
}

/// Parameters of `forget_sessions`: the ids of saved sessions, or `all: true`. Never a path.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ForgetSessionsParams {
    #[serde(default)]
    all: bool,
    #[serde(default)]
    sessions: Option<Vec<String>>,
}

/// Deletes saved sessions of Neore's own agent on this machine, through `agent_sessions::delete` (so a locked file is retried and
/// only files of the shape that agent makes are taken). Answers `{ removed }`; a failure is a fixed phrase, never a path.
fn serve_forget_sessions(params: Value, id: u64) -> Outgoing {
    let Ok(params) = serde_json::from_value::<ForgetSessionsParams>(params) else {
        return refuse(id, "invalid forget_sessions params");
    };
    let which = match (&params.sessions, params.all) {
        (Some(sessions), false) => agent_sessions::Which::Ids(sessions),
        (None, true) => agent_sessions::Which::All,
        _ => return refuse(id, "name saved sessions or all of them"),
    };

    answered(
        id,
        agent_sessions::delete(which).map(|removed| serde_json::json!({ "removed": removed })),
    )
}

fn serve_list(params: Value, id: u64) -> Outgoing {
    let Ok(params) = serde_json::from_value::<FilesParams>(params) else {
        return refuse(id, "invalid list params");
    };

    answered(
        id,
        params.folder().and_then(|(roots, folder)| {
            let limit = params
                .limit
                .unwrap_or(fs::MAX_PAGE_ENTRIES)
                .clamp(1, fs::MAX_PAGE_ENTRIES);

            fs::list_page(&roots, &folder, params.after.as_deref(), limit)
        }),
    )
}

/// Sends an archive of a folder as chunk frames and answers with what it holds. A failure after the first chunk
/// leaves a stream that is not an archive; the response says so.
fn serve_tar(params: Value, id: u64, outbox: &Outbox, stop: &AtomicBool) -> Outgoing {
    let Ok(params) = serde_json::from_value::<FilesParams>(params) else {
        return refuse(id, "invalid tar params");
    };

    answered(
        id,
        params.folder().and_then(|(roots, folder)| {
            let mut chunks = Chunks::new(outbox, id, stop);
            let summary = archive::write_tar(&roots, &folder, &mut chunks, &|| {
                stop.load(Ordering::SeqCst)
            })?;

            chunks.flush().map_err(|error| error.to_string())?;

            serde_json::to_value(summary).map_err(|error| error.to_string())
        }),
    )
}

/// Buffers an archive into chunk frames of [`CHUNK_BYTES`].
struct Chunks<'a> {
    /// The frame being filled: its header, then the bytes.
    buffer: Vec<u8>,
    outbox: &'a Outbox,
    stop: &'a AtomicBool,
}

impl<'a> Chunks<'a> {
    fn new(outbox: &'a Outbox, id: u64, stop: &'a AtomicBool) -> Self {
        let mut buffer = Vec::with_capacity(CHUNK_HEADER_BYTES + CHUNK_BYTES + 64 * 1024);

        buffer.resize(CHUNK_HEADER_BYTES, 0);
        buffer[0] = CHUNK_TAG;
        buffer[1..].copy_from_slice(&id.to_be_bytes());

        Chunks {
            buffer,
            outbox,
            stop,
        }
    }
}

impl Write for Chunks<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.buffer.extend_from_slice(bytes);

        if self.buffer.len() - CHUNK_HEADER_BYTES >= CHUNK_BYTES {
            self.flush()?;
        }

        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.buffer.len() > CHUNK_HEADER_BYTES {
            // Waits for room (the archive is read no faster than the pipe drains), unless told to stop meanwhile.
            loop {
                match self.outbox.offer(&self.buffer) {
                    Ok(()) => break,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        // Dropped, not failed: the archive's own check of the flag words how it ended.
                        if self.stop.load(Ordering::SeqCst) {
                            break;
                        }

                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => return Err(error),
                }
            }

            self.buffer.truncate(CHUNK_HEADER_BYTES);
        }

        Ok(())
    }
}

fn serve_request(
    op: &str,
    params: Value,
    id: u64,
    received: Instant,
    own: Option<&str>,
    stream: (&Outbox, &AtomicBool),
) -> Outgoing {
    match op {
        "reap" => return serve_reap(params, id, own),
        "list" => return serve_list(params, id),
        "browse" => return serve_browse(params, id),
        "mkdir" => return serve_mkdir(params, id),
        "project_settings" => return serve_project_settings(params, id),
        "forget_sessions" => return serve_forget_sessions(params, id),
        "tar" => {
            return match catch_unwind(AssertUnwindSafe(|| {
                serve_tar(params, id, stream.0, stream.1)
            })) {
                Ok(outgoing) => outgoing,
                Err(_) => refuse(id, "the host failed while archiving the folder"),
            };
        }
        _ => {}
    }

    if op != "run" {
        return refuse(id, format!("unknown op {op}"));
    }

    let Ok(params) = serde_json::from_value::<RunParams>(params) else {
        return refuse(id, "invalid run params");
    };

    match catch_unwind(AssertUnwindSafe(|| run_request_from(params, received))) {
        Ok(outcome) => Outgoing::Response {
            id,
            ok: true,
            result: serde_json::to_value(outcome).ok(),
            error: None,
        },
        Err(_) => refuse(id, "the host failed while running the action"),
    }
}

/// Decrements the in-flight count when a request ends, however it ends.
struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Sends the handshake, then serves requests until `reader` ends. Each request runs on its own thread, so a
/// long command does not hold up a file read. `Ok` is the stream ending between frames; an error is a
/// broken stream or a request that is not a request, and the caller ends the connection on it. Either way
/// it returns only once the requests still running have finished: each run's own timeout is what stops a
/// command, so a host that went away first would leave the shell unsupervised.
pub fn serve<R, W>(reader: R, writer: W) -> io::Result<()>
where
    R: Read,
    W: Write + Send + 'static,
{
    serve_launch(reader, writer, None)
}

/// [`serve`] as the launch `own` (its id), which a `reap` request never stops.
pub fn serve_launch<R, W>(reader: R, writer: W, own: Option<&str>) -> io::Result<()>
where
    R: Read,
    W: Write + Send + 'static,
{
    serve_launch_within(reader, writer, own, OUTBOX_BYTES)
}

/// [`serve_launch`] with room for `limit` bytes waiting for the pipe.
fn serve_launch_within<R, W>(
    mut reader: R,
    writer: W,
    own: Option<&str>,
    limit: usize,
) -> io::Result<()>
where
    R: Read,
    W: Write + Send + 'static,
{
    // Nothing but the writer thread touches the pipe, so a desktop that stops reading it holds back the work that
    // writes to it, and never the loop that reads requests.
    let (writer, flush) = Outbox::new(writer, limit);
    let in_flight = Arc::new(AtomicUsize::new(0));
    let reply_failed = Arc::new(AtomicBool::new(false));
    let stops = Stops::default();
    let agents = Agents::default();
    let mut running = Vec::new();

    let served = serve_requests(
        &mut reader,
        &writer,
        &in_flight,
        &reply_failed,
        &stops,
        &agents,
        &mut running,
        own,
    );

    // Nobody is left to read an archive, and no agent is left with a desktop to answer to: every agent's group is
    // stopped before the requests are waited for, so the desktop going away (it quit, or its connection died) takes
    // the whole tree down with it.
    for stop in stops.lock().unwrap().values() {
        stop.store(true, Ordering::SeqCst);
    }

    agents.inputs.lock().unwrap().clear();

    // A connection that broke (or stalled past what a cancel may use) has nobody to answer: whatever waits for room in
    // the queue gives up, and the writer thread, which may be stuck in a write nobody will ever read, is left to
    // die with the process.
    if served.is_err() {
        writer.close();
    }

    for request in running {
        let _ = request.join();
    }

    // The stream ended cleanly: what the requests answered is written out before the host returns.
    if served.is_ok() {
        writer.close();
        let _ = flush.join();
    }

    served
}

/// The stop flag of each request in flight, by id: what a `cancel` request sets.
type Stops = Arc<Mutex<HashMap<u64, Arc<AtomicBool>>>>;

/// Where the desktop's chunk frames for a running agent go (its stdin), by request id.
type Inputs = Arc<Mutex<HashMap<u64, AgentFeed>>>;

/// The way to a running agent's stdin: the channel its writer reads, and the bytes put on it that it has not written yet.
struct AgentFeed {
    queued: Arc<AtomicUsize>,
    sender: Sender<Vec<u8>>,
}

/// Hands the desktop's bytes to a running agent's stdin; no bytes close it. An agent that does not read what it is sent
/// is stopped once [`INPUT_BUDGET`] bytes wait, rather than the host keeping whatever the desktop goes on sending (the
/// request reader cannot wait for it either: a cancel is read by the same loop).
fn route_input(inputs: &Inputs, stops: &Stops, id: u64, data: &[u8]) {
    let mut inputs = inputs.lock().unwrap();
    let closing = match inputs.get(&id) {
        _ if data.is_empty() => true,
        None => false,
        Some(feed) if feed.queued.load(Ordering::SeqCst) + data.len() > INPUT_BUDGET => {
            if let Some(stop) = stops.lock().unwrap().get(&id) {
                stop.store(true, Ordering::SeqCst);
            }

            true
        }
        Some(feed) => {
            feed.queued.fetch_add(data.len(), Ordering::SeqCst);

            // A stdin nobody reads any more ends the agent's input too.
            feed.sender.send(data.to_vec()).is_err()
        }
    };

    if closing {
        inputs.remove(&id);
    }
}

/// The agents running on this host. They are requests like the others, but they last as long as the agent does, so
/// they are counted apart: a few agents must not use up the slots of file reads and commands.
#[derive(Default)]
struct Agents {
    count: Arc<AtomicUsize>,
    inputs: Inputs,
}

/// Forgets an agent's input and its place in the count when its request ends, however it ends.
struct AgentSlot(Arc<AtomicUsize>, Inputs, u64);

impl Drop for AgentSlot {
    fn drop(&mut self) {
        self.1.lock().unwrap().remove(&self.2);
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// The `agent` request: starts the agent and answers when it ends. Its output has already gone out as chunk frames.
fn serve_agent(
    params: Value,
    id: u64,
    outbox: &Outbox,
    input: AgentInput,
    stop: &AtomicBool,
) -> Outgoing {
    let Ok(params) = serde_json::from_value::<AgentParams>(params) else {
        return refuse(id, "invalid agent params");
    };

    match catch_unwind(AssertUnwindSafe(|| {
        agent_host::run_agent(&params, id, outbox, input, stop)
    })) {
        Ok(result) => answered(id, result),
        Err(_) => refuse(id, "the host failed while running the agent"),
    }
}

/// Takes a request's stop flag out of [`Stops`] when it ends.
struct Registered(Stops, u64);

impl Drop for Registered {
    fn drop(&mut self) {
        self.0.lock().unwrap().remove(&self.1);
    }
}

/// The `cancel` request: the request to stop, by id.
#[derive(Deserialize)]
struct CancelParams {
    target: u64,
}

fn serve_cancel(params: Value, id: u64, stops: &Stops) -> Outgoing {
    let Ok(params) = serde_json::from_value::<CancelParams>(params) else {
        return refuse(id, "invalid cancel params");
    };

    if let Some(stop) = stops.lock().unwrap().get(&params.target) {
        stop.store(true, Ordering::SeqCst);
    }

    Outgoing::Response {
        id,
        ok: true,
        result: None,
        error: None,
    }
}

#[allow(clippy::too_many_arguments)]
fn serve_requests<R>(
    reader: &mut R,
    writer: &Outbox,
    in_flight: &Arc<AtomicUsize>,
    reply_failed: &Arc<AtomicBool>,
    stops: &Stops,
    agents: &Agents,
    running: &mut Vec<thread::JoinHandle<()>>,
    own: Option<&str>,
) -> io::Result<()>
where
    R: Read,
{
    send(
        writer,
        &Outgoing::Hello {
            agents: agent_host::SUPPORTED,
            platform: actions::platform(),
            project_settings: true,
            protocol: PROTOCOL_VERSION,
            sandbox: SandboxReport::probe(),
            version: env!("CARGO_PKG_VERSION"),
        },
    )?;

    while let Some(bytes) = read_frame(reader)? {
        let received = Instant::now();

        // A reply that could not be written means nobody reads the answers: stop running what is asked.
        if reply_failed.load(Ordering::SeqCst) {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "a reply could not be written",
            ));
        }

        // The desktop's bytes for a running agent's stdin; an empty chunk closes it.
        if let Some((_, id, data)) = stream_chunk_of(&bytes) {
            route_input(&agents.inputs, stops, id, data);

            continue;
        }

        let Incoming::Request { id, op, params } = serde_json::from_slice(&bytes)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;

        // Answered here, not on a worker: a cancel must get through when every worker is busy.
        if op == "cancel" {
            send_now(writer, &serve_cancel(params, id, stops))?;

            continue;
        }

        if op == "agent" {
            if !agent_host::SUPPORTED {
                send_now(
                    writer,
                    &refuse(id, "coding agents are not supported on this server"),
                )?;

                continue;
            }

            if agents.count.fetch_add(1, Ordering::SeqCst) >= agent_host::MAX_AGENTS {
                agents.count.fetch_sub(1, Ordering::SeqCst);
                send_now(writer, &refuse(id, "too many coding agents on this server"))?;

                continue;
            }

            // Registered before the worker starts, so the stdin chunks and a cancel sent right behind the request find it.
            let (sender, bytes) = channel();
            let queued = Arc::new(AtomicUsize::new(0));
            let input = AgentInput {
                bytes,
                queued: Arc::clone(&queued),
            };
            let stop = Arc::new(AtomicBool::new(false));

            agents
                .inputs
                .lock()
                .unwrap()
                .insert(id, AgentFeed { queued, sender });
            stops.lock().unwrap().insert(id, Arc::clone(&stop));

            let slot = AgentSlot(Arc::clone(&agents.count), Arc::clone(&agents.inputs), id);
            let registered = Registered(Arc::clone(stops), id);
            let writer = writer.clone();
            let reply_failed = Arc::clone(reply_failed);

            running.retain(|request| !request.is_finished());
            running.push(thread::spawn(move || {
                let (_slot, _registered) = (slot, registered);

                if send(&writer, &serve_agent(params, id, &writer, input, &stop)).is_err() {
                    reply_failed.store(true, Ordering::SeqCst);
                }
            }));

            continue;
        }

        if in_flight.fetch_add(1, Ordering::SeqCst) >= MAX_IN_FLIGHT {
            in_flight.fetch_sub(1, Ordering::SeqCst);
            send_now(writer, &refuse(id, "too many requests in flight"))?;

            continue;
        }

        let slot = Slot(Arc::clone(in_flight));
        let writer = writer.clone();
        let reply_failed = Arc::clone(reply_failed);
        let own = own.map(str::to_owned);
        // Registered before the worker starts, so a cancel sent right behind the request finds it.
        let stop = Arc::new(AtomicBool::new(false));

        stops.lock().unwrap().insert(id, Arc::clone(&stop));

        let registered = Registered(Arc::clone(stops), id);

        running.retain(|request| !request.is_finished());
        running.push(thread::spawn(move || {
            let (_slot, _registered) = (slot, registered);

            // The reader sees the flag on its next frame, or its own EOF if the desktop is gone.
            if send(
                &writer,
                &serve_request(&op, params, id, received, own.as_deref(), (&writer, &stop)),
            )
            .is_err()
            {
                reply_failed.store(true, Ordering::SeqCst);
            }
        }));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_result_is_capped_like_the_desktops() {
        let mut outcome = Outcome::completed("é".repeat(MAX_OUTPUT_BYTES));

        outcome.error = Some("x".repeat(2000));

        let outcome = capped(outcome);

        assert!(outcome.truncated);
        assert!(outcome.output.unwrap().len() <= MAX_OUTPUT_BYTES);
        assert_eq!(outcome.error.unwrap().len(), 1000);
    }

    #[test]
    fn a_request_that_waited_past_its_budget_is_not_run() {
        let params = RunParams {
            allow_unsandboxed_shell: false,
            allow_shell_network: false,
            chat: None,
            input: serde_json::json!({}),
            remaining_ms: 1,
            roots: Vec::new(),
            tool: "fs_list".to_owned(),
        };
        let received = Instant::now() - Duration::from_secs(1);
        let outcome = run_request_from(params, received);

        assert_eq!(outcome.status, "failed");
        assert_eq!(
            outcome.error.as_deref(),
            Some("approved after the request expired")
        );
    }

    #[test]
    fn an_agent_that_does_not_read_its_stdin_is_stopped_at_the_budget_and_not_buffered_further() {
        let (sender, bytes) = channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let inputs: Inputs = Arc::default();
        let stops: Stops = Arc::default();
        let stop = Arc::new(AtomicBool::new(false));

        inputs.lock().unwrap().insert(
            7,
            AgentFeed {
                queued: Arc::clone(&queued),
                sender,
            },
        );
        stops.lock().unwrap().insert(7, Arc::clone(&stop));

        let chunk = vec![0u8; 1024 * 1024];

        // Nobody drains `bytes`: the agent reads nothing.
        for _ in 0..(INPUT_BUDGET / chunk.len() + 4) {
            route_input(&inputs, &stops, 7, &chunk);
        }

        assert!(stop.load(Ordering::SeqCst), "the agent is stopped");
        assert!(
            inputs.lock().unwrap().get(&7).is_none(),
            "its input is closed"
        );
        assert!(queued.load(Ordering::SeqCst) <= INPUT_BUDGET);
        assert!(bytes.try_iter().map(|held| held.len()).sum::<usize>() <= INPUT_BUDGET);
    }

    #[test]
    fn an_agent_that_reads_keeps_its_input_open() {
        let (sender, bytes) = channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let inputs: Inputs = Arc::default();
        let stops: Stops = Arc::default();

        inputs.lock().unwrap().insert(
            9,
            AgentFeed {
                queued: Arc::clone(&queued),
                sender,
            },
        );

        for _ in 0..100 {
            route_input(&inputs, &stops, 9, &[1u8; 1024 * 1024]);

            // The writer thread takes it and says so.
            let taken = bytes.recv().unwrap();

            queued.fetch_sub(taken.len(), Ordering::SeqCst);
        }

        assert!(inputs.lock().unwrap().get(&9).is_some());

        route_input(&inputs, &stops, 9, &[]);

        assert!(
            inputs.lock().unwrap().get(&9).is_none(),
            "an empty chunk closes it"
        );
    }

    /// The desktop stopped reading the host's stdout: the loop that reads requests refuses to wait on it, ends the
    /// connection, and the host returns (it would have hung in a blocked write, with every agent running).
    #[test]
    fn a_host_whose_pipe_stopped_draining_ends_the_connection_instead_of_hanging() {
        struct Stalled(std::sync::mpsc::Receiver<()>);

        impl Write for Stalled {
            fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
                let _ = self.0.recv();

                Ok(bytes.len())
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let mut requests = Vec::new();

        for id in 0..60_000u64 {
            let frame = serde_json::json!({
                "kind": "request", "id": id, "op": "cancel", "params": { "target": 1 }
            });

            crate::frame::write_frame(&mut requests, &serde_json::to_vec(&frame).unwrap()).unwrap();
        }

        let (release, stalled) = channel();
        let (done, finished) = channel();

        thread::spawn(move || {
            let served =
                serve_launch_within(io::Cursor::new(requests), Stalled(stalled), None, 1024);

            let _ = done.send(served.is_err());
        });

        assert_eq!(finished.recv_timeout(Duration::from_secs(30)), Ok(true));
        drop(release);
    }
}
