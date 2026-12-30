//! Permission requests from coding agents, answered ONLY in the local device window.
//!
//! The main process registers each `session/request_permission` here and waits for the outcome; the window lists
//! what is waiting and answers it. Rust is the one place that decides what an answer may be, whoever sends it:
//! the agent's own option id, of the kind "allow once" or "reject once", for a request that is still waiting.
//! An "always" option is refused, so an agent can never be told that a choice is remembered. An option that ends the agent's
//! permission checks is dropped before anyone can answer with it, whatever its kind (`acp_options.rs`).
//!
//! These requests are kept apart from the device prompts (`approval.rs`): a device tool call (`shell_run`,
//! `fs_write`, anything tainted) is decided one call at a time and never joins a batch.
//!
//! A session that was handed untrusted content (a signed `acp_send` or `acp_start` with a `taintedBy`, see
//! [`AcpPermissions::mark_tainted`]) stays marked for as long as this process runs. Its requests are never approved in
//! a batch, and another device cannot allow one (a decline still works): each is allowed only by a click in this
//! computer's window, on the request it shows. A chat Neore resumed itself ([`AcpPermissions::mark_resumed`])
//! is decided one request at a time too, but another device may allow one.

use std::collections::HashSet;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::acp_options::{answerable, is_plan_like};
use crate::actions::cap_utf8;
use crate::unseen::{self, TextKind};

/// How long a request waits for an answer before the agent is told it was cancelled.
const WAIT: Duration = Duration::from_secs(30 * 60);
const MAX_OPTIONS: usize = 16;
const MAX_BATCH: usize = 50;
/// Requests one session may have waiting. Each holds a worker thread for up to `WAIT` and brings the window to
/// the front, so a looping agent must not be able to queue without end: past this it is answered `Cancelled`.
const MAX_WAITING_PER_SESSION: usize = 16;
const MAX_TEXT: usize = 1000;
const MAX_DETAILS: usize = 16 * 1024;
/// A plan longer than this is cut, and a cut plan is never allowed, not even in the window.
const MAX_PLAN: usize = 256 * 1024;
/// ACP's kind of a request to leave the agent's plan mode.
const SWITCH_MODE: &str = "switch_mode";
/// Sessions remembered for each mark. An id is at most 128 bytes, so this is well under a megabyte. Once it is full every
/// session counts as marked, rather than one being forgotten: the mark is sticky, so the safe overflow is "all".
const MAX_MARKED_SESSIONS: usize = 4096;

pub const ALLOW_ONCE: &str = "allow_once";
pub const REJECT_ONCE: &str = "reject_once";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OfferedOption {
    pub kind: String,
    pub name: String,
    pub option_id: String,
}

/// What the main process registers. Everything in it came from the agent, except the session id.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    pub agent_label: String,
    pub command: Option<String>,
    /// The tool call as the agent described it, spelled out. Cut at 16 KiB.
    pub details: String,
    /// Everything the agent sent is in `details`. Without it the request cannot be approved in a batch.
    pub details_complete: bool,
    pub folder: String,
    /// Decided one at a time: never approved in a batch, and never allowed from another device unless `terminal`.
    /// Set for a command the agent asks to run on this computer (a terminal), as for `shell_run`.
    #[serde(default)]
    pub local_only: bool,
    pub options: Vec<OfferedOption>,
    /// The plan the agent proposes, for a request to leave its plan mode. `details` leaves its text out.
    #[serde(default)]
    pub plan: Option<String>,
    /// The id the backend and the phone know this request by (`permission_request` in the turn post). A remote
    /// answer names it; the numeric id below is this window's own.
    #[serde(default)]
    pub request_id: String,
    /// The host's session id, not the agent's.
    pub session_id: String,
    pub target: Option<String>,
    /// A command to run in a terminal (`terminal/create`). Of the local-only requests, only this one may be allowed
    /// from another device, and only once, with its command shown there.
    #[serde(default)]
    pub terminal: bool,
    pub tool: String,
    pub tool_kind: String,
}

/// The answer the agent receives: ACP's `RequestPermissionOutcome`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "outcome"
)]
pub enum Outcome {
    Cancelled,
    /// Nobody answered in time. To the agent that is a cancel; the app stops a run nobody is there for.
    Expired,
    Selected {
        option_id: String,
    },
}

/// One answered request, for the audit log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answered {
    pub agent_label: String,
    pub decision: &'static str,
    pub id: u64,
    pub target: Option<String>,
    pub tool: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingView {
    pub agent_label: String,
    /// Allow-once is offered and the details are complete: this request may be approved with others.
    pub batchable: bool,
    pub command: Option<String>,
    pub details: String,
    pub details_complete: bool,
    pub folder: String,
    /// Something the person reads in it holds a hidden character that nothing explains: the window warns.
    pub hides_text: bool,
    pub id: u64,
    /// The agent's allow-once options. "Always" options are not listed, and a reject is the window's own button. Empty for
    /// a plan that was cut.
    pub options: Vec<OfferedOption>,
    pub plan: Option<String>,
    pub session_id: String,
    pub target: Option<String>,
    pub tool: String,
    pub tool_kind: String,
}

/// A request that is in the queue and has not ended: [`AcpPermissions::wait`] blocks on it.
pub struct Waiting {
    id: u64,
    receiver: Receiver<Outcome>,
}

struct Pending {
    /// Judged once: a request never changes while it waits.
    hides_text: bool,
    id: u64,
    request: PermissionRequest,
    sender: Sender<Outcome>,
}

impl Pending {
    /// Whether this is the request the backend and the desktop name by `request_id`. A request without an id has no name.
    fn is_named(&self, session_id: &str, request_id: &str) -> bool {
        !request_id.is_empty()
            && self.request.request_id == request_id
            && self.request.session_id == session_id
    }
}

/// Sessions with a mark. Never shrinks while the process runs: the agent's context keeps what it was given for the life of
/// the session, and the agent dies with this process.
#[derive(Default)]
struct MarkedSessions {
    full: bool,
    ids: HashSet<String>,
}

impl MarkedSessions {
    fn mark(&mut self, session_id: &str) {
        if self.ids.len() >= MAX_MARKED_SESSIONS {
            self.full = true;
        } else {
            self.ids.insert(session_id.to_owned());
        }
    }

    fn contains(&self, session_id: &str) -> bool {
        self.full || self.ids.contains(session_id)
    }
}

#[derive(Default)]
pub struct AcpPermissions {
    next_id: Mutex<u64>,
    /// Locked after `queue` when both are needed, never before it.
    queue: Mutex<Vec<Pending>>,
    /// Chats Neore resumed itself ([`AcpPermissions::mark_resumed`]). Locked after `tainted` when both are needed.
    resumed: Mutex<MarkedSessions>,
    tainted: Mutex<MarkedSessions>,
}

