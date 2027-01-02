//! The agent's side of ACP version 1, and the loop of a turn.
//!
//! One thread reads standard input and nothing else, so a cancel or a permission answer is seen while a model call or a
//! tool is running. Each model call and each tool runs on a thread of its own and reports through the same channel.
//! The main thread is the only writer of the output, so once a prompt is answered nothing more of that turn can be sent.

mod compact;
mod cost;
mod exec;
mod fold;
mod model;
mod out;
mod processes;
mod recall;
mod refresh;
mod saved;
mod session;
mod steer;
mod together;
mod turn;

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use self::cost::Tally;
pub use self::exec::{read_outcome, Outcome};
pub use self::fold::ContextPolicy;
use self::fold::FoldState;
use self::out::*;
pub use self::recall::Recall;
use self::saved::{Record, Saving};
use self::session::*;
use super::catalog::Catalog;
use super::connected;
use super::loop_guard::{self, LoopGuard};
use super::provider::{
    Block, CachePrice, Completion, Delta, Effort, Message, ModelInfo, Provider, ProviderError,
    Request, Role, Stop, ToolSpec,
};
use super::repair;
use super::retry;
use super::secrets::Scrubber;
use super::tools::{
    self, Ctx, PlanEntry, Preview, Ran, Shown, Tool, Tools, PLAN_MAX_CHARS, PLAN_MAX_ENTRIES,
};
use crate::agent_sessions::Folder;

pub const PROTOCOL_VERSION: u64 = 1;

/// What a session is told besides the agent's own prompt, from the folder it opened in.
pub type ContextFn = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// What the project's instruction files look like now, for the folder a session works in, from `stat` alone: each file's name
/// and a value that changes when its size or time of last change does (arm `s10`). Empty where the tools are off.
pub type StampFn = Arc<dyn Fn(&str) -> Vec<(String, String)> + Send + Sync>;

/// Whether a session may open in a working directory: the reason it may not, when it may not.
pub type CwdCheckFn = Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

pub struct Config {
    pub providers: Vec<Arc<dyn Provider>>,
    pub tools: Tools,
    /// `provider:model` (or a bare model id when one provider is set up): the model for a provider with no list.
    pub typed_model: Option<String>,
    /// How a person sets a provider up, said when a session opens with none (the words belong to whoever reads the
    /// environment: `config_from_env`).
    pub setup_hint: String,
    /// How a person names a model, said when no provider gave a list.
    pub model_hint: String,
    pub step_cap: u32,
    pub empty_retries: u32,
    /// Retries of a busy or dropped model, each after twice the pause before.
    pub retries: u32,
    pub backoff: Duration,
    /// Fractions of the conversation kept by each retry of a call that was too long for the model.
    pub shrink_targets: Vec<f64>,
    pub first_byte: Duration,
    pub idle: Duration,
    pub total: Duration,
    pub list_timeout: Duration,
    pub max_tokens: u32,
    /// The context size reported when the provider's list says none.
    pub default_context: u64,
    /// `default_context` was named by whoever started the agent, not just the default: it then goes before the catalog's.
    pub default_context_named: bool,
    /// US dollars per token, input and output, for a model whose list gives no price.
    pub price: Option<(f64, f64)>,
    /// Removes the agent's keys from every tool result before the model sees it.
    pub scrub: Scrubber,
    /// What a session is told besides the agent's own prompt, from the folder it was opened in (project instructions);
    /// called once, when the session opens.
    pub context: Option<ContextFn>,
    /// Arm `s10`: at the start of each turn the instruction files are stat'ed again, and when one changed (or appeared, or went)
    /// the session's context is rebuilt with a line that says so. `None` (the default): the context is read once, as ever.
    pub instruction_stamp: Option<StampFn>,
    /// The calls of one reply run together, those that touch one file one after the other (`together.rs`; the `s4b` arm).
    /// Off: they run one at a time, in order, as ever.
    pub parallel: bool,
    /// Arm `s3a`: fold old tool results and compact the oldest messages. `None` (the default) sends the conversation
    /// exactly as it is stored.
    pub context_policy: Option<ContextPolicy>,
    /// Mark the stable prefix of every request for the provider's prompt cache (arm `s3a`): a provider with no markers
    /// ignores it.
    pub cache: bool,
    /// US dollars per token a provider charges for tokens read from its prompt cache and for tokens written to it; it goes
    /// before the prices of the model's list. Where neither has one, those tokens are priced at the input rate and the usage
    /// update says so.
    pub cache_price: Option<(f64, f64)>,
    /// What the arm `s3a` takes a model's window and prices from when the provider's list and the starter name none.
    pub catalog: Arc<Catalog>,
    /// Where saved sessions are kept. `None` (the default) saves nothing and does not advertise `loadSession`; the binary's
    /// `main` sets the person's own folder.
    pub sessions: Option<Folder>,
    /// The loop guard (S6, an arm of the eval): off unless the starter switches it on, and then a turn that repeats the
    /// same failing step is warned and stopped (`loop_guard.rs`). Off, the turn loop is exactly what it was.
    pub loop_guard: bool,
    /// The closing check (S7, an arm of the eval): off unless the starter switches it on, and then the system prompt carries one
    /// more paragraph (`session::CLOSING_CHECK`). Off, the system prompt is byte for byte what it was.
    pub closing_check: bool,
    /// Steering (S11, an arm of the eval): off unless the starter switches it on, and then `neore/steer` adds the person's words
    /// to a running turn at the next safe point (`steer.rs`) and the handshake says so. Off, `neore/steer` is a method this agent
    /// does not have and no frame, line or request differs.
    pub steering: bool,
    /// A standalone start only: `session/new` is refused for a working directory this does not admit. A start for the
    /// desktop leaves it `None` (its tools refuse such a folder when they run).
    pub admit_cwd: Option<CwdCheckFn>,
    /// A standalone start only: how long a request for permission waits. When it passes, the call counts as declined.
    pub permission_timeout: Option<Duration>,
    /// Whether the agent's tools are confined and by what (Windows: the tier [`crate::winconfine`] chose and why), said in the
    /// handshake so the desktop can show it; `None` where there is nothing to say.
    pub confinement: Option<String>,
}