fn allow_option(request: &PermissionRequest) -> Option<&OfferedOption> {
    request
        .options
        .iter()
        .find(|option| option.kind == ALLOW_ONCE)
}

/// Whether the request asks the person to accept a plan. An agent may send the kind alone, with no plan to be found.
fn proposes_plan(request: &PermissionRequest) -> bool {
    request.plan.is_some() || request.tool_kind == SWITCH_MODE
}

/// A plan nobody can read whole, here or anywhere else, is never allowed.
fn is_unread_plan(request: &PermissionRequest) -> bool {
    proposes_plan(request) && !request.details_complete
}

/// What a "no" is for this request: the agent's own reject-once option, or a cancel if it offered none.
fn decline_outcome(request: &PermissionRequest) -> Outcome {
    request
        .options
        .iter()
        .find(|option| option.kind == REJECT_ONCE)
        .map_or(Outcome::Cancelled, |option| Outcome::Selected {
            option_id: option.option_id.clone(),
        })
}

/// Whether anything the person reads in the request holds a character nobody explains (`unseen`): the command, the paths, the plan,
/// the details and the names of the options the agent offers, which are its words too. Such a request is read and answered on
/// its own: a batch is a yes to what the person did not stop at.
fn hides_text(request: &PermissionRequest) -> bool {
    let alarm = |text: &str, kind: TextKind| unseen::spell(text, kind).alarm;
    let words = |text: &Option<String>, kind: TextKind| {
        text.as_deref().is_some_and(|text| alarm(text, kind))
    };

    words(&request.command, TextKind::Command)
        || words(&request.target, TextKind::Command)
        || words(&request.plan, TextKind::Prose)
        || alarm(&request.details, TextKind::Prose)
        || alarm(&request.tool, TextKind::Command)
        || alarm(&request.folder, TextKind::Command)
        || request
            .options
            .iter()
            .any(|option| alarm(&option.name, TextKind::Prose))
}

/// `tainted`: the request's session was handed untrusted content, and `resumed`: Neore does not know everything it read, so each of
/// its requests is decided on its own.
fn is_batchable(pending: &Pending, tainted: &MarkedSessions, resumed: &MarkedSessions) -> bool {
    let request = &pending.request;

    request.details_complete
        && !pending.hides_text
        && !request.local_only
        && !proposes_plan(request)
        && allow_option(request).is_some()
        && !tainted.contains(&request.session_id)
        && !resumed.contains(&request.session_id)
}

fn answered(pending: &Pending, decision: &'static str) -> Answered {
    Answered {
        agent_label: pending.request.agent_label.clone(),
        decision,
        id: pending.id,
        target: pending.request.target.clone(),
        tool: pending.request.tool.clone(),
    }
}

/// What a remote answer gets for a request that is gone. The backend shows it as "already answered".
pub const ALREADY_ANSWERED: &str = "already_answered";

/// What a remote "allow" gets for a request whose details were cut or never sent whole. The person decides on what
/// the web shows, so an allow needs all of it; a decline needs none.
pub const DETAILS_INCOMPLETE: &str = "details_incomplete";

/// What a remote "allow" gets for a request only this computer's window may allow: a local-only request that is not a
/// terminal, a terminal with no command to show, or any request of a tainted session. A decline is accepted.
pub const LOCAL_ONLY: &str = "local_only";

/// Takes the request at `index` out of the queue and gives the agent the option, if it may be chosen.
fn answer_at(queue: &mut Vec<Pending>, index: usize, option_id: &str) -> Result<Answered, String> {
    let option = queue[index]
        .request
        .options
        .iter()
        .find(|option| option.option_id == option_id)
        .ok_or("the agent did not offer that option")?;

    let decision = match option.kind.as_str() {
        ALLOW_ONCE if is_unread_plan(&queue[index].request) => {
            return Err(DETAILS_INCOMPLETE.into());
        }
        ALLOW_ONCE => "once",
        REJECT_ONCE => "deny",
        kind if kind.ends_with("_always") => {
            return Err("\"Always allow\" is not available for coding agents".into());
        }
        _ => return Err("that option is not available".into()),
    };
    let pending = queue.remove(index);
    let summary = answered(&pending, decision);

    let _ = pending.sender.send(Outcome::Selected {
        option_id: option_id.to_owned(),
    });

    Ok(summary)
}

/// Takes the request at `index` out of the queue and gives the agent what a "no" is for it.
fn decline_at(queue: &mut Vec<Pending>, index: usize) -> Answered {
    let pending = queue.remove(index);
    let summary = answered(&pending, "deny");

    let _ = pending.sender.send(decline_outcome(&pending.request));

    summary
}

fn limited(text: String, max: usize) -> String {
    cap_utf8(&text, max).0
}

impl AcpPermissions {
    /// Remembers that this session was handed untrusted content, for as long as this process runs. Idempotent, and
    /// never undone by a later call that carries no taint: what the agent was given stays in its context.
    ///
    /// Returns whether the mark changed what the window shows: a request already waiting that could be approved in a
    /// batch no longer can, and the caller tells the window to read the list again.
    pub fn mark_tainted(&self, session_id: &str) -> bool {
        let queue = self.queue.lock().unwrap();
        let mut tainted = self.tainted.lock().unwrap();

        if tainted.contains(session_id) {
            return false;
        }

        let resumed = self.resumed.lock().unwrap();
        let batchable = |tainted: &MarkedSessions| {
            queue
                .iter()
                .filter(|pending| is_batchable(pending, tainted, &resumed))
                .count()
        };
        let before = batchable(&tainted);

        tainted.mark(session_id);

        before != batchable(&tainted)
    }

    /// Remembers that this session goes on in the agent session Neore itself had open before it stopped. Its requests are
    /// decided one at a time, as a tainted one's are, and another device may allow one: it tells the person that Neore does not know
    /// everything the session read. A taint of the same session still keeps every allow in this window. Set at the start, before
    /// the agent can ask anything.
    pub fn mark_resumed(&self, session_id: &str) {
        self.resumed.lock().unwrap().mark(session_id);
    }

    /// Queues a request and blocks until it is answered, cancelled, or `WAIT` passes.
    /// `on_queued` runs once the request is visible, with its id.
    pub fn ask(&self, request: PermissionRequest, on_queued: impl FnOnce(u64)) -> Outcome {
        match self.enqueue(request) {
            Ok(waiting) => {
                on_queued(waiting.id);

                self.wait(waiting)
            }
            Err(outcome) => outcome,
        }
    }

    /// Puts a request in the queue now and returns at once: it is visible, and a cancel of its session finds it, before
    /// this returns. `Err` is the outcome of one that is never queued (a session with too many waiting).
    pub fn enqueue(&self, request: PermissionRequest) -> Result<Waiting, Outcome> {
        // What the person sees is cut at these lengths; a cut command or target is not a complete request.
        let cut = request
            .command
            .as_ref()
            .is_some_and(|text| text.len() > MAX_TEXT * 4)
            || request
                .target
                .as_ref()
                .is_some_and(|text| text.len() > MAX_TEXT)
            || request
                .plan
                .as_ref()
                .is_some_and(|text| text.len() > MAX_PLAN);
        let is_plan = is_plan_like(
            &request.tool_kind,
            request.command.is_some(),
            request.plan.is_some(),
        );
        let request = PermissionRequest {
            agent_label: limited(request.agent_label, MAX_TEXT),
            command: request.command.map(|text| limited(text, MAX_TEXT * 4)),
            details_complete: request.details_complete
                && !cut
                && request.details.len() <= MAX_DETAILS,
            details: limited(request.details, MAX_DETAILS),
            folder: limited(request.folder, MAX_TEXT),
            local_only: request.local_only,
            // Checked on everything the agent sent, before anything is left out or cut: an id repeated past the cap would otherwise hide.
            options: answerable(request.options, is_plan)
                .into_iter()
                .take(MAX_OPTIONS)
                .collect(),
            plan: request.plan.map(|text| limited(text, MAX_PLAN)),
            request_id: limited(request.request_id, MAX_TEXT),
            session_id: request.session_id,
            target: request.target.map(|text| limited(text, MAX_TEXT)),
            terminal: request.terminal,
            tool: limited(request.tool, MAX_TEXT),
            tool_kind: limited(request.tool_kind, 40),
        };
        let hides_text = hides_text(&request);
        let (sender, receiver) = channel();
        let id = {
            let mut queue = self.queue.lock().unwrap();

            if queue
                .iter()
                .filter(|pending| pending.request.session_id == request.session_id)
                .count()
                >= MAX_WAITING_PER_SESSION
            {
                return Err(Outcome::Cancelled);
            }

            let mut next = self.next_id.lock().unwrap();
            *next += 1;
            queue.push(Pending {
                hides_text,
                id: *next,
                request,
                sender,
            });
            *next
        };

        Ok(Waiting { id, receiver })
    }

    /// Blocks until a queued request is answered, cancelled, or `WAIT` passes, which takes it off the queue.
    pub fn wait(&self, waiting: Waiting) -> Outcome {
        self.wait_at_most(waiting, WAIT)
    }

    fn wait_at_most(&self, waiting: Waiting, limit: Duration) -> Outcome {
        let Waiting { id, receiver } = waiting;

        receiver.recv_timeout(limit).unwrap_or_else(|_| {
            let mut queue = self.queue.lock().unwrap();
            let before = queue.len();

            queue.retain(|pending| pending.id != id);

            // One that is off the queue already was answered in this very moment.
            if queue.len() == before {
                receiver.try_recv().unwrap_or(Outcome::Expired)
            } else {
                Outcome::Expired
            }
        })
    }

    pub fn view(&self) -> Vec<PendingView> {
        let queue = self.queue.lock().unwrap();
        let tainted = self.tainted.lock().unwrap();
        let resumed = self.resumed.lock().unwrap();

        queue
            .iter()
            .map(|pending| {
                let request = &pending.request;

                PendingView {
                    agent_label: request.agent_label.clone(),
                    batchable: is_batchable(pending, &tainted, &resumed),
                    command: request.command.clone(),
                    details: request.details.clone(),
                    details_complete: request.details_complete,
                    folder: request.folder.clone(),
                    hides_text: pending.hides_text,
                    id: pending.id,
                    options: request
                        .options
                        .iter()
                        .filter(|option| option.kind == ALLOW_ONCE && !is_unread_plan(request))
                        .cloned()
                        .collect(),
                    plan: request.plan.clone(),
                    session_id: request.session_id.clone(),
                    target: request.target.clone(),
                    tool: request.tool.clone(),
                    tool_kind: request.tool_kind.clone(),
                }
            })
            .collect()
    }

    /// Answers one request with one of the agent's own options. The first answer wins; a later one finds nothing.
    pub fn answer(&self, id: u64, option_id: &str) -> Result<Answered, String> {
        let mut queue = self.queue.lock().unwrap();
        let index = queue
            .iter()
            .position(|pending| pending.id == id)
            .ok_or("that request is no longer waiting")?;

        answer_at(&mut queue, index, option_id)
    }