impl Config {
    pub fn new(providers: Vec<Arc<dyn Provider>>) -> Config {
        Config {
            providers,
            tools: Vec::new(),
            typed_model: None,
            setup_hint: "set up a provider".into(),
            model_hint: "name a model".into(),
            step_cap: 50,
            empty_retries: 5,
            retries: 4,
            backoff: Duration::from_secs(2),
            shrink_targets: vec![0.75, 0.5, 0.25],
            first_byte: Duration::from_secs(120),
            idle: Duration::from_secs(90),
            total: Duration::from_secs(15 * 60),
            list_timeout: Duration::from_secs(4),
            max_tokens: 16_384,
            default_context: 128_000,
            default_context_named: false,
            price: None,
            scrub: Scrubber::default(),
            context: None,
            instruction_stamp: None,
            parallel: false,
            context_policy: None,
            cache: false,
            cache_price: None,
            catalog: Catalog::bundled(),
            sessions: None,
            loop_guard: false,
            closing_check: false,
            steering: false,
            admit_cwd: None,
            permission_timeout: None,
            confinement: None,
        }
    }
}

enum Ev {
    Input(Value),
    Eof,
    Model(u64, ModelEv),
    Tool(u64, Ran),
    /// A frame another thread made for the main thread to send, which is the only writer (the answer to a stop that waits).
    Frame(Value),
}

enum ModelEv {
    Delta(Delta),
    Done(Result<Completion, ProviderError>),
}

/// A tool call the model made, as the loop takes it: the id the answer must carry, the tool named, and the arguments (or why
/// they could not be read).
struct Call {
    id: String,
    name: String,
    input: Result<Value, String>,
    /// What the model sent as arguments, for the loop guard to key a call whose arguments could not be read.
    raw: String,
}

/// What a call came to, for the model: the text of its result and whether it is an error.
#[derive(Clone)]
struct Answer {
    text: String,
    is_error: bool,
    /// A command that ran and still failed (see [`Ran`]): the loop guard reads this, not the text.
    command_failed: bool,
}

impl Answer {
    fn ok(text: String) -> Answer {
        Answer {
            text,
            is_error: false,
            command_failed: false,
        }
    }

    fn error(text: impl Into<String>) -> Answer {
        Answer {
            text: text.into(),
            is_error: true,
            command_failed: false,
        }
    }
}

/// How a turn ends.
enum End {
    Done(&'static str),
    Cancelled,
    /// The per-prompt cap of model calls.
    Cap,
    /// The loop guard ended the turn: the model kept taking the same failing step.
    Loop,
    /// The model could not answer: a short code for the host, and the words for the person.
    Failed {
        code: &'static str,
        message: String,
    },
    /// The pipe closed: nothing can be answered.
    Closed,
}

enum Wake {
    Model(ModelEv),
    /// A tool run ended; its result is in `Turn::done`.
    Tool,
    /// A frame was handled; look at the turn again.
    Input,
    Timeout,
    Cancelled,
    Closed,
}

struct Turn {
    session: String,
    cancelled: bool,
    calls: u32,
    /// How many of the shrink targets this prompt has used up.
    shrink: usize,
    /// The model call this turn is waiting for (0: none).
    call: u64,
    /// The tool runs it is waiting for (one, or the calls of a reply together), and the results of those that have ended and
    /// were not taken yet: a result that arrives while the person is being asked is kept here, never dropped.
    tools: HashSet<u64>,
    done: Vec<(u64, Ran)>,
    cancel: Arc<AtomicBool>,
    answers: HashMap<u64, Value>,
    /// Tool calls shown as pending or running, which a cancel or an error closes.
    open: Vec<String>,
    /// What the loop guard has seen of this prompt; `None` when the arm is off.
    guard: Option<LoopGuard>,
    /// Steers waiting for the turn's next safe point (arm `s11`), and the characters they hold; always empty with the arm off.
    steers: Vec<steer::Steer>,
    steer_chars: usize,
    /// The line a repaired call's result ends with (`repair.rs`), by the call's id, until the call is settled.
    repairs: HashMap<String, String>,
}

impl End {
    /// What the record's `End` line says: a stop reason, a failure's code, or that the pipe closed.
    fn why(&self) -> &str {
        match self {
            End::Done(reason) => reason,
            End::Cancelled => "cancelled",
            End::Cap => "max_turn_requests",
            End::Loop => "loop",
            End::Failed { code, .. } => code,
            End::Closed => "closed",
        }
    }

    fn failed(code: &'static str, message: impl Into<String>) -> End {
        End::Failed {
            code,
            message: message.into(),
        }
    }
}

struct Agent {
    cfg: Config,
    tx: Sender<Ev>,
    rx: Receiver<Ev>,
    out: Out,
    /// Standard input ended: nothing more will come, and what is running is ended.
    input_ended: bool,
    sessions: HashMap<String, Session>,
    models: Option<Arc<Vec<ModelEntry>>>,
    /// The providers whose model list arrived (set with `models`).
    listed: HashSet<&'static str>,
    next_session: u64,
    next_request: u64,
    next_call: u64,
}

/// Serves ACP on `input` and `output` until the input ends.
pub fn run<R: BufRead + Send + 'static, W: Write + Send + 'static>(
    input: R,
    output: W,
    cfg: Config,
) {
    let (tx, rx) = mpsc::channel();
    let reader = tx.clone();

    thread::spawn(move || {
        crate::thread_hardening::this_thread();
        for line in input.lines() {
            let Ok(line) = line else { break };

            if line.trim().is_empty() {
                continue;
            }

            match serde_json::from_str::<Value>(&line) {
                Ok(frame) => {
                    if reader.send(Ev::Input(frame)).is_err() {
                        return;
                    }
                }
                Err(_) => eprintln!("neore-host agent: a line that is not JSON was ignored"),
            }
        }

        let _ = reader.send(Ev::Eof);
    });

    let mut agent = Agent {
        cfg,
        tx,
        rx,
        out: Out {
            writer: Box::new(output),
            closed: false,
        },
        input_ended: false,
        sessions: HashMap::new(),
        models: None,
        listed: HashSet::new(),
        next_session: 0,
        next_request: 0,
        next_call: 0,
    };

    while !agent.out.closed && !agent.input_ended {
        match agent.rx.recv() {
            Ok(Ev::Input(frame)) => agent.handle(frame, None),
            Ok(Ev::Eof) | Err(_) => break,
            Ok(Ev::Frame(frame)) => agent.out.send(frame),
            // The late word of a call or a tool of a turn that is over.
            Ok(_) => {}
        }
    }

    // The input ended or the output closed: whatever a tool still runs is ended, and its scratch folder removed.
    for tool in &agent.cfg.tools {
        tool.shutdown();
    }
}

impl Agent {
    /// The next thing that matters to `turn`. Frames from the client are handled here, so a cancel is never left waiting.
    fn wait(&mut self, turn: &mut Turn, until: Option<Instant>) -> Wake {
        loop {
            if turn.cancelled {
                return Wake::Cancelled;
            }

            if self.out.closed {
                return Wake::Closed;
            }

            let event = match until {
                None => self.rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
                Some(until) => self
                    .rx
                    .recv_timeout(until.saturating_duration_since(Instant::now())),
            };

            match event {
                Err(RecvTimeoutError::Timeout) => return Wake::Timeout,
                Err(RecvTimeoutError::Disconnected) | Ok(Ev::Eof) => {
                    self.input_ended = true;

                    return Wake::Closed;
                }
                Ok(Ev::Input(frame)) => {
                    self.handle(frame, Some(turn));

                    return Wake::Input;
                }
                Ok(Ev::Frame(frame)) => self.out.send(frame),
                Ok(Ev::Model(call, event)) if call == turn.call => return Wake::Model(event),
                Ok(Ev::Tool(run, result)) if turn.tools.remove(&run) => {
                    turn.done.push((run, result));

                    return Wake::Tool;
                }
                // The late word of a call or a tool nobody waits for.
                Ok(_) => {}
            }
        }
    }