    /// Answers the request the backend names (`session_id` and `request_id` of its `permission_request` event),
    /// under the same rules as the window: the agent's own option, allow-once or reject-once, never "always".
    /// A request that is no longer waiting (answered in the window, cancelled, timed out) is
    /// [`ALREADY_ANSWERED`]; so is one that belongs to another session.
    pub fn answer_remote(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<Answered, String> {
        let mut queue = self.queue.lock().unwrap();
        let index = queue
            .iter()
            .position(|pending| pending.is_named(session_id, request_id))
            .ok_or(ALREADY_ANSWERED)?;
        let allows = queue[index]
            .request
            .options
            .iter()
            .any(|option| option.option_id == option_id && option.kind == ALLOW_ONCE);

        let request = &queue[index].request;

        // Another device shows a plan and not the details, so a plan that was not found is one it could not show.
        let is_plan_missing = proposes_plan(request)
            && request
                .plan
                .as_ref()
                .is_none_or(|text| text.trim().is_empty());

        if allows && (!request.details_complete || is_plan_missing) {
            return Err(DETAILS_INCOMPLETE.into());
        }

        if allows
            && request.local_only
            && !(request.terminal
                && request
                    .command
                    .as_ref()
                    .is_some_and(|text| !text.trim().is_empty()))
        {
            return Err(LOCAL_ONLY.into());
        }

        // A session that was handed untrusted content is allowed only in this computer's window, where the person
        // sees the request itself; another device may still say no. Read live, so a mark set after the request was
        // queued (a tainted send behind a running turn) counts.
        if allows && self.tainted.lock().unwrap().contains(&request.session_id) {
            return Err(LOCAL_ONLY.into());
        }

        answer_at(&mut queue, index, option_id)
    }

    /// Says no to one request.
    pub fn decline(&self, id: u64) -> Result<Answered, String> {
        let mut queue = self.queue.lock().unwrap();
        let index = queue
            .iter()
            .position(|pending| pending.id == id)
            .ok_or("that request is no longer waiting")?;

        Ok(decline_at(&mut queue, index))
    }

    /// Says no to the request the backend names, with the outcome the window's own "no" gives: the agent's reject-once
    /// option, or a cancel when it offered none. It names no option, so it can never select an allow, and it is
    /// accepted for every request, a tainted session's included. A request that is gone is [`ALREADY_ANSWERED`].
    pub fn decline_remote(&self, session_id: &str, request_id: &str) -> Result<Answered, String> {
        let mut queue = self.queue.lock().unwrap();
        let index = queue
            .iter()
            .position(|pending| pending.is_named(session_id, request_id))
            .ok_or(ALREADY_ANSWERED)?;

        Ok(decline_at(&mut queue, index))
    }

    /// Allows exactly the requests named, each once, with its own allow-once option. This is a batch of
    /// single answers, not a rule: nothing is remembered, and a request that is not named (one that arrived
    /// after the list was drawn) stays waiting. A named request that was answered meanwhile is skipped.
    ///
    /// All or nothing for the ones still waiting: if any of them is from another session, lacks an allow-once
    /// option or has incomplete details, none is answered.
    pub fn answer_batch(&self, ids: &[u64]) -> Result<Vec<Answered>, String> {
        if ids.is_empty() || ids.len() > MAX_BATCH {
            return Err(format!("name between 1 and {MAX_BATCH} requests"));
        }

        let mut queue = self.queue.lock().unwrap();
        let tainted = self.tainted.lock().unwrap();
        let resumed = self.resumed.lock().unwrap();
        let named: Vec<usize> = queue
            .iter()
            .enumerate()
            .filter(|(_, pending)| ids.contains(&pending.id))
            .map(|(index, _)| index)
            .collect();

        if let Some(first) = named.first() {
            let session = &queue[*first].request.session_id;

            if named
                .iter()
                .any(|index| &queue[*index].request.session_id != session)
            {
                return Err("approve requests from one session at a time".into());
            }

            if named
                .iter()
                .any(|index| !is_batchable(&queue[*index], &tainted, &resumed))
            {
                return Err(
                    "not every request can be approved together; answer them one by one".into(),
                );
            }
        }

        // Highest index first, so removing one does not move the next.
        let mut summaries = Vec::new();

        for index in named.into_iter().rev() {
            let pending = queue.remove(index);
            let option_id = allow_option(&pending.request)
                .map(|option| option.option_id.clone())
                .unwrap_or_default();

            summaries.push(answered(&pending, "once"));
            let _ = pending.sender.send(Outcome::Selected { option_id });
        }

        summaries.reverse();

        Ok(summaries)
    }

    /// Answers one request `cancelled`: the agent withdrew it. `false` when it is already gone.
    pub fn cancel_request(&self, session_id: &str, request_id: &str) -> bool {
        let mut queue = self.queue.lock().unwrap();
        let Some(index) = queue
            .iter()
            .position(|pending| pending.is_named(session_id, request_id))
        else {
            return false;
        };
        let pending = queue.remove(index);

        let _ = pending.sender.send(Outcome::Cancelled);

        true
    }

    /// Answers every request of one session `cancelled`: the host sent `session/cancel`, or the agent ended.
    pub fn cancel_session(&self, session_id: &str) -> usize {
        let mut queue = self.queue.lock().unwrap();
        let (cancelled, kept): (Vec<_>, Vec<_>) = queue
            .drain(..)
            .partition(|pending| pending.request.session_id == session_id);

        *queue = kept;

        for pending in &cancelled {
            let _ = pending.sender.send(Outcome::Cancelled);
        }

        cancelled.len()
    }

    /// Closing the window is a "no" to everything it was asking.
    pub fn decline_all(&self) -> Vec<Answered> {
        self.queue
            .lock()
            .unwrap()
            .drain(..)
            .map(|pending| {
                let _ = pending.sender.send(decline_outcome(&pending.request));

                answered(&pending, "deny")
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::thread;

    use super::*;

    fn option(id: &str, kind: &str) -> OfferedOption {
        OfferedOption {
            kind: kind.into(),
            name: id.into(),
            option_id: id.into(),
        }
    }

    fn request(session: &str, tool: &str) -> PermissionRequest {
        PermissionRequest {
            agent_label: "Agent".into(),
            command: Some("echo hi".into()),
            details: "{}".into(),
            details_complete: true,
            folder: "/work".into(),
            local_only: false,
            options: vec![
                option("allow", ALLOW_ONCE),
                option("always", "allow_always"),
                option("reject", REJECT_ONCE),
            ],
            plan: None,
            request_id: format!("req-{tool}"),
            session_id: session.into(),
            target: Some("/work/a.txt".into()),
            terminal: false,
            tool: tool.into(),
            tool_kind: "execute".into(),
        }
    }

    type Waiting = thread::JoinHandle<Outcome>;

    /// Starts `ask` on its own thread and returns once the request is visible, with its id.
    fn queue(permissions: &Arc<AcpPermissions>, request: PermissionRequest) -> (u64, Waiting) {
        let (seen, ready) = channel();
        let permissions = permissions.clone();
        let handle = thread::spawn(move || {
            permissions.ask(request, |id| {
                seen.send(id).unwrap();
            })
        });

        (ready.recv().unwrap(), handle)
    }

    fn selected(option_id: &str) -> Outcome {
        Outcome::Selected {
            option_id: option_id.into(),
        }
    }

    fn plan(options: Vec<OfferedOption>) -> PermissionRequest {
        PermissionRequest {
            command: None,
            options,
            plan: Some("1. Do it".into()),
            tool_kind: SWITCH_MODE.into(),
            ..request("s1", "plan")
        }
    }

    #[test]
    fn a_plan_is_never_accepted_with_an_option_that_bypasses_permissions_whatever_the_order() {
        let bypass = option("plan_bypass", ALLOW_ONCE);
        let edits = option("plan_accept_edits", ALLOW_ONCE);
        let by_hand = option("yes", ALLOW_ONCE);
        let reject = option("no", REJECT_ONCE);

        for options in [
            vec![
                bypass.clone(),
                edits.clone(),
                by_hand.clone(),
                reject.clone(),
            ],
            vec![reject, by_hand, bypass, edits],
        ] {
            let permissions = Arc::new(AcpPermissions::default());
            let (id, waiting) = queue(&permissions, plan(options));

            assert!(permissions.answer(id, "plan_bypass").is_err());
            assert!(permissions
                .answer_remote("s1", "req-plan", "plan_bypass")
                .is_err());

            let view = permissions.view();
            let listed: Vec<_> = view[0]
                .options
                .iter()
                .map(|option| option.option_id.as_str())
                .collect();

            // Still waiting, and what allows least is what a client takes first.
            assert_eq!(listed, ["yes", "plan_accept_edits"]);

            permissions
                .answer_remote("s1", "req-plan", "yes")
                .expect("the narrow option is an answer");
            assert_eq!(waiting.join().unwrap(), selected("yes"));
        }
    }

    #[test]
    fn a_plan_whose_only_allow_bypasses_permissions_can_only_be_declined() {
        let permissions = Arc::new(AcpPermissions::default());
        let named = OfferedOption {
            name: "Yes, and bypass permissions".into(),
            ..option("yes", ALLOW_ONCE)
        };
        let (id, waiting) = queue(&permissions, plan(vec![named, option("no", REJECT_ONCE)]));

        assert!(permissions.view()[0].options.is_empty());
        assert!(permissions.answer(id, "yes").is_err());
        assert!(permissions.answer_remote("s1", "req-plan", "yes").is_err());

        permissions.decline_remote("s1", "req-plan").unwrap();
        assert_eq!(waiting.join().unwrap(), selected("no"));
    }

    #[test]
    fn a_batch_never_gives_an_option_that_bypasses_permissions() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut first = request("s1", "one");
        let mut second = request("s1", "two");

        first.options = vec![
            option("bypassPermissions", ALLOW_ONCE),
            option("ok", ALLOW_ONCE),
        ];
        second.options = vec![option("bypassPermissions", ALLOW_ONCE)];

        let (one, waits) = queue(&permissions, first);
        let (two, refused) = queue(&permissions, second);

        assert!(permissions.answer_batch(&[one, two]).is_err());
        permissions.answer_batch(&[one]).unwrap();
        assert_eq!(waits.join().unwrap(), selected("ok"));

        permissions.decline(two).unwrap();
        assert_eq!(refused.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn a_request_is_queued_before_its_wait_so_a_cancel_between_the_two_still_finds_it() {
        let permissions = AcpPermissions::default();
        let waiting = permissions.enqueue(request("s1", "Run tests")).unwrap();

        // Visible, and cancelled by the session's stop, before anything has waited on it.
        assert_eq!(permissions.view().len(), 1);
        permissions.cancel_session("s1");
        assert_eq!(permissions.wait(waiting), Outcome::Cancelled);
        assert!(permissions.view().is_empty());
    }

    #[test]
    fn a_request_over_the_session_limit_is_never_queued() {
        let permissions = AcpPermissions::default();
        let held: Vec<_> = (0..MAX_WAITING_PER_SESSION)
            .map(|n| permissions.enqueue(request("s1", &n.to_string())).unwrap())
            .collect();

        assert_eq!(
            permissions.enqueue(request("s1", "over")).err(),
            Some(Outcome::Cancelled)
        );
        drop(held);
    }

    #[test]
    fn approving_gives_the_agent_its_own_allow_once_option() {
        let permissions = Arc::new(AcpPermissions::default());
        let (id, waiting) = queue(&permissions, request("s1", "Run tests"));

        let summary = permissions.answer(id, "allow").unwrap();

        assert_eq!(summary.decision, "once");
        assert_eq!(waiting.join().unwrap(), selected("allow"));
        assert!(permissions.view().is_empty());
    }

    #[test]
    fn declining_gives_the_agent_its_reject_option_or_a_cancel_when_it_offers_none() {
        let permissions = Arc::new(AcpPermissions::default());
        let (id, waiting) = queue(&permissions, request("s1", "Run tests"));

        permissions.decline(id).unwrap();
        assert_eq!(waiting.join().unwrap(), selected("reject"));

        let mut no_reject = request("s1", "Run tests");
        no_reject
            .options
            .retain(|option| option.kind != REJECT_ONCE);
        let (id, waiting) = queue(&permissions, no_reject);

        permissions.decline(id).unwrap();
        assert_eq!(waiting.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn an_always_option_is_refused_from_any_source_and_the_request_keeps_waiting() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut both = request("s1", "Run tests");
        both.options.push(option("never", "reject_always"));
        let (id, waiting) = queue(&permissions, both);

        for refused in ["always", "never"] {
            let error = permissions.answer(id, refused).unwrap_err();

            assert!(error.contains("Always allow"), "{refused}: {error}");
        }

        assert_eq!(permissions.view().len(), 1);
        // Not offered at all, and unknown kinds, are refused too.
        assert!(permissions.answer(id, "invented").is_err());

        let mut odd = request("s1", "x");
        odd.options = vec![option("odd", "allow_forever")];
        let (odd_id, odd_waiting) = queue(&permissions, odd);

        assert!(permissions.answer(odd_id, "odd").is_err());
        permissions.cancel_session("s1");
        assert_eq!(waiting.join().unwrap(), Outcome::Cancelled);
        assert_eq!(odd_waiting.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn the_view_never_lists_an_always_option() {
        let permissions = Arc::new(AcpPermissions::default());
        let (_, waiting) = queue(&permissions, request("s1", "Run tests"));
        let view = permissions.view();
        let json = serde_json::to_string(&view).unwrap();

        assert_eq!(view[0].options, vec![option("allow", ALLOW_ONCE)]);
        assert!(!json.contains("always"));
        permissions.cancel_session("s1");
        waiting.join().unwrap();
    }

    #[test]
    fn the_first_answer_wins() {
        let permissions = Arc::new(AcpPermissions::default());
        let (id, waiting) = queue(&permissions, request("s1", "Run tests"));

        permissions.answer(id, "allow").unwrap();

        assert!(permissions
            .answer(id, "reject")
            .unwrap_err()
            .contains("no longer waiting"));
        assert!(permissions.decline(id).is_err());
        assert_eq!(waiting.join().unwrap(), selected("allow"));
    }

    #[test]
    fn a_remote_answer_after_a_local_one_is_already_answered() {
        let permissions = Arc::new(AcpPermissions::default());
        let (id, waiting) = queue(&permissions, request("s1", "Run tests"));

        permissions.answer(id, "allow").unwrap();

        assert_eq!(
            permissions
                .answer_remote("s1", "req-Run tests", "allow")
                .unwrap_err(),
            ALREADY_ANSWERED
        );
        assert_eq!(waiting.join().unwrap(), selected("allow"));
    }

    #[test]
    fn a_remote_answer_finds_its_request_by_session_and_request_id_and_only_once() {
        let permissions = Arc::new(AcpPermissions::default());
        let (_, waiting) = queue(&permissions, request("s1", "Run tests"));
        let (_, other) = queue(&permissions, request("s2", "Run tests"));

        // Another session's request, or an id nobody asked under, is not this one.
        assert_eq!(
            permissions
                .answer_remote("s3", "req-Run tests", "allow")
                .unwrap_err(),
            ALREADY_ANSWERED
        );
        assert_eq!(
            permissions.answer_remote("s1", "", "allow").unwrap_err(),
            ALREADY_ANSWERED
        );
        assert_eq!(permissions.view().len(), 2);

        let answered = permissions
            .answer_remote("s1", "req-Run tests", "reject")
            .unwrap();

        assert_eq!(answered.decision, "deny");
        assert_eq!(waiting.join().unwrap(), selected("reject"));
        assert_eq!(
            permissions
                .answer_remote("s1", "req-Run tests", "reject")
                .unwrap_err(),
            ALREADY_ANSWERED
        );
        permissions.cancel_session("s2");
        other.join().unwrap();
    }

    #[test]
    fn a_local_only_request_that_is_not_a_terminal_is_allowed_only_here_and_never_in_a_batch() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut terminal = request("s1", "Run in a terminal");

        terminal.local_only = true;

        let (id, waiting) = queue(&permissions, terminal);

        assert!(!permissions.view()[0].batchable);
        assert!(permissions.answer_batch(&[id]).is_err());
        assert_eq!(
            permissions
                .answer_remote("s1", "req-Run in a terminal", "allow")
                .unwrap_err(),
            LOCAL_ONLY
        );
        assert_eq!(permissions.view().len(), 1);
        permissions.answer(id, "allow").unwrap();
        assert_eq!(waiting.join().unwrap(), selected("allow"));

        let mut declined = request("s1", "Run again");

        declined.local_only = true;

        let (_, waiting) = queue(&permissions, declined);

        permissions
            .answer_remote("s1", "req-Run again", "reject")
            .unwrap();
        assert_eq!(waiting.join().unwrap(), selected("reject"));
    }

    #[test]
    fn a_terminal_request_may_be_allowed_once_from_another_device_but_never_always_or_in_a_batch() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut terminal = request("s1", "Run in a terminal");

        terminal.local_only = true;
        terminal.terminal = true;

        let (id, waiting) = queue(&permissions, terminal);

        assert!(!permissions.view()[0].batchable);
        assert!(permissions.answer_batch(&[id]).is_err());
        assert!(permissions
            .answer_remote("s1", "req-Run in a terminal", "always")
            .unwrap_err()
            .contains("Always allow"));
        assert_eq!(permissions.view().len(), 1);

        let answered = permissions
            .answer_remote("s1", "req-Run in a terminal", "allow")
            .unwrap();

        assert_eq!(answered.decision, "once");
        assert_eq!(waiting.join().unwrap(), selected("allow"));

        // Nothing is remembered: the same command asked again waits for a person again.
        let mut again = request("s1", "Run in a terminal");

        again.local_only = true;
        again.terminal = true;

        let (_, waiting) = queue(&permissions, again);

        assert_eq!(permissions.view().len(), 1);
        permissions.cancel_session("s1");
        assert_eq!(waiting.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn a_terminal_request_with_no_command_to_show_is_allowed_only_here() {
        let permissions = Arc::new(AcpPermissions::default());

        for command in [None, Some(" ".to_owned())] {
            let mut terminal = request("s1", "Run in a terminal");

            terminal.command = command;
            terminal.local_only = true;
            terminal.terminal = true;

            let (_, waiting) = queue(&permissions, terminal);

            assert_eq!(
                permissions
                    .answer_remote("s1", "req-Run in a terminal", "allow")
                    .unwrap_err(),
                LOCAL_ONLY
            );
            permissions
                .answer_remote("s1", "req-Run in a terminal", "reject")
                .unwrap();
            assert_eq!(waiting.join().unwrap(), selected("reject"));
        }
    }

    #[test]
    fn a_remote_allow_of_a_request_that_was_cut_is_refused_but_a_decline_is_not() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut partial = request("s1", "Run tests");

        partial.details_complete = false;

        let (_, waiting) = queue(&permissions, partial);

        assert_eq!(
            permissions
                .answer_remote("s1", "req-Run tests", "allow")
                .unwrap_err(),
            DETAILS_INCOMPLETE
        );
        assert_eq!(permissions.view().len(), 1);
        permissions
            .answer_remote("s1", "req-Run tests", "reject")
            .unwrap();
        assert_eq!(waiting.join().unwrap(), selected("reject"));
    }

    #[test]
    fn a_command_or_target_cut_by_the_core_makes_the_request_incomplete() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut long_command = request("s1", "a");

        long_command.command = Some("x".repeat(MAX_TEXT * 4 + 1));

        let mut long_target = request("s1", "b");

        long_target.target = Some("y".repeat(MAX_TEXT + 1));

        let (_, first) = queue(&permissions, long_command);
        let (_, second) = queue(&permissions, long_target);

        assert!(permissions
            .view()
            .iter()
            .all(|pending| !pending.details_complete && !pending.batchable));
        permissions.cancel_session("s1");
        first.join().unwrap();
        second.join().unwrap();
    }

    #[test]
    fn a_request_with_hidden_characters_is_never_part_of_a_batch() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut hidden = request("s1", "a");

        hidden.command = Some("ls \u{202e}evil".into());

        let (_, first) = queue(&permissions, hidden);
        let (_, second) = queue(&permissions, request("s1", "b"));
        let view = permissions.view();

        assert!(!view[0].batchable && view[0].hides_text);
        assert!(view[1].batchable && !view[1].hides_text);
        assert!(permissions.answer_batch(&[view[0].id, view[1].id]).is_err());
        permissions.cancel_session("s1");
        first.join().unwrap();
        second.join().unwrap();
    }

    #[test]
    fn the_name_of_an_option_with_a_hidden_character_keeps_its_request_out_of_a_batch() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut hidden = request("s1", "a");

        hidden.options = vec![option("allow", ALLOW_ONCE)];
        hidden.options[0].name = "Yes, only this \u{202e}one".into();

        let (_, first) = queue(&permissions, hidden);
        let (_, second) = queue(&permissions, request("s1", "b"));
        let view = permissions.view();

        assert!(!view[0].batchable && view[0].hides_text);
        assert!(view[1].batchable && !view[1].hides_text);
        assert!(permissions.answer_batch(&[view[0].id, view[1].id]).is_err());
        permissions.cancel_session("s1");
        first.join().unwrap();
        second.join().unwrap();
    }

    #[test]
    fn a_remote_answer_never_picks_an_always_option_or_one_the_agent_did_not_offer() {
        let permissions = Arc::new(AcpPermissions::default());
        let (_, waiting) = queue(&permissions, request("s1", "Run tests"));

        assert!(permissions
            .answer_remote("s1", "req-Run tests", "always")
            .unwrap_err()
            .contains("Always allow"));
        assert!(permissions
            .answer_remote("s1", "req-Run tests", "invented")
            .is_err());
        // Refused answers leave the request waiting.
        assert_eq!(permissions.view().len(), 1);
        permissions.cancel_session("s1");
        waiting.join().unwrap();
    }

    #[test]
    fn a_second_request_later_in_the_same_session_still_waits_for_an_answer() {
        let permissions = Arc::new(AcpPermissions::default());
        let (first, one) = queue(&permissions, request("s1", "first"));

        permissions.answer(first, "allow").unwrap();
        assert_eq!(one.join().unwrap(), selected("allow"));

        let (second, two) = queue(&permissions, request("s1", "second"));

        assert_eq!(permissions.view()[0].tool, "second");
        permissions.decline(second).unwrap();
        assert_eq!(two.join().unwrap(), selected("reject"));
    }

    #[test]
    fn approve_all_answers_exactly_the_requests_named_each_with_its_own_option() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut other_option = request("s1", "second");
        other_option.options = vec![
            option("yes-this-one", ALLOW_ONCE),
            option("always-2", "allow_always"),
        ];
        let (a, first) = queue(&permissions, request("s1", "first"));
        let (b, second) = queue(&permissions, other_option);

        // The bar showed a and b. A third request arrives afterwards.
        let (c, third) = queue(&permissions, request("s1", "third"));
        let done = permissions.answer_batch(&[a, b]).unwrap();

        assert_eq!(done.len(), 2);
        assert!(done.iter().all(|answer| answer.decision == "once"));
        assert_eq!(first.join().unwrap(), selected("allow"));
        assert_eq!(second.join().unwrap(), selected("yes-this-one"));

        // The late one was not answered and prompts on its own.
        let view = permissions.view();

        assert_eq!(view.len(), 1);
        assert_eq!(view[0].id, c);

        permissions.answer(c, "allow").unwrap();
        assert_eq!(third.join().unwrap(), selected("allow"));
    }

    #[test]
    fn approve_all_remembers_nothing() {
        let permissions = Arc::new(AcpPermissions::default());
        let (a, first) = queue(&permissions, request("s1", "first"));

        permissions.answer_batch(&[a]).unwrap();
        first.join().unwrap();

        // The same tool asked again waits for a person again.
        let (_, again) = queue(&permissions, request("s1", "first"));

        assert_eq!(permissions.view().len(), 1);
        permissions.cancel_session("s1");
        assert_eq!(again.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn approve_all_is_refused_whole_when_one_request_cannot_be_batched() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut partial = request("s1", "partial");
        partial.details_complete = false;
        let mut reject_only = request("s1", "reject only");
        reject_only.options = vec![option("reject", REJECT_ONCE)];
        let (a, first) = queue(&permissions, request("s1", "ok"));
        let (b, second) = queue(&permissions, partial);
        let (c, third) = queue(&permissions, reject_only);
        let (d, fourth) = queue(&permissions, request("s2", "other session"));

        assert!(!permissions.view()[1].batchable);
        assert!(!permissions.view()[2].batchable);

        for ids in [vec![a, b], vec![a, c], vec![a, d], vec![], vec![0; 51]] {
            assert!(permissions.answer_batch(&ids).is_err(), "{ids:?}");
        }

        // None was answered by the refused attempts.
        assert_eq!(permissions.view().len(), 4);

        permissions.cancel_session("s1");
        permissions.cancel_session("s2");
        for waiting in [first, second, third, fourth] {
            assert_eq!(waiting.join().unwrap(), Outcome::Cancelled);
        }
    }

    #[test]
    fn a_request_the_agent_withdrew_cannot_be_answered_from_anywhere() {
        let permissions = Arc::new(AcpPermissions::default());
        let named = |id: &str| PermissionRequest {
            request_id: id.into(),
            ..request("s1", id)
        };
        let (id, withdrawn) = queue(&permissions, named("r1"));
        let (_, kept) = queue(&permissions, named("r2"));

        assert!(!permissions.cancel_request("s2", "r1"));
        assert!(!permissions.cancel_request("s1", ""));
        assert!(permissions.cancel_request("s1", "r1"));
        assert!(!permissions.cancel_request("s1", "r1"));
        assert_eq!(withdrawn.join().unwrap(), Outcome::Cancelled);
        assert!(permissions.answer(id, "allow").is_err());
        assert_eq!(
            permissions.answer_remote("s1", "r1", "allow"),
            Err(ALREADY_ANSWERED.to_string())
        );
        assert_eq!(permissions.view().len(), 1);
        permissions.decline_remote("s1", "r2").unwrap();
        assert_eq!(kept.join().unwrap(), selected("reject"));
    }

    #[test]
    fn approve_all_skips_a_request_answered_meanwhile() {
        let permissions = Arc::new(AcpPermissions::default());
        let (a, first) = queue(&permissions, request("s1", "first"));
        let (b, second) = queue(&permissions, request("s1", "second"));

        permissions.decline(a).unwrap();

        let done = permissions.answer_batch(&[a, b]).unwrap();

        assert_eq!(done.len(), 1);
        assert_eq!(first.join().unwrap(), selected("reject"));
        assert_eq!(second.join().unwrap(), selected("allow"));
    }

    #[test]
    fn a_request_nobody_answers_in_time_expires_and_leaves_the_queue() {
        let permissions = AcpPermissions::default();
        let waiting = permissions.enqueue(request("s1", "npm test")).unwrap();

        assert_eq!(
            permissions.wait_at_most(waiting, Duration::from_millis(20)),
            Outcome::Expired
        );
        assert!(permissions.view().is_empty());
        assert_eq!(
            serde_json::to_string(&Outcome::Expired).unwrap(),
            r#"{"outcome":"expired"}"#
        );
    }

    #[test]
    fn a_cancelled_session_answers_its_requests_cancelled_and_leaves_the_others() {
        let permissions = Arc::new(AcpPermissions::default());
        let (_, mine) = queue(&permissions, request("s1", "mine"));
        let (_, theirs) = queue(&permissions, request("s2", "theirs"));

        assert_eq!(permissions.cancel_session("s1"), 1);
        assert_eq!(mine.join().unwrap(), Outcome::Cancelled);
        assert_eq!(permissions.view().len(), 1);
        assert_eq!(permissions.view()[0].session_id, "s2");
        permissions.cancel_session("s2");
        theirs.join().unwrap();
    }

    #[test]
    fn closing_the_window_declines_everything_waiting() {
        let permissions = Arc::new(AcpPermissions::default());
        let (_, one) = queue(&permissions, request("s1", "one"));
        let (_, two) = queue(&permissions, request("s2", "two"));

        assert_eq!(permissions.decline_all().len(), 2);
        assert_eq!(one.join().unwrap(), selected("reject"));
        assert_eq!(two.join().unwrap(), selected("reject"));
        assert!(permissions.view().is_empty());
    }

    #[test]
    fn long_details_are_cut_and_can_no_longer_be_batched() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut long = request("s1", "long");
        long.details = "x".repeat(MAX_DETAILS + 1);
        let (_, waiting) = queue(&permissions, long);
        let view = permissions.view();

        assert_eq!(view[0].details.len(), MAX_DETAILS);
        assert!(!view[0].details_complete && !view[0].batchable);
        permissions.cancel_session("s1");
        waiting.join().unwrap();
    }

    #[test]
    fn a_session_cannot_queue_more_than_its_share_and_the_rest_make_no_noise() {
        let permissions = Arc::new(AcpPermissions::default());
        let waiting: Vec<_> = (0..MAX_WAITING_PER_SESSION)
            .map(|n| queue(&permissions, request("s1", &format!("call {n}"))))
            .collect();
        let mut noisy = false;

        // Answered at once, on this thread, with no event for the window.
        let over = permissions.ask(request("s1", "one too many"), |_| noisy = true);

        assert_eq!(over, Outcome::Cancelled);
        assert!(!noisy);
        assert_eq!(permissions.view().len(), MAX_WAITING_PER_SESSION);

        // Another session is not affected, and answering frees a place.
        let (_, other) = queue(&permissions, request("s2", "other"));

        permissions.answer(waiting[0].0, "allow").unwrap();

        let (_, again) = queue(&permissions, request("s1", "fits again"));

        permissions.cancel_session("s1");
        permissions.cancel_session("s2");
        again.join().unwrap();
        other.join().unwrap();
        for (_, handle) in waiting {
            handle.join().unwrap();
        }
    }

    #[test]
    fn two_options_with_one_id_leave_nothing_to_approve() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut clash = request("s1", "clash");
        clash.options = vec![
            option("x", ALLOW_ONCE),
            option("x", "allow_always"),
            option("reject", REJECT_ONCE),
        ];
        let (id, waiting) = queue(&permissions, clash);
        let view = permissions.view();

        assert!(view[0].options.is_empty() && !view[0].batchable);
        assert!(permissions.answer(id, "x").is_err());
        assert!(permissions.answer_batch(&[id]).is_err());

        permissions.decline(id).unwrap();
        assert_eq!(waiting.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn an_id_repeated_past_the_option_cap_still_leaves_nothing_to_approve() {
        let permissions = Arc::new(AcpPermissions::default());
        let mut clash = request("s1", "clash");

        clash.options = vec![option("x", ALLOW_ONCE)];
        clash
            .options
            .extend((0..MAX_OPTIONS).map(|n| option(&format!("filler-{n}"), "reject_always")));
        clash.options.push(option("x", "allow_always"));

        let (id, waiting) = queue(&permissions, clash);

        assert!(permissions.view()[0].options.is_empty());
        assert!(permissions.answer(id, "x").is_err());

        permissions.decline(id).unwrap();
        assert_eq!(waiting.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn a_mark_set_after_a_request_was_queued_still_keeps_it_out_of_a_batch_and_off_a_remote_allow()
    {
        let permissions = Arc::new(AcpPermissions::default());
        let (first, one) = queue(&permissions, request("s1", "one"));
        let (second, two) = queue(&permissions, request("s1", "two"));

        assert!(permissions.view().iter().all(|pending| pending.batchable));

        // A tainted send reaches the session while its requests wait. The mark changes what is batchable the first time only.
        assert!(permissions.mark_tainted("s1"));
        assert!(!permissions.mark_tainted("s1"));

        assert!(permissions.view().iter().all(|pending| !pending.batchable));
        assert!(permissions.answer_batch(&[first, second]).is_err());
        assert_eq!(
            permissions
                .answer_remote("s1", "req-one", "allow")
                .unwrap_err(),
            LOCAL_ONLY
        );
        assert!(permissions.answer_remote("s1", "req-one", "reject").is_ok());

        permissions.cancel_session("s1");
        assert_eq!(one.join().unwrap(), selected("reject"));
        assert_eq!(two.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn a_full_list_of_marks_counts_every_session_as_tainted() {
        let permissions = Arc::new(AcpPermissions::default());

        for number in 0..MAX_MARKED_SESSIONS {
            permissions.mark_tainted(&format!("t{number}"));
        }

        let (_, waiting) = queue(&permissions, request("never-marked", "x"));

        assert!(permissions.view()[0].batchable);

        permissions.mark_tainted("one-too-many");

        assert!(!permissions.view()[0].batchable);

        permissions.cancel_session("never-marked");
        waiting.join().unwrap();
    }

    #[test]
    fn the_outcome_has_the_shape_the_protocol_wants() {
        assert_eq!(
            serde_json::to_string(&selected("allow")).unwrap(),
            r#"{"outcome":"selected","optionId":"allow"}"#
        );
        assert_eq!(
            serde_json::to_string(&Outcome::Cancelled).unwrap(),
            r#"{"outcome":"cancelled"}"#
        );
    }

    fn plan_request(plan: Option<String>) -> PermissionRequest {
        PermissionRequest {
            command: None,
            plan,
            tool_kind: SWITCH_MODE.into(),
            ..request("s", "Ready to code?")
        }
    }

    #[test]
    fn a_plan_is_shown_whole_and_allowed_alone() {
        let permissions = AcpPermissions::default();
        let plan = "p".repeat(100 * 1024);
        let _first = permissions
            .enqueue(plan_request(Some(plan.clone())))
            .unwrap_or_else(|_| panic!("queued"));
        let view = permissions.view();

        assert_eq!(view[0].plan.as_deref(), Some(plan.as_str()));
        assert!(view[0].details_complete && !view[0].batchable);
        assert_eq!(view[0].options.len(), 1);
        assert!(permissions
            .answer_remote("s", "req-Ready to code?", "allow")
            .is_ok());
    }

    #[test]
    fn a_plan_that_was_cut_is_allowed_nowhere() {
        let permissions = AcpPermissions::default();
        let _waiting = permissions
            .enqueue(plan_request(Some("p".repeat(MAX_PLAN + 1))))
            .unwrap_or_else(|_| panic!("queued"));
        let view = permissions.view();

        assert!(!view[0].details_complete && view[0].options.is_empty());
        assert_eq!(
            permissions.answer(view[0].id, "allow").unwrap_err(),
            DETAILS_INCOMPLETE
        );
        assert_eq!(
            permissions
                .answer_remote("s", "req-Ready to code?", "allow")
                .unwrap_err(),
            DETAILS_INCOMPLETE
        );
        assert!(permissions.decline(view[0].id).is_ok());
    }

    #[test]
    fn a_plan_that_did_not_come_is_allowed_only_in_the_window_which_shows_the_details() {
        let permissions = AcpPermissions::default();
        let _waiting = permissions
            .enqueue(plan_request(None))
            .unwrap_or_else(|_| panic!("queued"));

        assert_eq!(
            permissions
                .answer_remote("s", "req-Ready to code?", "allow")
                .unwrap_err(),
            DETAILS_INCOMPLETE
        );
        assert!(permissions
            .answer(permissions.view()[0].id, "allow")
            .is_ok());
    }
}