    fn pause(&mut self, turn: &mut Turn, duration: Duration) -> Result<(), End> {
        let until = Instant::now() + duration;

        loop {
            match self.wait(turn, Some(until)) {
                Wake::Timeout => return Ok(()),
                Wake::Cancelled => return Err(End::Cancelled),
                Wake::Closed => return Err(End::Closed),
                _ => {}
            }
        }
    }

    fn handle(&mut self, frame: Value, turn: Option<&mut Turn>) {
        let method = frame
            .get("method")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let id = frame.get("id").cloned();
        let params = frame.get("params").cloned().unwrap_or(Value::Null);

        match (method.as_deref(), id) {
            // An answer to something the agent asked.
            (None, Some(id)) => {
                if let (Some(turn), Some(id)) = (turn, id.as_u64()) {
                    turn.answers.insert(id, frame);
                }
            }
            (Some("session/cancel"), None) => {
                let named = params.get("sessionId").and_then(Value::as_str);

                match turn {
                    Some(turn) => {
                        if named.is_none_or(|id| id == turn.session) {
                            self.cancel(turn);
                        }
                    }
                    // No turn runs: what a tool keeps running for the session (a background process) is what a cancel ends.
                    None => {
                        if let Some(session) = named.filter(|id| self.sessions.contains_key(*id)) {
                            for tool in &self.cfg.tools {
                                tool.cancel_idle(session);
                            }
                        }
                    }
                }
            }
            (Some("initialize"), Some(id)) => self.initialize(id),
            (Some("session/new"), Some(id)) => self.new_session(id, &params),
            (Some("session/load"), Some(id)) => self.load_session(id, &params, turn.is_some()),
            (Some("session/set_mode"), Some(id)) => self.set_mode(id, &params),
            (Some("session/set_config_option"), Some(id)) => self.set_option(id, &params),
            (Some("session/prompt"), Some(id)) if turn.is_some() => {
                self.out.send(error_frame(
                    id,
                    -32600,
                    "a prompt is already running in this session",
                ));
            }
            (Some("session/prompt"), Some(id)) => self.prompt(id, &params),
            // The person's view of the background processes: answered only while a tool keeps some (the `s4b` arm), and
            // otherwise as any method this agent does not have.
            (Some("neore/processes"), Some(id)) if self.controls_processes() => {
                self.list_processes(id, &params)
            }
            (Some("neore/stopProcess"), Some(id)) if self.controls_processes() => {
                self.stop_process(id, &params)
            }
            // Words for the turn that runs (the `s11` arm): answered when decided, and otherwise as any method this agent does
            // not have. It reads nothing of `turn.answers`, so it never answers a permission request.
            (Some("neore/steer"), Some(id)) if self.cfg.steering => self.steer(id, &params, turn),
            (Some(_), Some(id)) => self.out.send(error_frame(id, -32601, "method not found")),
            _ => {}
        }
    }

    /// The first thing a cancel does is end every process a tool started for the session; nothing waits for anything else
    /// first. The flag is set before the tools are told: a tool that starts a process just after `cancel_session` looked sees
    /// the flag when it registers the process, and ends it itself, so no process of the turn outlives the answer. Another
    /// session's processes are not the cancel's to end.
    fn cancel(&mut self, turn: &mut Turn) {
        turn.cancel.store(true, Ordering::SeqCst);

        for tool in &self.cfg.tools {
            tool.cancel_session(&turn.session);
        }

        turn.cancelled = true;
    }
}
