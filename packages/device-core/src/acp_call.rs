//! Commands the backend sends to a coding agent on this computer: `acp_start`, `acp_send`, `acp_cancel`,
//! `acp_permission_answer`, `acp_set_config` and `acp_clone` (acp-agent-host.md §4.1).
//!
//! They are signed device calls like any other, but they are not device tools: nothing runs here. Rust checks the
//! signature, the device and the expiry, decides whether the command may be carried out at all (a start needs an
//! (agent, folder) pair the user approved in the local window), and hands it to the main process, which does the
//! work. The result it signs says only `accepted` or `refused: <reason>`; turn output never travels in it.
//!
//! The steps are separate so the main process can write its receipt in between, which a single `execute` could not:
//!
//! 1. [`DeviceState::acp_prepare`]: verify, check the command, return it. Nothing is recorded.
//! 2. The main process writes a receipt for the call id, then acts on the command.
//! 3. [`DeviceState::acp_sign`]: sign `accepted` or the refusal.
//!
//! **No nonce is spent here.** A claimed call that is not completed in time goes back to the queue under the same
//! envelope, so a nonce spent at step 1 would refuse the redelivery and the command would never run. Replay is
//! stopped by the receipt log instead: keyed by the signed call id, written before the command is acted on and kept
//! until the envelope expires, it makes a second delivery an acknowledgement, not a second run.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{json, Value};

use crate::acp_usage::UsageView;
use crate::acp_worktree::{consent_for_id, start_worktree, StartWorktree};
use crate::engine::{now_ms, usable_pairing, DeviceState, Outcome};
use crate::envelope::{self, CallEnvelope, CallOrigin, Domain, OriginKind, Signed};
use crate::store::Host;
use crate::unattended::clock::Clock;
use crate::unattended::OriginPlace;

/// Ids the backend mints (session, turn, thread, request) and the agent's own option ids.
pub(crate) const ID_MAX: usize = 128;
/// The longest prompt one command carries. The backend caps a call's whole input at 32 KiB; this is the same
/// limit on the prompt alone, in characters, with room to spare for the rest of the input.
const TEXT_MAX: usize = 32 * 1024;
/// The longest block of account guidance one `acp_send` carries, in UTF-8 bytes. The backend keeps the same number
/// (`HOST_CONTEXT_MAX_BYTES` in `backend/lunora/acp/lib/constants.ts`) and cuts at an entry boundary before it sends.
pub const HOST_CONTEXT_MAX_BYTES: usize = 64 * 1024;
/// The fixed reason of a context that arrives while the person has not switched it on. The backend matches it, so
/// it is a token, not a sentence.
pub const CONTEXT_OFF: &str = "context_off";
/// The fixed reasons a call that nobody typed is refused with, those of an API key's first. The backend matches them, so they are tokens, not sentences.
pub const KEY_STARTS_OFF: &str = "key_starts_off";
pub const KEY_STARTS_NOT_HERE: &str = "key_starts_not_here";
/// The prompt could not be noted in [`crate::origin_sessions`], so a later start of its session would not know of it.
pub const NOT_RECORDED: &str = "not_recorded";
/// The agent had the prompt of this call already, before the app stopped: it is not given again.
pub const ALREADY_SENT: &str = "already_sent";
/// `acp_start` offers at most this many pairs in the manifest.
pub const MAX_OFFERS: usize = 50;

const TOOLS: [&str; 17] = [
    "acp_answer",
    "acp_auth_start",
    "acp_auth_status",
    "acp_auth_step",
    "acp_cancel",
    "acp_clone",
    "acp_commit",
    "acp_handoff",
    "acp_move",
    "acp_permission_answer",
    "acp_restore",
    "acp_retire",
    "acp_send",
    "acp_set_config",
    "acp_start",
    "acp_usage_read",
    "acp_usage_stop",
];

/// Whether a call's tool name is a coding-agent command rather than a device tool.
pub fn is_acp_tool(tool: &str) -> bool {
    tool.starts_with("acp_")
}

/// What the main process does once the call has its receipt. Everything in it was signed by the backend, except
/// `folder_path`, which comes from the user's own approval and never leaves this computer.
/// The worktree a commit runs in: its id and its canonical path, from the core's registry.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct CommitWorktree {
    pub id: String,
    pub path: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
pub enum AcpCommand {
    /// Starts a sign-in with a method the agent says sends a link ([`crate::acp_auth::REMOTE_METHOD_IDS`]). The agent and the method are
    /// ids; the launch is the core's own spawn plan.
    AuthStart {
        agent_key: String,
        method_id: String,
    },
    /// Asks what the agent says about its account and how it can sign in.
    AuthStatus { agent_key: String },
    /// Waits for, cancels or signs out: `attempt_id` names the attempt a wait or cancel is for, `seen` the revision the caller already has.
    AuthStep {
        action: AuthAction,
        agent_key: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        attempt_id: Option<String>,
        seen: u32,
    },
    Cancel {
        /// Keep the prompts queued behind the turn (a worker's stop, whose later messages are other runs). Absent or
        /// anything but `true` drops them, as a person's Stop does.
        keep_queue: bool,
        session_id: String,
        turn_id: String,
    },
    /// Clones a repository into a NEW folder inside a folder the person shared. `folder_path` comes from that
    /// approval; `directory` and `url` come from [`crate::acp_clone::parse`], never from the call's own words.
    Clone {
        directory: String,
        folder_id: String,
        folder_label: String,
        folder_path: String,
        url: String,
    },
    /// Commits the changes of one chat in a repository inside a folder the person shared, and pushes the branch. `folder_path`
    /// comes from that approval; `message` was checked by [`crate::acp_commit::message`]. Which branch, which files and where
    /// it is pushed are judged by the desktop from the repository, never from the call.
    Commit {
        folder_id: String,
        folder_label: String,
        folder_path: String,
        message: String,
        /// The files the chat changed, as relative paths ([`crate::acp_commit::paths`]); the desktop stages these and nothing else.
        paths: Vec<String>,
        /// The plan this commit is one of ([`Self::CommitPlan`]): the desktop makes it only while the files are as that plan found them.
        #[serde(skip_serializing_if = "Option::is_none")]
        plan_token: Option<String>,
        /// The thread's worktree, when the call named one and the core found it registered with its folder's switch on
        /// ([`crate::acp_worktree::consent_for_id`]). The commit then runs there, never in `folder_path`, which is only the
        /// repository that worktree belongs to.
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree: Option<CommitWorktree>,
    },
    /// Reads how the chat's files stand, for several commits made from them one by one: the desktop runs the checks of a commit,
    /// keeps what it found and answers a token and one state for each of `paths`. Commits and pushes nothing.
    CommitPlan {
        folder_id: String,
        folder_label: String,
        folder_path: String,
        paths: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree: Option<CommitWorktree>,
    },
    /// Plans, captures or deletes the branch that carries an open session's uncommitted work to another computer (`acp_handoff.rs`). The folder and
    /// the worktree come from the core's own record of the session (a delete's folder from the approval); the call names ids, a token and hashes.
    Handoff {
        folder_id: String,
        folder_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        handoff_id: Option<String>,
        mode: crate::acp_handoff::HandoffMode,
        repo_key: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        seal: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree: Option<CommitWorktree>,
    },
    /// Moves the uncommitted work of an open session into a new worktree of its approved folder. Everything comes from the core's own record of
    /// the session and from the approval (`agent_key`, `folder_*`), or is an id: a plan names the session, an apply also the plan's token and the
    /// worktree's id and branch prefix. No path comes in with the call (`acp_move.rs`).
    Move {
        agent_key: String,
        folder_id: String,
        folder_label: String,
        folder_path: String,
        mode: crate::acp_move::MoveMode,
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree: Option<crate::acp_move::MoveWorktree>,
    },
    PermissionAnswer {
        option_id: String,
        request_id: String,
        session_id: String,
    },
    /// The person's answer to a form question, typed in the web or the phone. Checked against the question's own
    /// fields when it is taken ([`crate::acp_question`]); here only its shape and size are bounded.
    QuestionAnswer {
        answers: Vec<crate::acp_question::Answer>,
        request_id: String,
        session_id: String,
    },
    /// The person's "decline" to a form question.
    QuestionDecline {
        request_id: String,
        session_id: String,
    },
    /// Says no to a request with the outcome the window's own "no" gives. It names no option, so it can never select
    /// an allow (the agent's reject-once option, or a cancel when it offered none).
    PermissionDecline {
        request_id: String,
        session_id: String,
    },
    /// Puts the files of one folder back to a recorded state. Everything comes from the approval and from ids:
    /// `folder_path` (and the worktree) from the person's approval of a folder whose checkpoints switch is on,
    /// `checkpoint_id` of the shape the desktop mints, `plan_token` and `selected` (indexes of the plan's rows, never
    /// paths) only for an apply. The files to change are the computer's own, found by diffing recorded states. `block`
    /// is the fingerprint of one block of the checkpoint turn's diff, to undo it, or with `redo` to put it back.
    Restore {
        #[serde(skip_serializing_if = "Option::is_none")]
        block: Option<String>,
        checkpoint_id: String,
        dry_run: bool,
        folder_id: String,
        folder_label: String,
        folder_path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        plan_token: Option<String>,
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        redo: bool,
        selected: Vec<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree: Option<CommitWorktree>,
    },
    /// Ends the agent of one chat of a run, commits what its worktree holds to the worktree's branch and removes it (`acp_retire.rs`). Ids only: the desktop
    /// finds the folder and the branch in the core's own list, and asks the core again before each step.
    Retire {
        folder_id: String,
        kept_thread_id: String,
        run_id: String,
        thread_id: String,
        worktree_id: String,
    },
    Send {
        /// The text holds words the person did not write (`text`, or `context`): the agent is to take it as it is written, so a name in it
        /// calls no command, no agent and no file (`apps/desktop/src/acp/as-written.ts`).
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        as_written: bool,
        /// Account guidance the backend sends beside the person's prompt, validated here and framed by the desktop.
        /// Never part of `text`, so the saved prompt stays what the person typed.
        #[serde(skip_serializing_if = "Option::is_none")]
        context: Option<String>,
        /// The person goes on with work that came from a prompt nobody typed: the agent is to ask them about what it does, as it was for that prompt
        /// (`apps/desktop/src/acp/origin-guard.ts`).
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        hold_to_asking: bool,
        /// The prompt brings words an API key wrote, under the person's name (their resend, their "Continue", a handoff of the chat): an agent that takes none of a
        /// key's takes none of this either, and only the computer knows which agent it is (`apps/desktop/src/acp/origin-guard.ts`).
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        key_words: bool,
        /// The text is the app's own "Continue" and names nothing: it is taken as the prompt before it was, so the agent is not started again for it.
        /// Never with `as_written`, which wins.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        keep_standing: bool,
        session_id: String,
        /// The running turn this send adds to (protocol 15): the words are a steer, applied at that turn's next safe point, and
        /// `turn_id` names the send itself, which owns no turn of its own. Absent: an ordinary prompt.
        #[serde(skip_serializing_if = "Option::is_none")]
        steer_turn_id: Option<String>,
        /// Protocol 16: the backend understands the steer event, so the desktop reports what became of the words (the `steer` and
        /// `steer_outcome` events) and leaves them out of the turn's text. Only ever set with `steer_turn_id`.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        steer_report: bool,
        text: String,
        turn_id: String,
    },
    /// Changes one of the agent's options, or (with no `option_id`) a mode of its legacy mode state. The value is
    /// checked against what the agent itself offered by whoever acts on this; nothing here says what is offered.
    SetConfig {
        #[serde(skip_serializing_if = "Option::is_none")]
        option_id: Option<String>,
        session_id: String,
        value_id: String,
    },
    Start {
        agent_key: String,
        agent_label: String,
        /// The session opens in the mode in which its agent asks the person, or not at all (protocol 26): an agent asked for it, not the person.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        asks: bool,
        folder_id: String,
        folder_label: String,
        folder_path: String,
        /// The agent's own id of a session to fork into this new one (a fork of a host thread). The host forks it only
        /// when the agent said it can, and the source session is left as it was. Like `native_session_id`, it is the
        /// backend's record of this same agent, folder and computer, and never widens what the pair is approved for.
        #[serde(skip_serializing_if = "Option::is_none")]
        fork_session_id: Option<String>,
        /// The model the session must be on before its first prompt leaves (protocol 19). Whether the agent offers it is judged by the host, against
        /// what the agent itself reports once it is open.
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<StartModel>,
        /// The agent's own id of a saved session to load instead of opening a new one (harness switch S4). The
        /// host loads it only when the agent said it can; it is the backend's record of this same agent, folder and
        /// computer, and it never widens what the pair is approved for.
        #[serde(skip_serializing_if = "Option::is_none")]
        native_session_id: Option<String>,
        /// The session to load is the one Neore itself had open in this chat when the app stopped (protocol 17). Read here alone, for the mark
        /// [`DeviceState::acp_prepare`] sets.
        #[serde(skip_serializing)]
        resumed: bool,
        session_id: String,
        thread_id: String,
        /// The thread's own worktree, when the start asks for one ([`start_worktree`]). Set, the session works in that
        /// worktree and nowhere else: `folder_path` is the approved folder it belongs to, never where the agent runs.
        #[serde(skip_serializing_if = "Option::is_none")]
        worktree: Option<StartWorktree>,
    },
    /// Reads what the agents on this computer use, for a page on another device of the person ([`crate::acp_usage`]).
    UsageRead { view: UsageView },
    /// Ends the agent of a session, or what an ended one left running; without a session, what all ended ones left.
    UsageStop {
        force: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
    },
}

/// One value of one of the agent's own options, by the ids the agent gave them.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartModel {
    pub option_id: String,
    pub value_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthAction {
    Cancel,
    SignOut,
    Wait,
}

/// An agent's own session ids are longer than the ids the backend mints.
const NATIVE_ID_MAX: usize = 256;

/// The outcome of step 1. Exactly one of `command` and `refusal` is set.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPrepared {
    pub call_id: String,
    pub command: Option<AcpCommand>,
    /// The device the call was made for: this computer's, or one of its servers'. Whoever acts on the command needs it
    /// to know where the agent runs.
    pub device_id: String,
    pub expires_at: u64,
    /// The guidance epoch when the call was prepared: dispatching a command that carries guidance under another is refused.
    pub guidance_epoch: u64,
    /// What made the call; left out for a call of the person's. Whoever acts on the command asks
    /// [`DeviceState::origin_refusal`] again right before the agent gets the prompt.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<CallOrigin>,
    pub refusal: Option<String>,
    /// The server's name when the command is for a server.
    pub server: Option<String>,
    /// What the backend signed as untrusted content the call carries (`taintedBy`); left out when there is none, so
    /// an untainted call prepares exactly as before. The core has already marked the call's session by it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tainted_by: Vec<String>,
}

/// A running session a prompt nobody typed is about to reach.
pub struct OriginSession<'a> {
    pub agent_key: &'a str,
    /// What the agent called itself in its handshake.
    pub agent_name: &'a str,
    /// The agent's process has had no prompt before this one, and its session was opened anew: none was loaded, forked or handed over.
    pub is_first: bool,
    /// The id of the call that brought the prompt.
    pub call_id: &'a str,
    /// The folder it runs in, as the desktop started it.
    pub folder: &'a str,
    /// The agent's own id of it.
    pub native_session_id: &'a str,
    pub session_id: &'a str,
}

/// Whose secret verifies and signs a call: this computer's pairing, or a server's own.
pub(crate) struct Signer {
    pub(crate) device_id: String,
    host: Option<Host>,
    pub(crate) secret: String,
}

/// An agent's own session id under `key`: absent (or null) is `None`, anything but a string of 1 to
/// [`NATIVE_ID_MAX`] bytes is an error.
fn native_id_of(input: &Value, key: &str) -> Result<Option<String>, ()> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) if (1..=NATIVE_ID_MAX).contains(&id.len()) => Ok(Some(id.clone())),
        Some(_) => Err(()),
    }
}

pub(crate) fn id_of(input: &Value, key: &str) -> Option<String> {
    input
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| (1..=ID_MAX).contains(&value.len()))
        .map(str::to_owned)
}

/// `acp_answer`: `accept` with `answers`, or `decline` with none. Nothing else is a command. The answers are parsed into
/// their closed shape and bounded here (at most one per possible field, a text at most the longest answer, choice indexes
/// at most the most choices); what they may say is judged against the question when it is taken. No reason repeats a value.
fn question_answer_command(input: &Value) -> Result<AcpCommand, String> {
    use crate::acp_question::{
        Answer, AnswerValue, MAX_CHOICES, MAX_FIELDS, MAX_TEXT_ANSWER_CHARS,
    };

    let (Some(session_id), Some(request_id)) =
        (id_of(input, "sessionId"), id_of(input, "requestId"))
    else {
        return refusal("an answer names a session and a request");
    };

    match input.get("action").and_then(Value::as_str) {
        Some("decline") if input.get("answers").is_none() => Ok(AcpCommand::QuestionDecline {
            request_id,
            session_id,
        }),
        Some("decline") => refusal("a decline carries no answers"),
        Some("accept") => {
            let answers = input
                .get("answers")
                .filter(|answers| {
                    answers
                        .as_array()
                        .is_some_and(|list| list.len() <= MAX_FIELDS)
                })
                .and_then(|answers| serde_json::from_value::<Vec<Answer>>(answers.clone()).ok());
            let Some(answers) = answers else {
                return refusal("the answers are not a short list of id and value");
            };
            let fits = answers.iter().all(|answer| match &answer.value {
                AnswerValue::Text(text) => text.chars().count() <= MAX_TEXT_ANSWER_CHARS,
                AnswerValue::Picks(picks) => picks.len() <= MAX_CHOICES,
                AnswerValue::Number(number) => number.is_finite(),
                AnswerValue::Bool(_) => true,
            }) && answers.iter().all(|answer| answer.id.len() <= 3);

            if fits {
                Ok(AcpCommand::QuestionAnswer {
                    answers,
                    request_id,
                    session_id,
                })
            } else {
                refusal("an answer is too long")
            }
        }
        _ => refusal("an answer is accept or decline"),
    }
}

/// A refusal reason is a short phrase for the thread to show; it carries nothing the command held.
pub(crate) fn refusal(reason: &str) -> Result<AcpCommand, String> {
    Err(reason.to_owned())
}

impl DeviceState {
    /// The device a signed payload names, if it is one of this computer's servers, else the pairing: only picks the secret to
    /// verify with, and nothing in the payload is trusted until that secret has verified it.
    pub(crate) fn signer_for(&self, signed: &Signed) -> Result<Signer, String> {
        if let Some(host) = self.server_named_by(&signed.payload) {
            if host.secret.is_empty() {
                return Err(
                    "the server's secret is unavailable: the keychain could not be read".into(),
                );
            }

            return Ok(Signer {
                device_id: host.device_id.clone(),
                secret: host.secret.clone(),
                host: Some(host),
            });
        }

        let pairing = usable_pairing(&self.settings())?;

        Ok(Signer {
            device_id: pairing.device_id,
            host: None,
            secret: pairing.secret,
        })
    }

    fn verified_acp_call(&self, signed: &Signed) -> Result<(CallEnvelope, Signer), String> {
        let signer = self.signer_for(signed)?;
        let call =
            envelope::verify_call_unrecorded(&signer.secret, &signer.device_id, signed, now_ms())?;

        if !TOOLS.contains(&call.tool.as_str()) {
            return Err("that is not a coding-agent command".into());
        }

        Ok((call, signer))
    }

    /// Step 1: checks the call and the command in it. A command Rust will not allow comes back as `refusal`, to be
    /// signed by step 3; a call that is not valid at all (signature, device, expiry) is an `Err` and gets no result.
    pub fn acp_prepare(&self, signed: &Signed) -> Result<AcpPrepared, String> {
        // Before the pairing is read: a pairing that lands while the call is judged voids what it announces.
        let sessions_generation = self.acp_sessions.generation();
        let (call, signer) = self.verified_acp_call(signed)?;
        // Read before the command is judged: a switch that changes meanwhile leaves the call with the older epoch, which fails safe.
        // The epoch is that of the target the call is for, this computer or the server it names.
        let guidance_epoch =
            self.guidance_epoch(signer.host.as_ref().map(|host| host.device_id.as_str()));
        let (command, refusal) = match self
            .judge_origin(&call, signer.host.as_ref())
            .and_then(|()| self.acp_command(&call, signer.host.as_ref()))
        {
            Ok(command) => (Some(command), None),
            Err(reason) => (None, Some(reason)),
        };

        // The session is marked here, from the call the core itself verified, so no later step can lose it: every
        // delivery of a call is prepared first (a redelivery of an accepted send, a held send replayed after a
        // restart, a start), and a session that has been marked stays so. Any signed taint counts, as for a device
        // tool call: the list is the backend's, and an unknown source is no reason to trust the content.
        //
        // A start that loads a saved agent session (`native_session_id`) or forks one (`fork_session_id`) brings back
        // context this process never saw: the marks live in memory only, so after a restart nothing here can say what
        // that session was given. It is marked whatever the call signs, the fail-safe for a restored session. One the backend
        // signs as `resumed` is the chat's own session, opened again: the backend kept what it was given and
        // signs that as the taint, so without one it is marked as resumed only.
        //
        // What an API key sent marks its session too, but not here: the prompt may still be refused, and one the agent never got marks nothing
        // ([`Self::origin_prompt_leaves`]). A saved session one did reach is known from this computer's own record, whatever the backend signs of it.
        let now = now_ms();
        let is_tainted = !call.tainted_by.is_empty()
            || matches!(&command, Some(AcpCommand::Start { fork_session_id, native_session_id, .. })
                if [fork_session_id, native_session_id].into_iter().flatten().any(|id| self.origin_sessions.was_prompted(id, now)));
        let marked = match &command {
            Some(AcpCommand::Send { session_id, .. }) if is_tainted => {
                self.acp_permissions.mark_tainted(session_id)
            }
            Some(AcpCommand::Start {
                resumed: true,
                session_id,
                ..
            }) if !is_tainted => {
                self.acp_permissions.mark_resumed(session_id);

                false
            }
            Some(AcpCommand::Start {
                fork_session_id,
                native_session_id,
                session_id,
                ..
            }) if is_tainted || fork_session_id.is_some() || native_session_id.is_some() => {
                self.acp_permissions.mark_tainted(session_id)
            }
            _ => false,
        };

        // A start for this computer announces its session, bound to the ids the core read from the signed call. It is
        // open only once the desktop reports the agent started (`acp_session_opened`). A server's sessions are not
        // tracked: they run on another machine, and nothing here answers for them.
        if let (
            Some(AcpCommand::Start {
                agent_key,
                folder_id,
                session_id,
                worktree,
                ..
            }),
            None,
        ) = (&command, signer.host.as_ref())
        {
            self.acp_sessions.expect(
                sessions_generation,
                session_id,
                crate::acp_sessions::SessionIdentity {
                    agent_key: agent_key.clone(),
                    device_id: signer.device_id.clone(),
                    folder_id: folder_id.clone(),
                    worktree_id: worktree.as_ref().map(|worktree| worktree.id.clone()),
                },
            );
        }

        if signer.host.is_none() {
            self.unattended_announced(&call.call_id, command.as_ref(), call.origin.as_ref());
        }

        // A request already waiting that could be approved with others no longer can: the window reads the list again,
        // or its "Approve all" would stay drawn for ids the core now refuses.
        if marked {
            self.emit(crate::engine::Event::AcpPermissionsChanged);
        }

        Ok(AcpPrepared {
            call_id: call.call_id,
            command,
            device_id: signer.device_id,
            expires_at: call.expires_at,
            guidance_epoch,
            origin: call.origin,
            refusal,
            server: signer.host.map(|host| host.name),
            tainted_by: call.tainted_by,
        })
    }

    /// Notes what a verified call says of a session a run began: that it did, and which message was the first to come for it (`unattended/grants.rs`).
    fn unattended_announced(
        &self,
        call_id: &str,
        command: Option<&AcpCommand>,
        origin: Option<&CallOrigin>,
    ) {
        match command {
            Some(AcpCommand::Start {
                fork_session_id,
                native_session_id,
                resumed,
                session_id,
                ..
            }) => {
                let is_new = fork_session_id.is_none() && native_session_id.is_none() && !resumed;
                let run = origin
                    .filter(|origin| {
                        is_new && origin.kind == OriginKind::Unattended && origin.starts_chat
                    })
                    .map(|origin| (call_id, origin.switch_id.as_str()));
                let is_open = self.acp_sessions.get(session_id).is_some();

                self.unattended_grants.announced(session_id, run, is_open);
            }
            Some(AcpCommand::Send { session_id, .. }) => {
                self.unattended_grants.prompt_came(session_id, call_id);
            }
            _ => {}
        }
    }

    /// The last thing before the agent gets a prompt nobody typed. Under the save lock, so no switch-off falls in between: the switch is still the one the call was
    /// signed under, the prompt is noted on disk by the agent's own id of the session, and the running session is marked, so each of its requests is
    /// answered in this computer's window from here on. Answers why the prompt must stay, or `None` when it may leave.
    pub fn origin_prompt_leaves(
        &self,
        session: &OriginSession,
        origin: &CallOrigin,
    ) -> Option<&'static str> {
        let OriginSession {
            agent_key,
            call_id,
            folder,
            native_session_id,
            session_id,
            ..
        } = session;
        let at = OriginPlace::of_session(origin, agent_key, folder);
        let held = self.save_lock.lock().unwrap();

        if self.was_sent(call_id, origin) {
            return Some(ALREADY_SENT);
        }

        if let Some(reason) = self.origin_refusal(call_id, origin, &at) {
            return Some(reason);
        }

        let noted = self
            .origin_sessions
            .prompt_leaves(native_session_id, call_id, now_ms())
            .and_then(|()| match origin.kind {
                OriginKind::ApiKey => Ok(()),
                // Last, so what counts as a run did leave.
                OriginKind::Unattended => self
                    .unattended_leaves(origin, &at, call_id, native_session_id)
                    .inspect_err(|_| self.origin_sessions.take_back(call_id, now_ms())),
            });

        if let Err(error) = noted {
            eprintln!("[device-core] a prompt nobody typed was not noted: {error}");

            return Some(NOT_RECORDED);
        }

        let marked = self.acp_permissions.mark_tainted(session_id);

        if origin.kind == OriginKind::Unattended {
            self.unattended_grant(session, origin);
        }

        drop(held);

        // As in [`Self::acp_prepare`]: a request that waits can no longer be approved with others.
        if marked {
            self.emit(crate::engine::Event::AcpPermissionsChanged);
        }

        None
    }

    /// Whether the agent had the prompt of this call. A run is noted in two files, one after the other: an app that stopped between them noted a prompt that never left,
    /// so both have to hold it.
    fn was_sent(&self, call_id: &str, origin: &CallOrigin) -> bool {
        self.origin_sessions.had_call(call_id, now_ms())
            && match origin.kind {
                OriginKind::ApiKey => true,
                OriginKind::Unattended => self.unattended_runs.may_have(call_id, Clock::read()),
            }
    }

    /// Notes a session that opened ([`crate::origin_sessions::OriginSessions::opened`]) and answers whether a prompt nobody typed began its chat.
    pub fn origin_session_opened(
        &self,
        id: &str,
        by_origin: bool,
        from: Option<&str>,
        is_fork: bool,
    ) -> bool {
        self.origin_sessions.opened(
            &crate::origin_sessions::Opened {
                id,
                by_origin,
                from,
                is_fork,
            },
            now_ms(),
        )
    }

    /// Whether a prompt nobody typed began the chat of an agent's saved session: asked before an agent starts to load it.
    pub fn origin_session_started(&self, id: &str) -> bool {
        self.origin_sessions.was_started(id, now_ms())
    }

    /// Step 3: the signed result of a call. `outcome` is `accepted` or the reason the command was not carried out.
    /// The call is verified again, so this signs a result only for a command the backend really sent.
    pub fn acp_sign(&self, signed: &Signed, outcome: &str) -> Result<Signed, String> {
        self.acp_sign_result(signed, outcome, None)
    }

    /// Like [`Self::acp_sign`] for an accepted `acp_commit`, with the one line of detail the commit made (branch, commit id,
    /// repository address). Only that call carries detail, and the line is checked by [`crate::acp_commit::detail`].
    pub fn acp_sign_detail(&self, signed: &Signed, detail: &str) -> Result<Signed, String> {
        let (call, _) = self.verified_acp_call(signed)?;

        if call.tool != "acp_commit" {
            return Err("only a commit carries detail".to_owned());
        }

        let detail = crate::acp_commit::detail(detail)?;

        self.acp_sign_result(signed, "accepted", Some(&detail))
    }

    /// Like [`Self::acp_sign`] for an accepted `acp_restore`: the one document a restore answers with (a plan's list of
    /// rows, or a result phrase with counts), checked and re-serialised by [`crate::acp_checkpoint::output`]. Only that
    /// call carries one, an accepted `acp_move` carries its own (a plan, or `ready`), checked by [`crate::acp_move::output`],
    /// an accepted `acp_handoff` and `acp_retire` their own ([`crate::acp_handoff::output`], [`crate::acp_retire::output`]), and a sign-in call
    /// (`acp_auth_*`) its closed state document, checked by [`crate::acp_auth::output`], and a usage call (`acp_usage_*`) its own
    /// ([`crate::acp_usage::output`]). It rides in the
    /// result's `output` and is never written to the audit log.
    pub fn acp_sign_list(&self, signed: &Signed, body: &str) -> Result<Signed, String> {
        let (call, _) = self.verified_acp_call(signed)?;

        let document =
            match call.tool.as_str() {
                "acp_restore" => crate::acp_checkpoint::output(body)?,
                "acp_handoff" => crate::acp_handoff::output(body)?,
                "acp_move" => crate::acp_move::output(body)?,
                "acp_retire" => crate::acp_retire::output(body)?,
                "acp_auth_start" | "acp_auth_status" | "acp_auth_step" => {
                    crate::acp_auth::output(body)?
                }
                "acp_usage_read" | "acp_usage_stop" => crate::acp_usage::output(&call.tool, body)?,
                _ => return Err(
                    "only a restore, a move, a handoff, a retire, a sign-in or a usage call carries a document"
                        .to_owned(),
                ),
            };

        self.acp_sign_result(signed, "accepted", Some(&document))
    }

    fn acp_sign_result(
        &self,
        signed: &Signed,
        outcome: &str,
        detail: Option<&str>,
    ) -> Result<Signed, String> {
        let (call, signer) = self.verified_acp_call(signed)?;
        let accepted = outcome == "accepted";
        let reason: String = outcome.chars().take(200).collect();
        let result = if accepted {
            Outcome::done(detail.unwrap_or("accepted"))
        } else {
            Outcome::failed("denied", format!("refused: {reason}"))
        };

        let mut audit = json!({
            "at": now_ms(), "callId": call.call_id, "decision": result.decision,
            "detail": if accepted { String::new() } else { reason },
            "status": result.status, "thread": call.thread_title, "tool": call.tool,
        });

        if let Some(host) = &signer.host {
            audit["host"] = json!(host.name);
        }

        // An open Diagnostics page asks every few seconds: its reads would push everything else out of the log. A stop is written like any call.
        if !(accepted && call.tool == "acp_usage_read") {
            self.audit(audit);
        }

        let mut payload = json!({
            "v": 1, "kind": "result", "callId": call.call_id, "deviceId": signer.device_id,
            "status": result.status, "decision": result.decision, "truncated": false,
        });

        if let Some(output) = result.output {
            payload["output"] = json!(output);
        }

        if let Some(error) = result.error {
            payload["error"] = json!(error);
        }

        Ok(envelope::sign_value(
            &signer.secret,
            Domain::Result,
            &payload,
        ))
    }

    /// Whether a call with an origin may be carried out: never on a server, only while the person's switch for it is the one the call was signed
    /// under, and never as words added to a running turn or with account guidance, which are the person's own to send.
    fn judge_origin(&self, call: &CallEnvelope, host: Option<&Host>) -> Result<(), String> {
        let Some(origin) = &call.origin else {
            return Ok(());
        };

        if host.is_some() {
            return Err(match origin.kind {
                OriginKind::ApiKey => KEY_STARTS_NOT_HERE,
                OriginKind::Unattended => crate::unattended::NOT_HERE,
            }
            .into());
        }

        // Before the switch is asked: the agent had this one, and the answer has to say so.
        if self.was_sent(&call.call_id, origin) {
            return Err(ALREADY_SENT.into());
        }

        if let Some(leave_by) = origin.leave_by {
            self.unattended_deadlines.received(
                &call.call_id,
                leave_by,
                call.issued_at,
                Clock::read(),
            );
        }

        // A send names its session alone. Where that runs is judged before the prompt leaves.
        let (agent_key, folder_id) = (
            id_of(&call.input, "agentKey"),
            id_of(&call.input, "folderId"),
        );
        let at = match (&agent_key, &folder_id) {
            (Some(agent_key), Some(folder_id)) if call.tool == "acp_start" => {
                OriginPlace::Approval {
                    agent_key,
                    folder_id,
                }
            }
            _ => OriginPlace::Any,
        };

        if let Some(reason) = self.origin_refusal(&call.call_id, origin, &at) {
            return Err(reason.into());
        }

        if [
            "context",
            "holdToAsking",
            "keepStanding",
            "keyWords",
            "steer",
        ]
        .iter()
        .any(|key| call.input.get(key).is_some())
        {
            return Err("what nobody typed is a prompt and nothing beside it".into());
        }

        Ok(())
    }

    fn acp_command(&self, call: &CallEnvelope, host: Option<&Host>) -> Result<AcpCommand, String> {
        let input = &call.input;

        match call.tool.as_str() {
            "acp_cancel" => match (id_of(input, "sessionId"), id_of(input, "turnId")) {
                (Some(session_id), Some(turn_id)) => Ok(AcpCommand::Cancel {
                    keep_queue: input.get("keepQueue").and_then(Value::as_bool) == Some(true),
                    session_id,
                    turn_id,
                }),
                _ => refusal("a cancel names a session and a turn"),
            },
            "acp_auth_start" | "acp_auth_status" | "acp_auth_step" => {
                self.acp_auth_command(call, host)
            }
            "acp_usage_read" | "acp_usage_stop" => crate::acp_usage::command(call, host),
            "acp_clone" => self.acp_clone_command(input, host),
            "acp_commit" => self.acp_commit_command(input, host),
            "acp_restore" => self.acp_restore_command(input, host),
            "acp_handoff" => self.acp_handoff_command(input, host),
            "acp_move" => self.acp_move_command(input, host),
            "acp_retire" => self.acp_retire_command(input, call.thread_id.as_deref(), host),
            "acp_answer" => question_answer_command(input),
            "acp_permission_answer" => {
                let decline = input.get("decline").and_then(Value::as_bool) == Some(true);

                match (
                    id_of(input, "sessionId"),
                    id_of(input, "requestId"),
                    id_of(input, "optionId"),
                ) {
                    (Some(session_id), Some(request_id), None)
                        if decline && input.get("optionId").is_none() =>
                    {
                        Ok(AcpCommand::PermissionDecline {
                            request_id,
                            session_id,
                        })
                    }
                    (Some(_), Some(_), _) if decline => refusal("a decline names no option"),
                    (Some(session_id), Some(request_id), Some(option_id)) => {
                        Ok(AcpCommand::PermissionAnswer {
                            option_id,
                            request_id,
                            session_id,
                        })
                    }
                    _ => refusal("an answer names a session, a request and an option"),
                }
            }
            "acp_send" => {
                let text = input.get("text").and_then(Value::as_str).unwrap_or("");

                match (id_of(input, "sessionId"), id_of(input, "turnId")) {
                    (Some(session_id), Some(turn_id))
                        if !text.trim().is_empty() && text.chars().count() <= TEXT_MAX =>
                    {
                        // A refused context fails the call: running the text without the block would hide that
                        // the agent never got the guidance the person turned on.
                        let context = self.send_context(input, host)?;
                        let (steer_turn_id, steer_report) =
                            Self::send_steer(input, context.is_some())?;

                        let as_written =
                            input.get("asWritten").and_then(Value::as_bool) == Some(true);

                        Ok(AcpCommand::Send {
                            as_written,
                            context,
                            hold_to_asking: input.get("holdToAsking").and_then(Value::as_bool)
                                == Some(true),
                            keep_standing: !as_written
                                && input.get("keepStanding").and_then(Value::as_bool) == Some(true),
                            key_words: input.get("keyWords").and_then(Value::as_bool) == Some(true),
                            session_id,
                            steer_report,
                            steer_turn_id,
                            text: text.to_owned(),
                            turn_id,
                        })
                    }
                    _ => refusal("a send names a session and a turn and carries a prompt"),
                }
            }
            "acp_set_config" => {
                let option_id = match input.get("optionId") {
                    None | Some(Value::Null) => None,
                    Some(_) => match id_of(input, "optionId") {
                        Some(id) => Some(id),
                        None => return refusal("a change names its option by a valid id"),
                    },
                };

                match (id_of(input, "sessionId"), id_of(input, "valueId")) {
                    (Some(session_id), Some(value_id)) => Ok(AcpCommand::SetConfig {
                        option_id,
                        session_id,
                        value_id,
                    }),
                    _ => refusal("a change names a session and a value"),
                }
            }
            _ => self.acp_start_command(
                input,
                host,
                call.origin
                    .as_ref()
                    .is_some_and(CallOrigin::brings_others_text),
            ),
        }
    }

    /// A sign-in call from another device (`acp_auth_*`). Refused for a server (its agents sign in on it), for a call that names a chat, while
    /// the person's switch is off, and for an agent the person has not approved for a folder here. A start names a method only when it is
    /// on the allowlist; the launch is the core's own and never comes from the call.
    fn acp_auth_command(
        &self,
        call: &CallEnvelope,
        host: Option<&Host>,
    ) -> Result<AcpCommand, String> {
        use crate::acp_auth::{
            agent_key_ok, id_ok, is_remote_method, NOT_APPROVED, NOT_REMOTE, NO_THREAD_FOR_SIGN_IN,
            SWITCH_OFF,
        };

        let input = &call.input;

        if host.is_some() {
            return refusal("a server's agents are signed in on the server");
        }

        if call.thread_id.is_some() {
            return refusal(NO_THREAD_FOR_SIGN_IN);
        }

        let settings = self.settings();

        // The person's switch comes first: a computer that did not turn it on answers the same to any call, whatever it names.
        if !settings.acp_remote_sign_in {
            return refusal(SWITCH_OFF);
        }

        let Some(agent_key) = id_of(input, "agentKey").filter(|key| agent_key_ok(key)) else {
            return refusal("a sign-in call names an agent");
        };

        let approved = settings
            .acp_agents
            .iter()
            .any(|agent| agent.key == agent_key)
            && settings
                .acp_consents
                .iter()
                .any(|consent| consent.agent_key == agent_key);

        if !approved {
            return refusal(NOT_APPROVED);
        }

        match call.tool.as_str() {
            "acp_auth_status" => Ok(AcpCommand::AuthStatus { agent_key }),
            "acp_auth_start" => match id_of(input, "methodId").filter(|id| id_ok(id)) {
                Some(method_id) if is_remote_method(&method_id) => Ok(AcpCommand::AuthStart {
                    agent_key,
                    method_id,
                }),
                Some(_) => refusal(NOT_REMOTE),
                None => refusal("a start names a method"),
            },
            _ => {
                let action = match input.get("action").and_then(Value::as_str) {
                    Some("cancel") => AuthAction::Cancel,
                    Some("sign_out") => AuthAction::SignOut,
                    Some("wait") => AuthAction::Wait,
                    _ => return refusal("a step is a wait, a cancel or a sign out"),
                };
                let attempt_id = id_of(input, "attemptId").filter(|id| id_ok(id));
                let seen = input
                    .get("seen")
                    .and_then(Value::as_u64)
                    .and_then(|seen| u32::try_from(seen).ok());

                match (action, &attempt_id, seen) {
                    (AuthAction::SignOut, None, None) => Ok(AcpCommand::AuthStep {
                        action,
                        agent_key,
                        attempt_id: None,
                        seen: 0,
                    }),
                    (AuthAction::Cancel, Some(_), None) => Ok(AcpCommand::AuthStep {
                        action,
                        agent_key,
                        attempt_id,
                        seen: 0,
                    }),
                    (AuthAction::Wait, Some(_), Some(seen)) => Ok(AcpCommand::AuthStep {
                        action,
                        agent_key,
                        attempt_id,
                        seen,
                    }),
                    _ => refusal("a step names what its action needs"),
                }
            }
        }
    }

    /// The `steer` of a send (protocol 15): absent (or null) is an ordinary prompt; otherwise `{ "turnId": <id> }`, the running turn the words are added to,
    /// and, from protocol 16, optionally `"report": true`: the backend takes the steer events, so what became of the words is reported. A steer carries no
    /// guidance, and nothing else is read from the key: a call that says more is refused, never run as a prompt.
    fn send_steer(input: &Value, has_context: bool) -> Result<(Option<String>, bool), String> {
        let value = match input.get("steer") {
            None | Some(Value::Null) => return Ok((None, false)),
            Some(value) => value,
        };
        let report = match value.as_object().and_then(|keys| keys.get("report")) {
            None => Some(false),
            Some(Value::Bool(true)) => Some(true),
            Some(_) => None,
        };
        let turn = value
            .as_object()
            .filter(|keys| keys.len() == 1 + usize::from(report == Some(true)))
            .and_then(|keys| keys.get("turnId"))
            .and_then(Value::as_str)
            .filter(|id| (1..=ID_MAX).contains(&id.len()));

        match (turn, report) {
            (Some(_), Some(_)) if has_context => Err("a steer carries no guidance".into()),
            (Some(id), Some(report)) => Ok((Some(id.to_owned()), report)),
            _ => Err("a steer names the running turn by its id and nothing else".into()),
        }
    }

    /// The `context` of a send: absent (or null) is `None`; anything else must be a string within the cap that holds
    /// no NUL or control character but `\n`, `\r` and `\t`, and arrives only while this computer's (or this
    /// server's) `acp_context` switch is on. Validated here, composed by the backend, framed by the desktop.
    fn send_context(&self, input: &Value, host: Option<&Host>) -> Result<Option<String>, String> {
        let value = match input.get("context") {
            None | Some(Value::Null) => return Ok(None),
            Some(value) => value,
        };
        let allowed = host.map_or_else(|| self.settings().acp_context, |host| host.acp_context);

        // The opt-in comes first: a computer that did not turn guidance on answers `context_off` to anything sent, whatever its type.
        if !allowed {
            return Err(CONTEXT_OFF.into());
        }

        let Value::String(context) = value else {
            return Err("a send's guidance is not text".into());
        };

        if context.len() > HOST_CONTEXT_MAX_BYTES {
            return Err("a send's guidance is too long".into());
        }

        if context
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
        {
            return Err("a send's guidance holds a control character".into());
        }

        Ok(Some(context.clone()))
    }

    /// The consent check. The pair must be one the user approved in the local window, by the ids the offers
    /// named; the folder path comes from that approval, never from the call.
    fn acp_start_command(
        &self,
        input: &Value,
        host: Option<&Host>,
        brings_others_text: bool,
    ) -> Result<AcpCommand, String> {
        let (Some(session_id), Some(thread_id), Some(agent_key), Some(folder_id)) = (
            id_of(input, "sessionId"),
            id_of(input, "threadId"),
            id_of(input, "agentKey"),
            id_of(input, "folderId"),
        ) else {
            return refusal("a start names a session, a thread, an agent and a folder");
        };
        let (Ok(native_session_id), Ok(fork_session_id)) = (
            native_id_of(input, "nativeSessionId"),
            native_id_of(input, "forkSessionId"),
        ) else {
            return refusal("a start's saved session id is not valid");
        };
        // One session is opened: loading one and forking another at once names two.
        if native_session_id.is_some() && fork_session_id.is_some() {
            return refusal("a start loads a saved session or forks one, not both");
        }
        // Never ignored: what it allows is the person's to know of, so a start that says it in any other shape is refused.
        let resumed = match input.get("resumed") {
            None => false,
            Some(Value::Bool(true)) if native_session_id.is_some() => true,
            Some(_) => return refusal("a resumed start names the session it loads"),
        };
        // Never ignored: the agent would decide by itself what the person was told it asks about.
        let asks = match input.get("asks") {
            None => false,
            Some(Value::Bool(true)) => true,
            Some(_) => return refusal("what a start says of asking is not valid"),
        };
        // Never ignored: the agent would answer on its default model, which the person did not choose.
        let model = match input.get("model") {
            None => None,
            Some(model) => match (id_of(model, "optionId"), id_of(model, "valueId")) {
                (Some(option_id), Some(value_id)) => Some(StartModel {
                    option_id,
                    value_id,
                }),
                _ => return refusal("a start's model is not valid"),
            },
        };
        let settings = self.settings();
        // A server's pairs are its own: an approval for this computer says nothing about a server, or the other way round.
        let agents = host.map_or(&settings.acp_agents, |host| &host.acp_agents);
        let agent = agents.iter().find(|agent| agent.key == agent_key);
        // This computer's approvals go through the one function that matches a session to its approval, here by the
        // folder id alone: the approved folder, which a start's worktree (below) belongs to. A server's are its own
        // list, matched by text.
        let consent = match host {
            Some(host) => host
                .acp_consents
                .iter()
                .find(|consent| consent.agent_key == agent_key && consent.folder_id == folder_id)
                .cloned(),
            None => consent_for_id(&settings, Some(&agent_key), &folder_id, None)
                .map(|root| root.consent),
        };

        // Judged after the approval, so a pair the person never approved is refused as that and not as a worktree. Never
        // ignored: a start that names a worktree it cannot have fails, and nothing starts in the approved folder instead.
        let worktree = match (&agent, &consent) {
            (Some(_), Some(_)) => {
                match start_worktree(
                    &settings,
                    host.is_some(),
                    input,
                    &folder_id,
                    &thread_id,
                    brings_others_text,
                ) {
                    Ok(worktree) => worktree,
                    Err(reason) => return refusal(&reason),
                }
            }
            _ => None,
        };

        match (agent, consent) {
            (Some(agent), Some(consent)) => Ok(AcpCommand::Start {
                agent_key,
                // The label names the server, so the approval prompts and the thread say where the agent runs.
                agent_label: host.map_or_else(
                    || agent.label.clone(),
                    |host| format!("{} on {}", agent.label, host.name),
                ),
                asks,
                folder_id,
                folder_label: consent.folder_label,
                folder_path: consent.folder_path,
                fork_session_id,
                model,
                native_session_id,
                resumed,
                session_id,
                thread_id,
                worktree,
            }),
            _ => refusal("not approved on this computer"),
        }
    }

    /// Answers the coding-agent request the backend names, under the window's rules. `already_answered` when the
    /// request is gone: answered in the window first, or cancelled, or timed out.
    pub fn acp_permission_answer_remote(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<(), String> {
        let answer = self
            .acp_permissions
            .answer_remote(session_id, request_id, option_id)?;

        // The tool and its target only: the command may carry a secret.
        self.audit(json!({
            "at": now_ms(), "decision": answer.decision, "detail": answer.target.clone().unwrap_or_default(),
            "status": "answered from the web", "thread": answer.agent_label, "tool": format!("acp: {}", answer.tool),
        }));
        self.emit(crate::engine::Event::AcpPermissionsChanged);

        Ok(())
    }

    /// Answers the form question the backend names. `already_answered` when it is gone (answered in the window first,
    /// cancelled, expired) and a reason naming the field when the answer does not fit, which leaves it waiting.
    ///
    /// A tainted or restored session's question is answered like any other, unlike a permission request: an answer is
    /// the person's own words, as a message is, and authorises nothing, so no mark is read here. The audit line holds the
    /// agent's label and the outcome, never the question or the answer.
    pub fn acp_question_answer_remote(
        &self,
        session_id: &str,
        request_id: &str,
        answers: Vec<crate::acp_question::Answer>,
    ) -> Result<(), String> {
        let answered = self
            .acp_questions
            .answer_remote(session_id, request_id, answers)?;

        self.audit_acp_questions(&[answered], "answered from the web");
        self.emit(crate::engine::Event::AcpQuestionsChanged);

        Ok(())
    }

    /// Declines the form question the backend names. `already_answered` when it is gone.
    pub fn acp_question_decline_remote(
        &self,
        session_id: &str,
        request_id: &str,
    ) -> Result<(), String> {
        let answered = self.acp_questions.decline_remote(session_id, request_id)?;

        self.audit_acp_questions(&[answered], "declined from the web");
        self.emit(crate::engine::Event::AcpQuestionsChanged);

        Ok(())
    }

    /// Says no to the coding-agent request the backend names, as the window's "no" does. `already_answered` when the
    /// request is gone.
    pub fn acp_permission_decline_remote(
        &self,
        session_id: &str,
        request_id: &str,
    ) -> Result<(), String> {
        let answer = self
            .acp_permissions
            .decline_remote(session_id, request_id)?;

        // The tool and its target only: the command may carry a secret.
        self.audit(json!({
            "at": now_ms(), "decision": answer.decision, "detail": answer.target.clone().unwrap_or_default(),
            "status": "declined from the web", "thread": answer.agent_label, "tool": format!("acp: {}", answer.tool),
        }));
        self.emit(crate::engine::Event::AcpPermissionsChanged);

        Ok(())
    }

    /// The keyed hash of each approved folder's remote address, by folder id, as the desktop computed it just before a manifest: held in memory for the
    /// offers and replaced whole; `true` when they are other ones than before. An entry of another shape refuses all of them, so no address can ride in
    /// its place. Any number of folders is taken: an offer looks its own up, and one for a folder that is offered nowhere is read by nothing.
    pub fn acp_set_repo_keys(&self, keys: BTreeMap<String, String>) -> Result<bool, String> {
        if keys
            .values()
            .any(|key| !crate::acp_handoff::keyed_hash_ok(key))
        {
            return Err("a repository key is not of the right shape".to_owned());
        }

        let mut held = self.acp_repo_keys.lock().unwrap();
        let changed = *held != keys;

        *held = keys;

        Ok(changed)
    }

    /// The (agent, folder) pairs the manifest offers to the web and the phone: labels and opaque ids, no path.
    /// A folder whose repository the desktop reported a keyed hash for ([`Self::acp_set_repo_keys`]) carries it as `repoKey`, and one whose worktrees
    /// switch is on says so, and how many more it takes: work from another computer is only ever checked out in a worktree.
    pub fn acp_offers(&self) -> Vec<Value> {
        let settings = self.settings();
        let repo_keys = self.acp_repo_keys.lock().unwrap().clone();

        settings
            .acp_consents
            .iter()
            .filter_map(|consent| {
                let agent = settings
                    .acp_agents
                    .iter()
                    .find(|agent| agent.key == consent.agent_key)?;

                let mut offer = json!({
                    "agentKey": consent.agent_key, "agentLabel": agent.label,
                    "folderId": consent.folder_id, "folderLabel": consent.folder_label,
                });

                if let Some(key) = repo_keys.get(&consent.folder_id) {
                    offer["repoKey"] = json!(key);
                }

                if crate::acp_worktree::worktrees_on(&settings, &consent.folder_id) {
                    offer["worktrees"] = json!(true);
                    offer["worktreesLeft"] = json!(crate::acp_worktree::places_left(
                        &settings,
                        &consent.folder_id
                    ));
                }

                Some(offer)
            })
            .take(MAX_OFFERS)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use crate::test_dir::TestDir;
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::acp::{AcpAgent, AcpConsent, EnvVars};
    use crate::engine::Event;
    use crate::store::{self, Pairing, Settings};

    fn secret() -> String {
        "0123456789abcdef".repeat(4)
    }

    type Events = Arc<Mutex<Vec<Event>>>;

    fn state(name: &str) -> (DeviceState, TestDir, Events) {
        state_with_context(name, false)
    }

    fn state_with_context(name: &str, acp_context: bool) -> (DeviceState, TestDir, Events) {
        state_with(name, |settings| settings.acp_context = acp_context)
    }

    fn state_with(
        name: &str,
        change: impl FnOnce(&mut Settings),
    ) -> (DeviceState, TestDir, Events) {
        crate::store::test_keychain::install();
        let dir = TestDir::at(&format!("acp-call-{name}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut settings = Settings {
            acp_agents: vec![AcpAgent {
                args: Vec::new(),
                command: "/bin/agent".into(),
                env: EnvVars::default(),
                install: None,
                key: "claude".into(),
                label: "Claude Code".into(),
            }],
            acp_consents: vec![AcpConsent {
                agent_key: "claude".into(),
                folder_id: "f1".into(),
                folder_label: "neore".into(),
                folder_path: "/home/me/neore".into(),
                starts_from_others: None,
                starts_unattended: None,
                unattended_rules: crate::request_rules::Rules::default(),
            }],
            pairing: Some(Pairing {
                account_label: "me".into(),
                device_id: "dev1".into(),
                secret: secret(),
            }),
            ..Default::default()
        };

        change(&mut settings);
        store::save(&dir.join("device.json"), &settings).unwrap();

        let events: Events = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&events);

        (
            DeviceState::new(
                &dir,
                Box::new(move |event| seen.lock().unwrap().push(event)),
            ),
            dir,
            events,
        )
    }

    fn call(tool: &str, input: Value) -> Signed {
        envelope::sign_value(
            &secret(),
            Domain::Call,
            &json!({
                "v": 1, "kind": "call", "callId": "c1", "deviceId": "dev1", "tool": tool,
                "input": input, "threadId": "t1", "threadTitle": "T", "taintedBy": [],
                "issuedAt": 1, "expiresAt": now_ms() + 60_000, "nonce": "n1"
            }),
        )
    }

    fn start_input(agent: &str, folder: &str) -> Value {
        json!({ "sessionId": "s1", "threadId": "t1", "agentKey": agent, "folderId": folder })
    }

    fn result_of(signed: &Signed) -> Value {
        serde_json::from_str(&signed.payload).unwrap()
    }

    #[test]
    fn a_valid_signature_for_an_unapproved_pair_is_refused() {
        let (state, _dir, _) = state("unapproved");

        for input in [
            start_input("claude", "someone-elses-folder"),
            start_input("other-agent", "f1"),
        ] {
            let signed = call("acp_start", input);
            let prepared = state.acp_prepare(&signed).unwrap();

            assert!(prepared.command.is_none());
            assert_eq!(
                prepared.refusal.as_deref(),
                Some("not approved on this computer")
            );

            let result = result_of(
                &state
                    .acp_sign(&signed, prepared.refusal.as_deref().unwrap())
                    .unwrap(),
            );

            assert_eq!(result["status"], "failed");
            assert_eq!(result["error"], "refused: not approved on this computer");
        }
    }

    #[test]
    fn an_approved_pair_yields_a_start_with_the_path_from_the_approval() {
        let (state, _dir, _) = state("approved");
        let prepared = state
            .acp_prepare(&call("acp_start", start_input("claude", "f1")))
            .unwrap();

        assert_eq!(
            prepared.command,
            Some(AcpCommand::Start {
                agent_key: "claude".into(),
                agent_label: "Claude Code".into(),
                asks: false,
                folder_id: "f1".into(),
                folder_label: "neore".into(),
                folder_path: "/home/me/neore".into(),
                fork_session_id: None,
                model: None,
                native_session_id: None,
                resumed: false,
                session_id: "s1".into(),
                thread_id: "t1".into(),
                worktree: None,
            })
        );
        assert_eq!(prepared.call_id, "c1");
    }

    fn with_worktrees_on(settings: &mut Settings) {
        settings.folder_features.insert(
            "f1".into(),
            crate::acp_worktree::FolderFeatures {
                worktrees: true,
                ..Default::default()
            },
        );
    }

    fn registered(id: &str, thread: &str) -> crate::acp_worktree::AcpWorktree {
        crate::acp_worktree::AcpWorktree {
            branch: format!("neore/{id}"),
            container_dev: "1".into(),
            container_ino: "2".into(),
            created_at: 1,
            folder_id: "f1".into(),
            id: id.into(),
            path: format!("/home/me/neore.neore-worktrees/{id}"),
            removing: false,
            run_id: None,
            thread_id: thread.into(),
            unattended: None,
            work: None,
        }
    }

    fn start_with_worktree(worktree: Value) -> Value {
        let mut input = start_input("claude", "f1");

        input["worktree"] = worktree;
        input
    }

    fn start_refusal(state: &DeviceState, input: Value) -> Option<String> {
        let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

        assert!(prepared.command.is_none() || prepared.refusal.is_none());

        prepared.refusal
    }

    #[test]
    fn a_start_may_ask_for_the_threads_worktree_when_the_folders_switch_is_on() {
        let (state, _dir, _) = state_with("worktree-on", with_worktrees_on);
        let prepared = state
            .acp_prepare(&call(
                "acp_start",
                start_with_worktree(json!({ "id": "0a1b2c3d", "branch": "neore/0a1b2c3d" })),
            ))
            .unwrap();

        assert_eq!(prepared.refusal, None);
        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Start { worktree: Some(ref worktree), ref folder_path, .. })
                if worktree.id == "0a1b2c3d"
                    && worktree.branch.as_deref() == Some("neore/0a1b2c3d")
                    && folder_path == "/home/me/neore"
        ));

        // No branch: a first start.
        let first = state
            .acp_prepare(&call(
                "acp_start",
                start_with_worktree(json!({ "id": "0a1b2c3d" })),
            ))
            .unwrap();

        assert!(matches!(
            first.command,
            Some(AcpCommand::Start { worktree: Some(ref worktree), .. }) if worktree.branch.is_none()
        ));
    }

    #[test]
    fn a_start_that_asks_for_a_worktree_it_cannot_have_is_refused_and_never_started_in_the_folder()
    {
        let (off, _dir, _) = state("worktree-off");

        assert_eq!(
            start_refusal(&off, start_with_worktree(json!({ "id": "0a1b2c3d" }))).as_deref(),
            Some(crate::acp_worktree::START_OFF)
        );

        let (on, _dir2, _) = state_with("worktree-bad", with_worktrees_on);

        for bad in [
            json!("0a1b2c3d"),
            json!(7),
            json!([]),
            json!({}),
            json!({ "id": "0A1B2C3D" }),
            json!({ "id": "0a1b2c3" }),
            json!({ "id": "../../tmp" }),
            json!({ "id": "0a1b2c3d", "branch": "-bad" }),
            json!({ "id": "0a1b2c3d", "branch": "a..b" }),
            json!({ "id": "0a1b2c3d", "branch": 5 }),
            json!({ "id": "0a1b2c3d", "path": "/tmp/x" }),
        ] {
            assert_eq!(
                start_refusal(&on, start_with_worktree(bad.clone())).as_deref(),
                Some(crate::acp_worktree::START_INVALID),
                "{bad}"
            );
        }

        // A pair that was never approved is refused as that, whatever the worktree says.
        let mut stranger = start_input("claude", "someone-elses-folder");

        stranger["worktree"] = json!({ "id": "0a1b2c3d" });

        assert_eq!(
            start_refusal(&on, stranger).as_deref(),
            Some("not approved on this computer")
        );
    }

    #[test]
    fn a_start_with_a_worktree_respects_the_registry() {
        let (state, _dir, _) = state_with("worktree-registry", |settings| {
            with_worktrees_on(settings);
            settings.acp_worktrees.push(registered("0a1b2c3d", "t1"));
            settings
                .acp_worktrees
                .push(registered("0a1b2c3e", "other-thread"));
        });

        // The thread's own entry: a resume.
        assert_eq!(
            start_refusal(&state, start_with_worktree(json!({ "id": "0a1b2c3d" }))),
            None
        );
        // Another thread's id.
        assert_eq!(
            start_refusal(&state, start_with_worktree(json!({ "id": "0a1b2c3e" }))).as_deref(),
            Some(crate::acp_worktree::START_OTHER_THREAD)
        );

        let (full, _dir2, _) = state_with("worktree-full", |settings| {
            with_worktrees_on(settings);

            for n in 0..crate::acp_worktree::MAX_PER_FOLDER {
                settings
                    .acp_worktrees
                    .push(registered(&format!("0000000{n}"), "t9"));
            }
        });

        assert_eq!(
            start_refusal(&full, start_with_worktree(json!({ "id": "0a1b2c3d" }))).as_deref(),
            Some(crate::acp_worktree::START_TOO_MANY)
        );
        // A resume of an entry the folder already holds is not a new one.
        assert_eq!(
            start_refusal(&full, start_with_worktree(json!({ "id": "00000001" }))).as_deref(),
            Some(crate::acp_worktree::START_OTHER_THREAD)
        );
    }

    #[test]
    fn a_new_worktree_may_start_from_the_branch_of_another_one_of_the_same_folder_only() {
        let (state, _dir, _) = state_with("worktree-base", |settings| {
            with_worktrees_on(settings);
            settings.acp_worktrees.push(registered("0a1b2c3d", "other"));
        });

        let prepared = state
            .acp_prepare(&call(
                "acp_start",
                start_with_worktree(json!({ "id": "11111111", "baseBranch": "neore/0a1b2c3d" })),
            ))
            .unwrap();

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Start { worktree: Some(ref worktree), .. })
                if worktree.base_branch.as_deref() == Some("neore/0a1b2c3d") && worktree.branch.is_none()
        ));

        for bad in [
            // A branch of the repository that no worktree of this folder holds.
            json!({ "id": "11111111", "baseBranch": "main" }),
            // Both ways to name a branch at once.
            json!({ "id": "11111111", "baseBranch": "neore/0a1b2c3d", "branch": "neore/11111111" }),
            json!({ "id": "11111111", "baseBranch": "-x" }),
            json!({ "id": "11111111", "baseBranch": 3 }),
        ] {
            assert_eq!(
                start_refusal(&state, start_with_worktree(bad.clone())).as_deref(),
                Some(crate::acp_worktree::START_INVALID),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_start_may_say_that_the_folder_itself_is_no_answer() {
        let (state, _dir, _) = state_with("worktree-only", with_worktrees_on);
        let only_of = |worktree: Value| {
            state
                .acp_prepare(&call("acp_start", start_with_worktree(worktree)))
                .map(|prepared| match prepared.command {
                    Some(AcpCommand::Start {
                        worktree: Some(worktree),
                        ..
                    }) => worktree.only,
                    _ => panic!("no start in a worktree"),
                })
        };

        assert_eq!(only_of(json!({ "id": "11111111", "only": true })), Ok(true));
        assert_eq!(only_of(json!({ "id": "11111112" })), Ok(false));

        for bad in [json!(false), json!("true"), json!(null)] {
            assert_eq!(
                start_refusal(
                    &state,
                    start_with_worktree(json!({ "id": "11111111", "only": bad }))
                )
                .as_deref(),
                Some(crate::acp_worktree::START_INVALID),
            );
        }
    }

    #[test]
    fn a_start_may_name_the_run_its_worktree_is_kept_under() {
        let (state, _dir, _) = state_with("worktree-run", with_worktrees_on);
        let run_of = |run: Value| {
            let input = start_with_worktree(json!({ "id": "11111111", "only": true, "run": run }));

            match state
                .acp_prepare(&call("acp_start", input))
                .unwrap()
                .command
            {
                Some(AcpCommand::Start {
                    worktree: Some(worktree),
                    ..
                }) => worktree.run,
                _ => None,
            }
        };

        assert_eq!(run_of(json!(RUN)).as_deref(), Some(RUN));

        for bad in [json!(null), json!(""), json!("a run"), json!(7)] {
            assert_eq!(run_of(bad), None);
        }
    }

    #[test]
    fn an_offer_says_how_many_more_worktrees_its_folder_takes() {
        let left = |state: &DeviceState| state.acp_offers()[0].get("worktreesLeft").cloned();
        let (off, _dir, _) = state("worktrees-left-off");

        assert_eq!(left(&off), None);

        let (some, _dir2, _) = state_with("worktrees-left", |settings| {
            with_worktrees_on(settings);
            settings.acp_worktrees.push(registered("0a1b2c3d", "t1"));

            let mut going = registered("0a1b2c3e", "t2");

            going.removing = true;
            settings.acp_worktrees.push(going);
        });

        assert_eq!(
            left(&some),
            Some(json!(crate::acp_worktree::MAX_PER_FOLDER - 1))
        );

        // The computer's own limit counts too: other folders can hold what is left of it.
        let (busy, _dir3, _) = state_with("worktrees-left-computer", |settings| {
            with_worktrees_on(settings);

            for n in 2..crate::acp_worktree::MAX_WORKTREES {
                let mut elsewhere = registered(&format!("{n:08x}"), "t9");

                elsewhere.folder_id = "other".into();
                settings.acp_worktrees.push(elsewhere);
            }
        });

        assert_eq!(left(&busy), Some(json!(2)));
    }

    #[test]
    fn the_offers_are_sent_again_when_a_folder_takes_more_or_fewer_worktrees_than_before() {
        let (state, _dir, events) = state_with("worktrees-left-changed", |settings| {
            with_worktrees_on(settings);
            settings.acp_worktrees.push(registered("0a1b2c3d", "t1"));
        });
        let folder = state.settings().acp_worktrees[0].folder_id.clone();
        let sent = || {
            events
                .lock()
                .unwrap()
                .iter()
                .filter(|event| matches!(event, Event::Changed))
                .count()
        };

        state
            .acp_worktree_removing(&folder, "0a1b2c3d", true, None)
            .unwrap();
        assert_eq!(sent(), 1);

        // It took no place any more: nothing is new.
        state.acp_worktree_unregister(&folder, "0a1b2c3d").unwrap();
        assert_eq!(sent(), 1);
    }

    #[test]
    fn a_new_worktree_may_be_told_which_branch_each_repository_of_the_project_starts_from() {
        let (state, _dir, _) = state_with("worktree-start-branches", with_worktrees_on);
        let develop = json!({ "branch": "develop", "repository": "https://github.com/acme/app" });
        let prepared = state
            .acp_prepare(&call(
                "acp_start",
                start_with_worktree(json!({ "id": "11111111", "startBranches": [develop] })),
            ))
            .unwrap();

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Start { worktree: Some(ref worktree), .. })
                if worktree.start_branches.len() == 1 && worktree.start_branches[0].branch == "develop"
        ));

        for bad in [
            json!({ "id": "11111111", "startBranches": "develop" }),
            json!({ "id": "11111111", "startBranches": [{ "branch": "-x", "repository": "https://github.com/acme/app" }] }),
            json!({ "id": "11111111", "startBranches": [{ "branch": "develop" }] }),
            json!({ "id": "11111111", "startBranches": [{ "branch": "develop", "path": "/tmp", "repository": "https://github.com/acme/app" }] }),
            json!({ "id": "11111111", "startBranches": vec![develop.clone(); 21] }),
            // The thread's own branch holds its work: nothing else may be named beside it.
            json!({ "id": "11111111", "branch": "neore/11111111", "startBranches": [develop] }),
        ] {
            assert_eq!(
                start_refusal(&state, start_with_worktree(bad.clone())).as_deref(),
                Some(crate::acp_worktree::START_INVALID),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_new_worktree_may_start_from_a_handoff_named_by_an_id_and_two_hashes_only() {
        let (state, _dir, _) = state_with("worktree-handoff", with_worktrees_on);
        let handoff =
            json!({ "id": "11223344", "repoKey": "a".repeat(32), "seal": "b".repeat(32) });
        let prepared = state
            .acp_prepare(&call(
                "acp_start",
                start_with_worktree(json!({ "id": "11111111", "handoff": handoff })),
            ))
            .unwrap();

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Start { worktree: Some(ref worktree), .. })
                if worktree.handoff.as_ref().is_some_and(|handoff| handoff.id == "11223344")
        ));

        let changed = |key: &str, value: Value| {
            let mut changed = handoff.clone();

            changed[key] = value;
            json!({ "id": "11111111", "handoff": changed })
        };

        for bad in [
            changed("id", json!("../main")),
            changed("repoKey", json!("github.com/a/b")),
            changed("seal", json!("b".repeat(40))),
            changed("url", json!("https://example.com/a/b")),
            json!({ "id": "11111111", "handoff": "11223344" }),
            json!({ "id": "11111111", "handoff": handoff, "branch": "neore/11111111" }),
        ] {
            assert_eq!(
                start_refusal(&state, start_with_worktree(bad.clone())).as_deref(),
                Some(crate::acp_worktree::START_INVALID),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_server_never_takes_a_worktree_and_a_null_one_is_none() {
        let mut on = Settings::default();

        with_worktrees_on(&mut on);

        assert_eq!(
            crate::acp_worktree::start_worktree(
                &on,
                true,
                &json!({ "worktree": { "id": "0a1b2c3d" } }),
                "f1",
                "t1",
                false
            ),
            Err(crate::acp_worktree::START_ON_SERVER.to_owned())
        );
        assert_eq!(
            crate::acp_worktree::start_worktree(&on, true, &json!({}), "f1", "t1", false),
            Ok(None)
        );

        let (state, _dir, _) = state("worktree-null");
        let prepared = state
            .acp_prepare(&call("acp_start", start_with_worktree(Value::Null)))
            .unwrap();

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Start { worktree: None, .. })
        ));
    }

    #[test]
    fn a_start_may_name_a_saved_session_but_only_a_valid_one() {
        let (state, _dir, _) = state("native");
        let mut input = start_input("claude", "f1");

        input["nativeSessionId"] = json!("sess_1");

        let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Start { native_session_id: Some(ref id), .. }) if id == "sess_1"
        ));

        // Exactly the cap, counted in UTF-8 bytes (128 two-byte characters), is kept as sent.
        let longest = "\u{e9}".repeat(128);
        let mut input = start_input("claude", "f1");

        input["nativeSessionId"] = json!(longest);

        let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Start { native_session_id: Some(ref id), .. }) if *id == longest
        ));

        for bad in [json!(""), json!("x".repeat(257)), json!(7)] {
            let mut input = start_input("claude", "f1");

            input["nativeSessionId"] = bad;

            let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

            assert!(prepared.command.is_none());
            assert_eq!(
                prepared.refusal.as_deref(),
                Some("a start's saved session id is not valid")
            );
        }

        // The pair is checked all the same: a saved session id opens nothing for an unapproved pair.
        let mut input = start_input("claude", "elsewhere");

        input["nativeSessionId"] = json!("sess_1");

        let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

        assert!(prepared.command.is_none());
    }

    #[test]
    fn a_start_may_name_a_model_and_is_refused_when_it_says_so_in_another_shape() {
        let (state, _dir, _) = state("start-model");
        let mut input = start_input("claude", "f1");

        input["model"] = json!({ "optionId": "model", "valueId": "opus" });

        let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();
        let command = serde_json::to_value(prepared.command.unwrap()).unwrap();

        assert_eq!(
            command["model"],
            json!({ "optionId": "model", "valueId": "opus" })
        );

        // Never read as "no model": the agent would answer on its default one.
        for bad in [
            Value::Null,
            json!("opus"),
            json!({}),
            json!({ "optionId": "model" }),
            json!({ "optionId": "model", "valueId": "" }),
            json!({ "optionId": "x".repeat(129), "valueId": "opus" }),
        ] {
            let mut input = start_input("claude", "f1");

            input["model"] = bad;

            let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

            assert!(prepared.command.is_none());
            assert_eq!(
                prepared.refusal.as_deref(),
                Some("a start's model is not valid")
            );
        }
    }

    #[test]
    fn a_start_may_say_that_its_agent_has_to_ask_and_is_refused_when_it_says_so_in_another_shape() {
        let (state, _dir, _) = state("start-asks");
        let said = |asks: Option<Value>| {
            let mut input = start_input("claude", "f1");

            if let Some(asks) = asks {
                input["asks"] = asks;
            }

            state.acp_prepare(&call("acp_start", input)).unwrap()
        };
        let asking = serde_json::to_value(said(Some(json!(true))).command.unwrap()).unwrap();
        let plain = serde_json::to_value(said(None).command.unwrap()).unwrap();

        assert_eq!(asking["asks"], json!(true));
        assert!(plain.get("asks").is_none());

        // Never read as "no": the agent would decide by itself.
        for bad in [Value::Null, json!(false), json!("true"), json!(1)] {
            let prepared = said(Some(bad));

            assert!(prepared.command.is_none());
            assert_eq!(
                prepared.refusal.as_deref(),
                Some("what a start says of asking is not valid")
            );
        }
    }

    #[test]
    fn a_start_may_name_a_session_to_fork_but_not_with_one_to_load() {
        let (state, _dir, _) = state("fork");
        let mut input = start_input("claude", "f1");

        input["forkSessionId"] = json!("sess_1");

        let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Start { fork_session_id: Some(ref id), native_session_id: None, .. }) if id == "sess_1"
        ));

        for bad in [json!(""), json!("x".repeat(257)), json!(7)] {
            let mut input = start_input("claude", "f1");

            input["forkSessionId"] = bad;

            let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

            assert_eq!(
                prepared.refusal.as_deref(),
                Some("a start's saved session id is not valid")
            );
        }

        let mut input = start_input("claude", "f1");

        input["forkSessionId"] = json!("sess_1");
        input["nativeSessionId"] = json!("sess_2");

        let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

        assert!(prepared.command.is_none());
        assert_eq!(
            prepared.refusal.as_deref(),
            Some("a start loads a saved session or forks one, not both")
        );

        // The pair is checked all the same: a session to fork opens nothing for an unapproved pair.
        let mut input = start_input("claude", "elsewhere");

        input["forkSessionId"] = json!("sess_1");

        assert!(state
            .acp_prepare(&call("acp_start", input))
            .unwrap()
            .command
            .is_none());
    }

    fn clone_input(folder: &str, repo: &str) -> Value {
        json!({ "folderId": folder, "repo": repo })
    }

    #[test]
    fn a_clone_in_an_approved_folder_gets_its_path_from_the_approval_and_its_name_from_the_repository(
    ) {
        let (state, _dir, _) = state("clone");
        let mut input = clone_input("f1", "https://github.com/anolilab/neore");

        input["folderPath"] = json!("/etc");
        input["directory"] = json!("../../escape");

        let prepared = state.acp_prepare(&call("acp_clone", input)).unwrap();

        assert_eq!(
            prepared.command,
            Some(AcpCommand::Clone {
                directory: "neore".into(),
                folder_id: "f1".into(),
                folder_label: "neore".into(),
                folder_path: "/home/me/neore".into(),
                url: "https://github.com/anolilab/neore.git".into(),
            })
        );
    }

    #[test]
    fn a_clone_is_refused_for_an_unshared_folder_a_bad_address_or_a_missing_field() {
        let (state, _dir, _) = state("clone-refused");

        for (input, reason) in [
            (
                clone_input("someone-elses-folder", "https://github.com/a/b"),
                "not approved on this computer",
            ),
            (
                clone_input("f1", "git@github.com:a/b.git"),
                "a clone names a repository by its https address",
            ),
            (
                clone_input("f1", "https://example.com/a/b"),
                "that host is not one a clone may name",
            ),
            (
                json!({ "repo": "https://github.com/a/b" }),
                "a clone names a folder",
            ),
            (json!({ "folderId": "f1" }), "a clone names a repository"),
        ] {
            let prepared = state.acp_prepare(&call("acp_clone", input)).unwrap();

            assert!(prepared.command.is_none());
            assert_eq!(prepared.refusal.as_deref(), Some(reason));
        }
    }

    fn commit_input(folder: &str, message: &str) -> Value {
        json!({ "folderId": folder, "message": message, "paths": ["src/a.ts", "README.md"] })
    }

    #[test]
    fn a_commit_in_an_approved_folder_gets_its_path_from_the_approval_and_nothing_else_from_the_call(
    ) {
        let (state, _dir, _) = state("commit");
        let mut input = commit_input("f1", "fix: one thing\n\nWhy.\n");

        input["folderPath"] = json!("/etc");
        input["branch"] = json!("main");
        input["remote"] = json!("https://example.com/x/y");
        input["force"] = json!(true);

        let prepared = state.acp_prepare(&call("acp_commit", input)).unwrap();

        assert_eq!(
            prepared.command,
            Some(AcpCommand::Commit {
                folder_id: "f1".into(),
                folder_label: "neore".into(),
                folder_path: "/home/me/neore".into(),
                message: "fix: one thing\n\nWhy.".into(),
                paths: vec!["src/a.ts".into(), "README.md".into()],
                plan_token: None,
                worktree: None,
            })
        );
    }

    #[test]
    fn a_plan_of_a_commit_needs_no_message_and_a_commit_of_it_names_a_whole_token() {
        let (state, _dir, _) = state("commit-plan");
        let token = "0123456789abcdef".repeat(2);

        let plan = state
            .acp_prepare(&call(
                "acp_commit",
                json!({ "folderId": "f1", "paths": ["a.txt"], "plan": true }),
            ))
            .unwrap();

        assert_eq!(
            plan.command,
            Some(AcpCommand::CommitPlan {
                folder_id: "f1".into(),
                folder_label: "neore".into(),
                folder_path: "/home/me/neore".into(),
                paths: vec!["a.txt".into()],
                worktree: None,
            })
        );

        let mut input = commit_input("f1", "fix: x");

        input["planToken"] = json!(token);

        let commit = state.acp_prepare(&call("acp_commit", input)).unwrap();

        assert!(matches!(
            commit.command,
            Some(AcpCommand::Commit { plan_token: Some(ref named), .. }) if *named == token
        ));

        for (key, value) in [
            ("plan", json!(false)),
            ("plan", json!("true")),
            ("planToken", json!("")),
            ("planToken", json!("0123")),
            ("planToken", json!(token.to_uppercase())),
            ("planToken", json!(7)),
        ] {
            let mut input = commit_input("f1", "fix: x");

            input[key] = value.clone();

            let refused = state.acp_prepare(&call("acp_commit", input)).unwrap();

            assert_eq!(refused.command, None, "{key}: {value}");
        }
    }

    #[test]
    fn a_commit_is_refused_for_an_unshared_folder_a_bad_message_or_a_missing_field() {
        let (state, _dir, _) = state("commit-refused");

        for (input, reason) in [
            (
                commit_input("someone-elses-folder", "fix: x"),
                "not approved on this computer",
            ),
            (commit_input("f1", "  \n"), "a commit has a message"),
            (
                commit_input("f1", "a\u{7}b"),
                "a commit message is plain text",
            ),
            (
                commit_input("f1", &"a".repeat(crate::acp_commit::MESSAGE_MAX + 1)),
                "that commit message is too long",
            ),
            (
                json!({ "message": "fix: x", "paths": ["a"] }),
                "a commit names a folder",
            ),
            (
                json!({ "folderId": "f1", "paths": ["a"] }),
                "a commit has a message",
            ),
            (
                json!({ "folderId": "f1", "message": "fix: x" }),
                "a commit names the files it stages",
            ),
            (
                json!({ "folderId": "f1", "message": "fix: x", "paths": ["../x"] }),
                "a commit stages plain paths inside the repository",
            ),
            (
                json!({ "folderId": "f1", "message": "fix: x", "paths": ["a", 7] }),
                "a commit stages plain paths inside the repository",
            ),
        ] {
            let prepared = state.acp_prepare(&call("acp_commit", input)).unwrap();

            assert!(prepared.command.is_none());
            assert_eq!(prepared.refusal.as_deref(), Some(reason));
        }
    }

    #[test]
    fn only_a_commit_signs_a_detail_and_the_detail_must_be_one_short_line() {
        let (state, _dir, _) = state("commit-detail");
        let commit = call("acp_commit", commit_input("f1", "fix: x"));
        let signed = result_of(
            &state
                .acp_sign_detail(&commit, "feature\tabc123\thttps://github.com/a/b.git")
                .unwrap(),
        );

        assert_eq!(signed["status"], "completed");
        assert_eq!(
            signed["output"],
            "feature\tabc123\thttps://github.com/a/b.git"
        );
        assert!(state.acp_sign_detail(&commit, "two\nlines").is_err());
        assert!(state
            .acp_sign_detail(
                &call("acp_clone", clone_input("f1", "https://github.com/a/b")),
                "x"
            )
            .is_err());
    }

    #[test]
    fn a_plan_of_the_most_files_is_signed_whole_as_the_call_s_one_line() {
        let (state, _dir, _) = state("commit-plan-sign");
        let paths: Vec<String> = (0..crate::acp_commit::PATHS_MAX)
            .map(|index| format!("f{index}"))
            .collect();
        let plan = call(
            "acp_commit",
            json!({ "folderId": "f1", "paths": paths, "plan": true }),
        );
        // The longest answer: every file renamed from one far down the list.
        let states = vec!["R199"; crate::acp_commit::PATHS_MAX].join(",");
        let line = format!("plan\t{}\t{states}", "0a".repeat(16));

        let signed = result_of(&state.acp_sign_detail(&plan, &line).unwrap());

        assert_eq!(signed["status"], "completed");
        assert_eq!(signed["output"], line.as_str());
    }

    fn restore_input(dry_run: bool) -> Value {
        let id = format!("ckpt_{}", "0a".repeat(20));

        if dry_run {
            json!({ "checkpointId": id, "dryRun": true, "folderId": "f1" })
        } else {
            json!({
                "checkpointId": id, "dryRun": false, "folderId": "f1",
                "planToken": "b".repeat(64), "selected": [3, 0, 7]
            })
        }
    }

    fn checkpoints_on_for_f1(settings: &mut Settings) {
        settings.folder_features.insert(
            "f1".into(),
            crate::acp_worktree::FolderFeatures {
                checkpoints: true,
                ..Default::default()
            },
        );
    }

    #[test]
    fn a_restore_takes_its_folder_from_the_approval_and_only_while_the_switch_is_on() {
        let (on, _dir, _) = state_with("restore-ok", checkpoints_on_for_f1);

        for dry_run in [true, false] {
            let prepared = on
                .acp_prepare(&call("acp_restore", restore_input(dry_run)))
                .unwrap();

            assert_eq!(
                prepared.command,
                Some(AcpCommand::Restore {
                    block: None,
                    checkpoint_id: format!("ckpt_{}", "0a".repeat(20)),
                    dry_run,
                    folder_id: "f1".into(),
                    folder_label: "neore".into(),
                    folder_path: "/home/me/neore".into(),
                    plan_token: (!dry_run).then(|| "b".repeat(64)),
                    redo: false,
                    selected: if dry_run { vec![] } else { vec![0, 3, 7] },
                    worktree: None,
                })
            );
        }

        let (off, _dir, _) = state("restore-off");
        let refused = off
            .acp_prepare(&call("acp_restore", restore_input(true)))
            .unwrap();

        assert!(refused.command.is_none());
        assert_eq!(refused.refusal.as_deref(), Some("not_enabled"));
    }

    #[test]
    fn a_restore_may_name_one_block_by_its_fingerprint_and_nothing_beside_it() {
        let (state, _dir, _) = state_with("restore-block", checkpoints_on_for_f1);
        let block = "c".repeat(64);
        let input = |change: &dyn Fn(&mut Value)| {
            let mut input = restore_input(true);

            input["dryRun"] = json!(false);
            input["block"] = json!(block);
            change(&mut input);
            input
        };

        for redo in [false, true] {
            let prepared = state
                .acp_prepare(&call(
                    "acp_restore",
                    input(&|input| {
                        if redo {
                            input["redo"] = json!(true);
                        }
                    }),
                ))
                .unwrap();

            assert!(
                matches!(
                    prepared.command,
                    Some(AcpCommand::Restore { block: Some(ref named), dry_run: false, plan_token: None, redo: said, ref selected, .. })
                        if *named == block && said == redo && selected.is_empty()
                ),
                "{:?}",
                prepared.command
            );
        }

        for (change, reason) in [
            (
                input(&|input| input["block"] = json!("src/a.ts")),
                "a block is named by its fingerprint",
            ),
            (
                input(&|input| input["block"] = json!("C".repeat(64))),
                "a block is named by its fingerprint",
            ),
            (
                input(&|input| input["dryRun"] = json!(true)),
                "a block is undone at once, with no plan",
            ),
            (
                input(&|input| input["planToken"] = json!("b".repeat(64))),
                "a block is undone at once, with no plan",
            ),
            (
                input(&|input| input["selected"] = json!([0])),
                "a block is undone at once, with no plan",
            ),
            (
                input(&|input| input["redo"] = json!("yes")),
                "a block is undone or put back",
            ),
            (
                input(&|input| {
                    input.as_object_mut().unwrap().remove("block");
                    input["redo"] = json!(true);
                }),
                "only a block is put back",
            ),
        ] {
            let prepared = state
                .acp_prepare(&call("acp_restore", change.clone()))
                .unwrap();

            assert!(prepared.command.is_none(), "{change}");
            assert_eq!(prepared.refusal.as_deref(), Some(reason), "{change}");
        }
    }

    #[test]
    fn a_restore_is_refused_for_anything_but_ids_and_ticked_rows() {
        let (state, _dir, _) = state_with("restore-refused", checkpoints_on_for_f1);
        let with = |change: &dyn Fn(&mut Value), dry_run: bool| {
            let mut input = restore_input(dry_run);

            change(&mut input);
            input
        };
        let cases: Vec<(Value, &str)> = vec![
            (
                with(&|input| input["path"] = json!("src/a.ts"), true),
                "a restore names ids and ticked rows, never a path",
            ),
            (
                with(&|input| input["paths"] = json!(["a"]), true),
                "a restore names ids and ticked rows, never a path",
            ),
            (
                with(&|input| input["folderId"] = json!("elsewhere"), true),
                "not approved on this computer",
            ),
            (
                with(
                    &|input| input["checkpointId"] = json!("ckpt_../../etc"),
                    true,
                ),
                "a restore names a checkpoint",
            ),
            (
                with(&|input| input["dryRun"] = json!("yes"), true),
                "a restore is a dry run or an apply",
            ),
            (
                with(&|input| input["worktreeId"] = json!("../x"), true),
                "not approved on this computer",
            ),
            (
                with(&|input| input["planToken"] = json!("c".repeat(64)), true),
                "a dry run carries no plan",
            ),
            (
                with(&|input| input["selected"] = json!([0]), true),
                "a dry run carries no plan",
            ),
            (
                with(
                    &|input| {
                        input.as_object_mut().unwrap().remove("planToken");
                    },
                    false,
                ),
                "an apply names its plan",
            ),
            (
                with(&|input| input["planToken"] = json!("short"), false),
                "an apply names its plan",
            ),
            (
                with(
                    &|input| {
                        input.as_object_mut().unwrap().remove("selected");
                    },
                    false,
                ),
                "an apply names the rows that were ticked",
            ),
            (
                with(&|input| input["selected"] = json!(["a/b"]), false),
                "an apply names rows of its plan",
            ),
            (
                with(&|input| input["selected"] = json!([200]), false),
                "an apply names rows of its plan",
            ),
            (
                with(&|input| input["selected"] = json!([-1]), false),
                "an apply names rows of its plan",
            ),
            (
                with(&|input| input["selected"] = json!([1, 1]), false),
                "an apply names each row once",
            ),
            (json!("folder"), "a restore names a folder and a checkpoint"),
        ];

        for (input, reason) in cases {
            let prepared = state
                .acp_prepare(&call("acp_restore", input.clone()))
                .unwrap();

            assert!(prepared.command.is_none(), "{input}");
            assert_eq!(prepared.refusal.as_deref(), Some(reason), "{input}");
        }
    }

    #[test]
    fn only_a_restore_signs_a_list_and_a_list_that_is_not_the_closed_shape_signs_nothing() {
        let (state, _dir, _) = state_with("restore-list", checkpoints_on_for_f1);
        let restore = call("acp_restore", restore_input(true));
        let plan = json!({
            "paths": [{ "conflict": false, "edited": true, "op": "restore", "path": "src/a.ts" }],
            "phrase": "planned", "token": "d".repeat(64)
        })
        .to_string();
        let signed = result_of(&state.acp_sign_list(&restore, &plan).unwrap());

        assert_eq!(signed["status"], "completed");

        let carried: Value = serde_json::from_str(signed["output"].as_str().unwrap()).unwrap();

        assert_eq!(carried["paths"][0]["path"], "src/a.ts");
        assert!(state
            .acp_sign_list(&restore, r#"{"phrase":"planned","token":"x"}"#)
            .is_err());
        assert!(state
            .acp_sign_list(&call("acp_commit", commit_input("f1", "fix: x")), &plan)
            .is_err());
        // A plan never reaches the audit log: only a refusal writes its (fixed) reason there.
        assert!(!state.audit_tail().join("\n").contains("src/a.ts"));
    }

    #[cfg(unix)]
    #[test]
    fn the_checkpoint_writer_takes_its_folder_from_the_approval_and_only_while_the_switch_is_on() {
        let folder = TestDir::new("acp-call-writer-folder").canonical();
        let outside = TestDir::new("acp-call-writer-outside").canonical();
        let path = folder.to_string_lossy().into_owned();
        let on = |settings: &mut Settings| {
            settings.acp_consents[0].folder_path = path.clone();
            checkpoints_on_for_f1(settings);
        };
        let (state, _dir, _) = state_with("writer-on", on);
        let off_path = path.clone();
        let (off, _dir_off, _) = state_with("writer-off", move |settings| {
            settings.acp_consents[0].folder_path = off_path;
        });

        std::fs::write(outside.join("keep.txt"), "untouched").unwrap();

        state
            .checkpoint_write_file("f1", None, "a/b.txt", b"hi", false, "absent")
            .unwrap();
        assert_eq!(std::fs::read(folder.join("a/b.txt")).unwrap(), b"hi");
        assert!(state
            .checkpoint_stat("f1", None, "a/b.txt")
            .unwrap()
            .is_some());
        assert!(state
            .checkpoint_stat("f1", None, "a/none.txt")
            .unwrap()
            .is_none());

        // The switch is the folder's own, read at every write; a folder the person did not approve, or a malformed worktree id, is outside.
        assert_eq!(
            off.checkpoint_write_file("f1", None, "c.txt", b"x", false, "any"),
            Err("not_enabled".into())
        );
        assert_eq!(
            state.checkpoint_write_file("nope", None, "c.txt", b"x", false, "any"),
            Err("outside_folder".into())
        );
        assert_eq!(
            state.checkpoint_write_file("f1", Some("../x"), "c.txt", b"x", false, "any"),
            Err("outside_folder".into())
        );
        assert!(!folder.join("c.txt").exists());

        // A link in the folder that leads out is refused, whatever a plan says.
        std::os::unix::fs::symlink(&*outside, folder.join("out")).unwrap();
        assert_eq!(
            state.checkpoint_write_file("f1", None, "out/x.txt", b"x", false, "any"),
            Err("outside_folder".into())
        );
        assert_eq!(
            state.checkpoint_remove("f1", None, "out/keep.txt", "any"),
            Err("outside_folder".into())
        );
        assert_eq!(
            std::fs::read_to_string(outside.join("keep.txt")).unwrap(),
            "untouched"
        );

        // A stale stamp, a secret name and a bad stamp text are refused with their phrases.
        assert_eq!(
            state.checkpoint_write_file("f1", None, "a/b.txt", b"x", false, "absent"),
            Err("changed".into())
        );
        assert_eq!(
            state.checkpoint_write_file("f1", None, ".env", b"x", false, "any"),
            Err("secret".into())
        );
        assert_eq!(
            state.checkpoint_write_file("f1", None, "d.txt", b"x", false, "{not json"),
            Err("path".into())
        );
    }

    #[test]
    fn a_start_cannot_carry_its_own_path() {
        let (state, _dir, _) = state("no-path");
        let mut input = start_input("claude", "f1");

        input["folderPath"] = json!("/etc");

        let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Start { ref folder_path, .. }) if folder_path == "/home/me/neore"
        ));
    }

    #[test]
    fn a_redelivered_call_prepares_again_because_no_nonce_is_spent() {
        let (state, _dir, _) = state("redelivery");
        let signed = call(
            "acp_send",
            json!({ "sessionId": "s1", "turnId": "u1", "text": "hi" }),
        );

        assert!(state.acp_prepare(&signed).unwrap().command.is_some());
        assert!(state.acp_prepare(&signed).unwrap().command.is_some());
        assert_eq!(
            result_of(&state.acp_sign(&signed, "accepted").unwrap())["status"],
            "completed"
        );
    }

    #[test]
    fn commands_name_what_they_act_on_or_are_refused() {
        let (state, _dir, _) = state("malformed");

        for (tool, input) in [
            ("acp_cancel", json!({ "sessionId": "s1" })),
            (
                "acp_send",
                json!({ "sessionId": "s1", "turnId": "u1", "text": "  " }),
            ),
            ("acp_send", json!({ "sessionId": "s1", "turnId": "u1" })),
            (
                "acp_permission_answer",
                json!({ "sessionId": "s1", "requestId": "r1" }),
            ),
            ("acp_start", json!({ "sessionId": "s1" })),
            ("acp_set_config", json!({ "sessionId": "s1" })),
            ("acp_set_config", json!({ "valueId": "v1" })),
            (
                "acp_set_config",
                json!({ "sessionId": "s1", "valueId": "" }),
            ),
            (
                "acp_set_config",
                json!({ "sessionId": "s1", "valueId": "v".repeat(ID_MAX + 1) }),
            ),
            (
                "acp_set_config",
                json!({ "sessionId": "s1", "valueId": "v1", "optionId": 7 }),
            ),
            (
                "acp_set_config",
                json!({ "sessionId": "s1", "valueId": "v1", "optionId": "o".repeat(ID_MAX + 1) }),
            ),
        ] {
            let prepared = state.acp_prepare(&call(tool, input)).unwrap();

            assert!(prepared.command.is_none(), "{tool}");
            assert!(prepared.refusal.is_some(), "{tool}");
        }
    }

    #[test]
    fn an_option_change_names_a_session_a_value_and_optionally_an_option() {
        let (state, _dir, _) = state("set-config");

        for (input, option) in [
            (
                json!({ "sessionId": "s1", "valueId": "deep", "optionId": "model" }),
                Some("model"),
            ),
            (json!({ "sessionId": "s1", "valueId": "code" }), None),
            (
                json!({ "sessionId": "s1", "valueId": "code", "optionId": null }),
                None,
            ),
        ] {
            let prepared = state.acp_prepare(&call("acp_set_config", input)).unwrap();

            assert_eq!(
                prepared.command,
                Some(AcpCommand::SetConfig {
                    option_id: option.map(str::to_owned),
                    session_id: "s1".into(),
                    value_id: if option.is_some() { "deep" } else { "code" }.into(),
                })
            );
            assert!(prepared.refusal.is_none());
        }

        // Signed like any command: the result is `accepted` and the call can be redelivered under the same envelope.
        let signed = call(
            "acp_set_config",
            json!({ "sessionId": "s1", "valueId": "deep", "optionId": "model" }),
        );

        assert!(state.acp_prepare(&signed).is_ok());
        assert_eq!(
            result_of(&state.acp_sign(&signed, "accepted").unwrap())["status"],
            "completed"
        );
        assert_eq!(
            result_of(
                &state
                    .acp_sign(&signed, "the agent does not offer that choice")
                    .unwrap()
            )["status"],
            "failed"
        );

        // A forged signature is no command at all.
        let mut forged = call(
            "acp_set_config",
            json!({ "sessionId": "s1", "valueId": "deep" }),
        );

        forged.signature = "0".repeat(64);
        assert!(state.acp_prepare(&forged).is_err());
    }

    fn send_input(context: Value) -> Value {
        json!({ "sessionId": "s1", "turnId": "u1", "text": "hi", "context": context })
    }

    fn send_refusal(state: &DeviceState, input: Value) -> Option<String> {
        let prepared = state.acp_prepare(&call("acp_send", input)).unwrap();

        if prepared.refusal.is_some() {
            assert!(prepared.command.is_none());
        }

        prepared.refusal
    }

    #[test]
    fn a_send_carries_a_valid_context_beside_its_text_when_the_switch_is_on() {
        let (state, _dir, _) = state_with_context("context", true);
        let context = "Rules\n\tuse tabs\r\n\u{e9}".to_owned();
        let prepared = state
            .acp_prepare(&call("acp_send", send_input(json!(context))))
            .unwrap();

        assert_eq!(
            prepared.command,
            Some(AcpCommand::Send {
                as_written: false,
                context: Some(context),
                hold_to_asking: false,
                key_words: false,
                keep_standing: false,
                session_id: "s1".into(),
                steer_report: false,
                steer_turn_id: None,
                text: "hi".into(),
                turn_id: "u1".into(),
            })
        );

        // Exactly the cap, counted in UTF-8 bytes (32,768 two-byte characters), is kept as sent.
        let longest = "\u{e9}".repeat(HOST_CONTEXT_MAX_BYTES / 2);

        assert_eq!(longest.len(), HOST_CONTEXT_MAX_BYTES);
        assert_eq!(
            state
                .acp_prepare(&call("acp_send", send_input(json!(longest.clone()))))
                .unwrap()
                .command,
            Some(AcpCommand::Send {
                as_written: false,
                context: Some(longest),
                hold_to_asking: false,
                key_words: false,
                keep_standing: false,
                session_id: "s1".into(),
                steer_report: false,
                steer_turn_id: None,
                text: "hi".into(),
                turn_id: "u1".into(),
            })
        );
    }

    #[test]
    fn a_context_that_is_too_long_holds_a_control_character_or_is_not_text_is_refused() {
        let (state, _dir, _) = state_with_context("context-refused", true);
        // One byte over the cap, and under it in characters: the cap counts bytes.
        let over = format!("{}x", "\u{e9}".repeat(HOST_CONTEXT_MAX_BYTES / 2));

        let too_long = "a send's guidance is too long";
        let control = "a send's guidance holds a control character";
        let not_text = "a send's guidance is not text";

        for (context, expected) in [
            (json!(over), too_long),
            (json!("x".repeat(HOST_CONTEXT_MAX_BYTES + 1)), too_long),
            (json!("a\0b"), control),
            (json!("a\u{1b}[31mb"), control),
            (json!("a\u{7f}b"), control),
            (json!("a\u{85}b"), control),
            (json!(7), not_text),
            (json!(true), not_text),
            (json!(["a"]), not_text),
            (json!({ "text": "a" }), not_text),
        ] {
            let reason = send_refusal(&state, send_input(context.clone()));

            // One of three fixed phrases, whole: a reason never quotes the context.
            assert_eq!(reason.as_deref(), Some(expected), "{context}");
        }
    }

    #[test]
    fn a_context_is_refused_with_a_fixed_reason_while_the_switch_is_off() {
        let (state, _dir, _) = state("context-off");

        for context in [json!("guidance"), json!(""), json!(7), json!(["a"])] {
            assert_eq!(
                send_refusal(&state, send_input(context)).as_deref(),
                Some(CONTEXT_OFF)
            );
        }

        // The refusal is signed like any other and fails the call visibly.
        let signed = call("acp_send", send_input(json!("guidance")));
        let result = result_of(&state.acp_sign(&signed, CONTEXT_OFF).unwrap());

        assert_eq!(result["status"], "failed");
        assert_eq!(result["error"], "refused: context_off");
    }

    #[test]
    fn a_send_without_a_context_is_unchanged_whatever_the_switch_says() {
        for on in [false, true] {
            let (state, _dir, _) = state_with_context(&format!("no-context-{on}"), on);

            for input in [
                json!({ "sessionId": "s1", "turnId": "u1", "text": "hi" }),
                json!({ "sessionId": "s1", "turnId": "u1", "text": "hi", "context": null }),
            ] {
                assert_eq!(
                    state.acp_prepare(&call("acp_send", input)).unwrap().command,
                    Some(AcpCommand::Send {
                        as_written: false,
                        context: None,
                        hold_to_asking: false,
                        key_words: false,
                        keep_standing: false,
                        session_id: "s1".into(),
                        steer_report: false,
                        steer_turn_id: None,
                        text: "hi".into(),
                        turn_id: "u1".into(),
                    })
                );
            }
        }

        // Nothing is added to the command a main process reads.
        assert_eq!(
            serde_json::to_value(AcpCommand::Send {
                as_written: false,
                context: None,
                hold_to_asking: false,
                key_words: false,
                keep_standing: false,
                session_id: "s1".into(),
                steer_report: false,
                steer_turn_id: None,
                text: "hi".into(),
                turn_id: "u1".into(),
            })
            .unwrap(),
            json!({ "kind": "send", "sessionId": "s1", "text": "hi", "turnId": "u1" })
        );
    }

    #[test]
    fn a_send_says_that_its_text_is_to_be_taken_as_written() {
        let (state, _dir, _) = state("as-written");

        for (said, expected) in [
            (json!(true), true),
            (json!(false), false),
            (json!(null), false),
        ] {
            let input =
                json!({ "sessionId": "s1", "turnId": "u1", "text": "hi", "asWritten": said });
            let command = state.acp_prepare(&call("acp_send", input)).unwrap().command;

            assert!(
                matches!(command, Some(AcpCommand::Send { as_written, .. }) if as_written == expected)
            );
            assert_eq!(
                serde_json::to_value(command).unwrap().get("asWritten"),
                expected.then_some(&json!(true))
            );
        }
    }

    #[test]
    fn a_send_says_that_it_is_taken_as_the_one_before_unless_its_text_is_to_be_taken_as_written() {
        let (state, _dir, _) = state("keep-standing");

        for (keep, as_written, expected) in [
            (json!(true), json!(null), true),
            (json!(true), json!(true), false),
            (json!("true"), json!(null), false),
            (json!(false), json!(null), false),
        ] {
            let input = json!({ "sessionId": "s1", "turnId": "u1", "text": "hi", "asWritten": as_written, "keepStanding": keep });
            let command = state
                .acp_prepare(&call("acp_send", input))
                .unwrap()
                .command
                .unwrap();

            assert_eq!(
                serde_json::to_value(command).unwrap().get("keepStanding"),
                expected.then_some(&json!(true))
            );
        }
    }

    #[test]
    fn a_send_says_that_its_agent_is_held_to_asking_whatever_else_it_says() {
        let (state, _dir, _) = state("hold-to-asking");

        for (held, as_written, keep, expected) in [
            (json!(true), json!(true), json!(null), true),
            (json!(true), json!(null), json!(true), true),
            (json!("true"), json!(null), json!(null), false),
            (json!(null), json!(null), json!(null), false),
        ] {
            let input = json!({ "sessionId": "s1", "turnId": "u1", "text": "hi", "asWritten": as_written, "holdToAsking": held, "keepStanding": keep });
            let command = state
                .acp_prepare(&call("acp_send", input))
                .unwrap()
                .command
                .unwrap();

            assert_eq!(
                serde_json::to_value(command).unwrap().get("holdToAsking"),
                expected.then_some(&json!(true))
            );
        }
    }

    #[test]
    fn a_send_says_that_it_brings_a_keys_words() {
        let (state, _dir, _) = state("key-words");

        for (given, expected) in [
            (json!(true), true),
            (json!("true"), false),
            (json!(null), false),
        ] {
            let input =
                json!({ "sessionId": "s1", "turnId": "u1", "text": "hi", "keyWords": given });
            let command = state
                .acp_prepare(&call("acp_send", input))
                .unwrap()
                .command
                .unwrap();

            assert_eq!(
                serde_json::to_value(command).unwrap().get("keyWords"),
                expected.then_some(&json!(true))
            );
        }
    }

    #[test]
    fn what_a_send_keeps_is_signed_with_its_text_and_its_chat() {
        let (state, _dir, _) = state("keep-signed");
        let signed = call(
            "acp_send",
            json!({ "sessionId": "s1", "turnId": "u1", "text": "Continue where you left off.", "keepStanding": true }),
        );

        assert!(state.acp_prepare(&signed).is_ok());

        for (from, to) in [
            ("Continue where you left off.", "@agent-x"),
            ("\"s1\"", "\"s2\""),
            ("keepStanding", "asWritten"),
        ] {
            let payload = signed.payload.replace(from, to);

            assert_ne!(payload, signed.payload);
            assert!(state
                .acp_prepare(&Signed {
                    payload,
                    signature: signed.signature.clone(),
                })
                .is_err());
        }
    }

    #[test]
    fn a_send_may_name_the_running_turn_it_adds_to_and_nothing_else_is_a_steer() {
        let (state, _dir, _) = state("steer");
        let prepared = state
            .acp_prepare(&call(
                "acp_send",
                json!({ "sessionId": "s1", "turnId": "u2", "text": "go left", "steer": { "turnId": "u1" } }),
            ))
            .unwrap();

        assert_eq!(
            prepared.command,
            Some(AcpCommand::Send {
                as_written: false,
                context: None,
                hold_to_asking: false,
                key_words: false,
                keep_standing: false,
                session_id: "s1".into(),
                steer_report: false,
                steer_turn_id: Some("u1".into()),
                text: "go left".into(),
                turn_id: "u2".into(),
            })
        );

        // Null is no steer; anything but exactly the one key is refused, never run as a prompt.
        let plain = state
            .acp_prepare(&call(
                "acp_send",
                json!({ "sessionId": "s1", "turnId": "u2", "text": "hi", "steer": null }),
            ))
            .unwrap();

        assert!(matches!(
            plain.command,
            Some(AcpCommand::Send {
                steer_report: false,
                steer_turn_id: None,
                ..
            })
        ));

        for steer in [
            json!({}),
            json!({ "turnId": "" }),
            json!({ "turnId": 7 }),
            json!({ "turnId": "u1", "extra": true }),
            json!("u1"),
            json!(true),
        ] {
            let input = json!({ "sessionId": "s1", "turnId": "u2", "text": "hi", "steer": steer });

            assert!(send_refusal(&state, input).is_some(), "{steer}");
        }
    }

    #[test]
    fn a_steer_may_ask_to_be_reported_and_nothing_more() {
        let (state, _dir, _) = state("steer-report");
        let send = |steer: Value| {
            state.acp_prepare(&call(
                "acp_send",
                json!({ "sessionId": "s1", "turnId": "u2", "text": "go left", "steer": steer }),
            ))
        };

        assert!(matches!(
            send(json!({ "turnId": "u1", "report": true }))
                .unwrap()
                .command,
            Some(AcpCommand::Send {
                steer_report: true,
                steer_turn_id: Some(_),
                ..
            })
        ));
        // Never a way to say "no" with a value, a second key, or a flag with no turn.
        for refused in [
            json!({ "turnId": "u1", "report": false }),
            json!({ "turnId": "u1", "report": "yes" }),
            json!({ "turnId": "u1", "report": true, "extra": 1 }),
            json!({ "report": true }),
        ] {
            assert_eq!(
                send_refusal(
                    &state,
                    json!({ "sessionId": "s1", "turnId": "u2", "text": "go left", "steer": refused })
                )
                .as_deref(),
                Some("a steer names the running turn by its id and nothing else")
            );
        }
    }

    #[test]
    fn a_steer_carries_no_guidance() {
        let (state, _dir, _) = state_with_context("steer-context", true);
        let input = json!({ "sessionId": "s1", "turnId": "u2", "text": "hi", "context": "g", "steer": { "turnId": "u1" } });

        assert_eq!(
            send_refusal(&state, input).as_deref(),
            Some("a steer carries no guidance")
        );
    }

    #[test]
    fn the_prompt_is_still_checked_when_a_context_is_valid() {
        let (state, _dir, _) = state_with_context("context-text", true);

        assert_eq!(
            send_refusal(
                &state,
                json!({ "sessionId": "s1", "turnId": "u1", "text": "  ", "context": "guidance" })
            )
            .as_deref(),
            Some("a send names a session and a turn and carries a prompt")
        );
    }

    #[test]
    fn only_the_local_window_can_switch_context_on_and_the_manifest_reports_it() {
        let (state, _dir, _) = state("context-manifest");
        let report = |state: &DeviceState| -> Value {
            serde_json::from_str(&state.manifest().unwrap().payload).unwrap()
        };

        let manifest = report(&state);

        assert_eq!(
            manifest["protocol"],
            crate::envelope::BACKEND_PROTOCOL_VERSION
        );
        assert_eq!(manifest["acpContext"], false);
        assert_eq!(manifest["codexSearchOff"], true);
        assert!(!state.settings_view().acp_context);

        state
            .settings_update(serde_json::from_value(json!({ "acpContext": true })).unwrap())
            .unwrap();

        assert_eq!(report(&state)["acpContext"], true);
        assert!(state.settings_view().acp_context);
        assert!(state.settings().acp_context);
        // A context is now accepted; a call cannot have changed the setting by carrying one.
        assert!(send_refusal(&state, send_input(json!("guidance"))).is_none());

        state
            .settings_update(serde_json::from_value(json!({ "acpContext": false })).unwrap())
            .unwrap();

        assert_eq!(report(&state)["acpContext"], false);
        assert_eq!(
            send_refusal(&state, send_input(json!("guidance"))).as_deref(),
            Some(CONTEXT_OFF)
        );
    }

    #[test]
    fn an_update_that_leaves_the_switch_out_keeps_it() {
        let (state, _dir, _) = state_with_context("context-kept", true);

        state
            .settings_update(serde_json::from_value(json!({ "allowRules": [] })).unwrap())
            .unwrap();

        assert!(state.settings().acp_context);
    }

    #[test]
    fn a_cancel_keeps_the_queue_only_when_it_says_so() {
        let (state, _dir, _) = state("keep-queue");

        for (input, keep) in [
            (json!({ "sessionId": "s1", "turnId": "u1" }), false),
            (
                json!({ "sessionId": "s1", "turnId": "u1", "keepQueue": false }),
                false,
            ),
            (
                json!({ "sessionId": "s1", "turnId": "u1", "keepQueue": "yes" }),
                false,
            ),
            (
                json!({ "sessionId": "s1", "turnId": "u1", "keepQueue": true }),
                true,
            ),
        ] {
            let prepared = state.acp_prepare(&call("acp_cancel", input)).unwrap();

            assert_eq!(
                prepared.command,
                Some(AcpCommand::Cancel {
                    keep_queue: keep,
                    session_id: "s1".into(),
                    turn_id: "u1".into()
                })
            );
        }
    }

    #[test]
    fn a_device_tool_or_a_call_for_another_device_is_not_a_command() {
        let (state, _dir, _) = state("not-a-command");

        assert!(state.acp_prepare(&call("fs_read", json!({}))).is_err());

        let other = envelope::sign_value(
            &secret(),
            Domain::Call,
            &json!({
                "v": 1, "kind": "call", "callId": "c1", "deviceId": "dev2", "tool": "acp_cancel",
                "input": { "sessionId": "s1", "turnId": "u1" }, "threadId": "t1", "threadTitle": "T",
                "taintedBy": [], "issuedAt": 1, "expiresAt": now_ms() + 60_000, "nonce": "n1"
            }),
        );

        assert!(state.acp_prepare(&other).is_err());
        assert!(state.acp_sign(&other, "accepted").is_err());
        // The generic path refuses them too, so a command cannot be run as a tool.
        assert!(state
            .execute(&call(
                "acp_cancel",
                json!({ "sessionId": "s1", "turnId": "u1" })
            ))
            .is_err());
    }

    #[test]
    fn an_unsigned_or_expired_command_is_refused() {
        let (state, _dir, _) = state("expired");
        let mut forged = call("acp_cancel", json!({ "sessionId": "s1", "turnId": "u1" }));

        forged.signature = "0".repeat(64);
        assert!(state.acp_prepare(&forged).is_err());

        let expired = envelope::sign_value(
            &secret(),
            Domain::Call,
            &json!({
                "v": 1, "kind": "call", "callId": "c1", "deviceId": "dev1", "tool": "acp_cancel",
                "input": { "sessionId": "s1", "turnId": "u1" }, "threadId": "t1", "threadTitle": "T",
                "taintedBy": [], "issuedAt": 1, "expiresAt": 2, "nonce": "n1"
            }),
        );

        assert!(state.acp_prepare(&expired).is_err());
    }

    #[test]
    fn the_manifest_offers_labels_and_ids_never_a_path() {
        let (state, _dir, _) = state("offers");
        let offers = state.acp_offers();

        assert_eq!(
            offers,
            vec![json!({
                "agentKey": "claude", "agentLabel": "Claude Code", "folderId": "f1", "folderLabel": "neore"
            })]
        );
        assert!(!serde_json::to_string(&offers).unwrap().contains("/home/me"));
    }

    #[test]
    fn a_remote_answer_closes_the_local_prompt_and_a_second_one_is_already_answered() {
        use crate::acp_permission::{OfferedOption, PermissionRequest, ALREADY_ANSWERED};

        let (state, _dir, events) = state("remote-answer");
        let state = Arc::new(state);
        let waiting = Arc::clone(&state);
        let handle = std::thread::spawn(move || {
            waiting.acp_permission_ask(PermissionRequest {
                agent_label: "Claude Code".into(),
                command: None,
                details: "{}".into(),
                details_complete: true,
                folder: "neore".into(),
                local_only: false,
                plan: None,
                options: vec![OfferedOption {
                    kind: "allow_once".into(),
                    name: "Yes".into(),
                    option_id: "y".into(),
                }],
                request_id: "r1".into(),
                session_id: "s1".into(),
                target: None,
                terminal: false,
                tool: "Run tests".into(),
                tool_kind: "execute".into(),
            })
        });

        // The prompt is showing.
        while state.acp_permissions().is_empty() {
            std::thread::yield_now();
        }

        state.acp_permission_answer_remote("s1", "r1", "y").unwrap();

        assert!(state.acp_permissions().is_empty());
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, Event::AcpPermissionsChanged)));
        assert_eq!(
            handle.join().unwrap(),
            crate::acp_permission::Outcome::Selected {
                option_id: "y".into()
            }
        );
        assert_eq!(
            state
                .acp_permission_answer_remote("s1", "r1", "y")
                .unwrap_err(),
            ALREADY_ANSWERED
        );
    }

    #[test]
    fn a_prepared_call_carries_the_guidance_epoch_it_was_judged_under() {
        let (state, _dir, _) = state_with_context("context-epoch", true);
        let signed = call("acp_send", send_input(json!("guidance")));
        let first = state.acp_prepare(&signed).unwrap();

        assert_eq!(first.guidance_epoch, state.guidance_epoch(None));

        // Off and on again: the same switch value, a new epoch. A call prepared before it can tell at dispatch.
        for on in [false, true] {
            state
                .settings_update(serde_json::from_value(json!({ "acpContext": on })).unwrap())
                .unwrap();
        }

        let again = state.acp_prepare(&signed).unwrap();

        assert!(again.guidance_epoch > first.guidance_epoch);
        assert!(again.command.is_some());
        assert_eq!(again.guidance_epoch, state.guidance_epoch(None));
    }

    #[test]
    fn a_send_prepared_while_the_switch_was_on_is_refused_under_its_own_call_id_once_it_goes_off() {
        let (state, _dir, _) = state_with_context("context-redelivery", true);
        let signed = call("acp_send", send_input(json!("guidance")));
        let first = state.acp_prepare(&signed).unwrap();

        assert!(first.command.is_some());

        state
            .settings_update(serde_json::from_value(json!({ "acpContext": false })).unwrap())
            .unwrap();

        // The same signed call delivered again (a lapsed lease) is judged by the setting as it is now. Its refusal still
        // names the call, so the desktop can answer from the receipt it already holds before it reads the refusal: the
        // first outcome stands, and the switch decides new work only.
        let again = state.acp_prepare(&signed).unwrap();

        assert!(again.command.is_none());
        assert_eq!(again.refusal.as_deref(), Some(CONTEXT_OFF));
        assert_eq!(again.call_id, first.call_id);

        // The result of the first outcome is still signed for that call: signing checks the call, not the setting.
        let result = result_of(&state.acp_sign(&signed, "accepted").unwrap());

        assert_eq!(result["status"], "completed");
        assert_eq!(result["callId"], json!(first.call_id));
    }

    /// A call signed with the given `taintedBy` (any JSON, so a malformed shape can be tried) and its own id.
    fn tainted_call(tool: &str, input: Value, call_id: &str, tainted_by: Value) -> Signed {
        envelope::sign_value(
            &secret(),
            Domain::Call,
            &json!({
                "v": 1, "kind": "call", "callId": call_id, "deviceId": "dev1", "tool": tool,
                "input": input, "threadId": "t1", "threadTitle": "T", "taintedBy": tainted_by,
                "issuedAt": 1, "expiresAt": now_ms() + 60_000, "nonce": call_id
            }),
        )
    }

    fn send_to(session: &str) -> Value {
        json!({ "sessionId": session, "turnId": "u1", "text": "hi" })
    }

    /// Queues a request offering `options` (kind and option id) on its own thread, and returns once it shows: the
    /// request signals from `on_queued`, which runs when it is visible.
    fn ask_with(
        state: &Arc<DeviceState>,
        session: &str,
        request_id: &str,
        options: &[(&str, &str)],
    ) -> std::thread::JoinHandle<crate::acp_permission::Outcome> {
        use crate::acp_permission::{OfferedOption, PermissionRequest};

        let (queued, ready) = std::sync::mpsc::channel();
        let waiting = Arc::clone(state);
        let request = PermissionRequest {
            agent_label: "Claude Code".into(),
            command: None,
            details: "{}".into(),
            details_complete: true,
            folder: "neore".into(),
            local_only: false,
            plan: None,
            options: options
                .iter()
                .map(|(kind, option_id)| OfferedOption {
                    kind: (*kind).into(),
                    name: (*kind).into(),
                    option_id: (*option_id).into(),
                })
                .collect(),
            request_id: request_id.to_owned(),
            session_id: session.to_owned(),
            target: None,
            terminal: false,
            tool: "Run tests".into(),
            tool_kind: "execute".into(),
        };
        let handle = std::thread::spawn(move || {
            waiting.acp_permissions.ask(request, move |id| {
                queued.send(id).unwrap();
            })
        });

        ready
            .recv_timeout(std::time::Duration::from_secs(5))
            .expect("the request was queued");

        handle
    }

    /// A request that offers an allow-once ("y") and a reject-once ("n") option.
    fn ask_as(
        state: &Arc<DeviceState>,
        session: &str,
        request_id: &str,
    ) -> std::thread::JoinHandle<crate::acp_permission::Outcome> {
        ask_with(
            state,
            session,
            request_id,
            &[("allow_once", "y"), ("reject_once", "n")],
        )
    }

    fn id_of_session(state: &DeviceState, session: &str) -> u64 {
        state
            .acp_permissions()
            .iter()
            .find(|view| view.session_id == session)
            .map(|view| view.id)
            .unwrap()
    }

    #[test]
    fn a_tainted_send_marks_its_session_and_a_later_untainted_send_does_not_clear_it() {
        let (state, _dir, _) = state("taint-sticky");
        let state = Arc::new(state);
        let tainted = tainted_call("acp_send", send_to("s1"), "c1", json!(["files"]));
        let prepared = state.acp_prepare(&tainted).unwrap();

        assert!(prepared.command.is_some());
        assert_eq!(prepared.tainted_by, vec!["files".to_owned()]);

        // The next turn of the same session carries no taint of its own.
        let clean = tainted_call("acp_send", send_to("s1"), "c2", json!([]));

        assert!(state.acp_prepare(&clean).unwrap().command.is_some());

        let first = ask_as(&state, "s1", "r1");
        let second = ask_as(&state, "s1", "r2");
        let other = ask_as(&state, "s2", "r3");
        let view = state.acp_permissions();

        assert!(view
            .iter()
            .filter(|pending| pending.session_id == "s1")
            .all(|pending| !pending.batchable));
        assert!(view
            .iter()
            .filter(|pending| pending.session_id == "s2")
            .all(|pending| pending.batchable));

        // The two requests of the marked session cannot be approved together, and nothing was answered by trying.
        let ids: Vec<u64> = view
            .iter()
            .filter(|pending| pending.session_id == "s1")
            .map(|pending| pending.id)
            .collect();

        assert!(state.acp_permission_answer_batch(&ids).is_err());
        assert_eq!(state.acp_permissions().len(), 3);

        // The window can still answer each one, one at a time.
        state
            .acp_permission_answer(ids[0], "y")
            .expect("one request, answered in the window");
        state.acp_permission_decline(ids[1]).unwrap();

        // An untainted session's request still goes through a batch.
        assert_eq!(
            state
                .acp_permission_answer_batch(&[id_of_session(&state, "s2")])
                .unwrap(),
            1
        );

        for waiting in [first, second, other] {
            waiting.join().unwrap();
        }
    }

    #[test]
    fn a_session_is_open_only_after_a_verified_start_and_the_desktops_report() {
        let (state, _dir, _) = state_with("sessions-open", with_worktrees_on);

        // The report alone opens nothing.
        assert!(!state.acp_session_opened("s1"));
        assert!(state.acp_open_session("s1").is_none());

        let prepared = state
            .acp_prepare(&call(
                "acp_start",
                start_with_worktree(json!({ "id": "0a1b2c3d" })),
            ))
            .unwrap();

        assert!(prepared.command.is_some());
        // Prepared is not open: the agent has not started.
        assert!(state.acp_open_session("s1").is_none());
        assert!(state.acp_session_opened("s1"));

        let open = state.acp_open_session("s1").unwrap();

        assert_eq!(open.identity.agent_key, "claude");
        assert_eq!(open.identity.device_id, "dev1");
        assert_eq!(open.identity.folder_id, "f1");
        assert_eq!(open.identity.worktree_id.as_deref(), Some("0a1b2c3d"));
        assert!(state.acp_session_still_open("s1", open.serial));

        // Closed while a read holding the serial is in flight: the read finds the session gone.
        state.acp_session_closed("s1");
        assert!(state.acp_open_session("s1").is_none());
        assert!(!state.acp_session_still_open("s1", open.serial));
    }

    #[test]
    fn a_refused_start_announces_nothing() {
        let (state, _dir, _) = state("sessions-refused");

        assert!(state
            .acp_prepare(&call("acp_start", start_input("claude", "someone-elses")))
            .unwrap()
            .command
            .is_none());
        assert!(!state.acp_session_opened("s1"));
    }

    /// A call an API key made, as the backend signs it; `change` alters the envelope before it is signed.
    fn key_call(tool: &str, input: Value, change: impl FnOnce(&mut Value)) -> Signed {
        let mut envelope = json!({
            "v": 2, "kind": "call", "callId": "k1", "deviceId": "dev1", "tool": tool,
            "input": input, "threadId": "t1", "threadTitle": "T", "taintedBy": [],
            "origin": { "kind": "api_key", "name": "CI", "switchId": "on-1", "startsChat": true },
            "issuedAt": 1, "expiresAt": now_ms() + 60_000, "nonce": "k1"
        });

        change(&mut envelope);

        envelope::sign_value(&secret(), Domain::Call, &envelope)
    }

    fn key_origin(switch_id: &str) -> CallOrigin {
        CallOrigin {
            kind: OriginKind::ApiKey,
            leave_by: None,
            name: "CI".into(),
            source: None,
            starts_chat: false,
            switch_id: switch_id.into(),
        }
    }

    fn session_of(native_session_id: &str) -> OriginSession<'_> {
        OriginSession {
            agent_key: "claude",
            agent_name: "",
            is_first: false,
            call_id: "k0",
            folder: "/code/app",
            native_session_id,
            session_id: "s1",
        }
    }

    fn keys_on(settings: &mut Settings) {
        settings.key_starts = Some("on-1".into());
    }

    #[test]
    fn a_key_call_is_refused_while_the_switch_is_off_or_is_another_switch_on() {
        for (name, id) in [("key-off", None), ("key-other", Some("on-2".to_owned()))] {
            let (state, _dir, _) = state_with(name, |settings| settings.key_starts = id);
            let state = Arc::new(state);

            for (tool, input) in [
                ("acp_send", send_to("s1")),
                ("acp_start", start_input("claude", "f1")),
            ] {
                let prepared = state.acp_prepare(&key_call(tool, input, |_| {})).unwrap();

                assert!(prepared.command.is_none(), "{tool}");
                assert_eq!(prepared.refusal.as_deref(), Some(KEY_STARTS_OFF));
            }

            // What was refused marks nothing: the person's own session is as it was.
            let asked = ask_as(&state, "s1", "r1");

            state
                .acp_permission_answer_remote("s1", "r1", "y")
                .expect("the session is not marked");
            asked.join().unwrap();
        }
    }

    /// Whether another device may allow a request of the session.
    fn is_open_to_others(state: &Arc<DeviceState>, session: &str) -> bool {
        let asked = ask_as(state, session, "r1");
        let answer = state.acp_permission_answer_remote(session, "r1", "y");

        if answer.is_err() {
            state
                .acp_permission_answer(id_of_session(state, session), "y")
                .unwrap();
        }

        asked.join().unwrap();

        answer.is_ok()
    }

    #[test]
    fn a_prompt_of_a_key_marks_its_session_as_it_leaves_and_not_before() {
        let (state, _dir, _) = state_with("key-leaves", keys_on);
        let state = Arc::new(state);

        for (tool, input) in [
            ("acp_start", start_input("claude", "f1")),
            ("acp_send", send_to("s1")),
        ] {
            assert!(state
                .acp_prepare(&key_call(tool, input, |_| {}))
                .unwrap()
                .command
                .is_some());
        }

        // The desktop may still refuse it, for the agent's mode.
        assert!(is_open_to_others(&state, "s1"));

        // The switch is another one since: it stays, and marks nothing.
        assert_eq!(
            state.origin_prompt_leaves(&session_of("native"), &key_origin("on-0")),
            Some(KEY_STARTS_OFF)
        );
        assert!(is_open_to_others(&state, "s1"));
        assert_eq!(
            state.origin_prompt_leaves(&session_of("native"), &key_origin("on-1")),
            None
        );
        assert!(!is_open_to_others(&state, "s1"));
    }

    #[test]
    fn a_prompt_of_a_key_that_cannot_be_noted_stays() {
        let (state, _dir, _) = state_with("key-unnoted", keys_on);
        let state = Arc::new(state);

        assert_eq!(
            state.origin_prompt_leaves(&session_of(""), &key_origin("on-1")),
            Some(NOT_RECORDED)
        );
        assert!(is_open_to_others(&state, "s1"));
    }

    #[test]
    fn a_saved_session_a_key_wrote_to_is_marked_again_whatever_the_backend_signs() {
        let (state, _dir, _) = state_with("key-saved", keys_on);
        let state = Arc::new(state);

        assert_eq!(
            state.origin_prompt_leaves(&session_of("native"), &key_origin("on-1")),
            None
        );

        for (session, saved, resumed, open) in
            [("s2", "native", true, false), ("s3", "another", true, true)]
        {
            let mut input = start_input("claude", "f1");

            input["sessionId"] = json!(session);
            input["nativeSessionId"] = json!(saved);
            input["resumed"] = json!(resumed);
            assert!(state
                .acp_prepare(&call("acp_start", input))
                .unwrap()
                .command
                .is_some());
            assert_eq!(is_open_to_others(&state, session), open, "{saved}");
        }
    }

    #[test]
    fn a_typed_prompt_does_not_clear_what_a_key_sent() {
        for (name, tool, input) in [
            ("key-send", "acp_send", send_to("s1")),
            ("key-start", "acp_start", start_input("claude", "f1")),
        ] {
            let (state, _dir, _) = state_with(name, keys_on);
            let state = Arc::new(state);
            let prepared = state.acp_prepare(&key_call(tool, input, |_| {})).unwrap();

            assert_eq!(
                state.origin_prompt_leaves(&session_of("native"), &key_origin("on-1")),
                None
            );

            assert!(prepared.command.is_some(), "{:?}", prepared.refusal);
            assert_eq!(
                prepared.origin,
                Some(CallOrigin {
                    starts_chat: true,
                    ..key_origin("on-1")
                })
            );

            // The person types next, in the same session.
            assert!(state
                .acp_prepare(&call("acp_send", send_to("s1")))
                .unwrap()
                .origin
                .is_none());

            let asked = ask_as(&state, "s1", "r1");

            assert_eq!(
                state.acp_permission_answer_remote("s1", "r1", "y").err(),
                Some(crate::acp_permission::LOCAL_ONLY.to_owned())
            );
            let id = id_of_session(&state, "s1");

            assert!(state.acp_permission_answer_batch(&[id]).is_err());
            state.acp_permission_answer(id, "y").unwrap();
            asked.join().unwrap();
        }
    }

    #[test]
    fn an_origin_cannot_be_dropped_added_or_moved_to_another_call() {
        let (state, _dir, _) = state_with("key-shape", keys_on);
        let refused = |tool: &str, input: Value, change: fn(&mut Value)| {
            state.acp_prepare(&key_call(tool, input, change)).is_err()
        };
        let send = || send_to("s1");

        // The version says there is an origin, so a call without one is no call, and an older build reads version 1 alone.
        assert!(refused("acp_send", send(), |call| {
            call.as_object_mut().unwrap().remove("origin");
        }));
        assert!(refused("acp_send", send(), |call| call["v"] = json!(1)));
        assert!(refused("acp_send", send(), |call| call["origin"]["kind"] =
            json!("schedule")));
        assert!(refused("acp_send", send(), |call| call["origin"]["more"] =
            json!(true)));
        assert!(refused("acp_send", send(), |call| {
            call["origin"]["name"] = json!("a\nb");
        }));
        assert!(refused(
            "acp_permission_answer",
            json!({ "sessionId": "s1", "requestId": "r1", "optionId": "y" }),
            |_| {}
        ));
        assert!(refused(
            "acp_answer",
            json!({ "sessionId": "s1", "requestId": "r1", "action": "decline" }),
            |_| {}
        ));
        assert!(refused("shell_run", json!({ "command": "ls" }), |_| {}));
        assert!(!refused("acp_send", send(), |_| {}));
    }

    #[test]
    fn a_key_sends_no_steer_and_no_guidance_and_starts_only_what_was_approved() {
        let (state, _dir, _) = state_with("key-narrow", |settings| {
            keys_on(settings);
            settings.acp_context = true;
        });
        let refusal = |tool: &str, input: Value| {
            state
                .acp_prepare(&key_call(tool, input, |_| {}))
                .unwrap()
                .refusal
        };
        let mut steer = send_to("s1");
        steer["steer"] = json!({ "turnId": "u0" });
        let mut guided = send_to("s1");
        guided["context"] = json!("notes");
        let mut keeping = send_to("s1");
        keeping["keepStanding"] = json!(true);
        let mut held = send_to("s1");
        held["holdToAsking"] = json!(true);
        let mut words = send_to("s1");
        words["keyWords"] = json!(true);

        assert!(refusal("acp_send", held).is_some());
        assert!(refusal("acp_send", words).is_some());
        assert!(refusal("acp_send", keeping).is_some());
        assert!(refusal("acp_send", steer).is_some());
        assert!(refusal("acp_send", guided).is_some());
        assert_eq!(
            refusal("acp_start", start_input("claude", "another-folder")).as_deref(),
            Some("not approved on this computer")
        );
        assert_eq!(refusal("acp_start", start_input("claude", "f1")), None);
    }

    #[test]
    fn a_tainted_steer_marks_its_session_like_any_send() {
        let (state, _dir, _) = state("taint-steer");
        let state = Arc::new(state);
        let input = json!({ "sessionId": "s1", "turnId": "u2", "text": "go left", "steer": { "turnId": "u1" } });
        let prepared = state
            .acp_prepare(&tainted_call("acp_send", input, "c1", json!(["files"])))
            .unwrap();

        assert!(matches!(
            prepared.command,
            Some(AcpCommand::Send {
                steer_turn_id: Some(_),
                ..
            })
        ));
        assert_eq!(prepared.tainted_by, vec!["files".to_owned()]);

        let _asked = ask_as(&state, "s1", "r1");

        assert!(state
            .acp_permissions()
            .iter()
            .filter(|pending| pending.session_id == "s1")
            .all(|pending| !pending.batchable));
    }

    #[test]
    fn a_tainted_start_marks_its_session_before_any_send() {
        let (state, _dir, _) = state("taint-start");
        let state = Arc::new(state);
        let prepared = state
            .acp_prepare(&tainted_call(
                "acp_start",
                start_input("claude", "f1"),
                "c1",
                json!(["web", "device"]),
            ))
            .unwrap();

        assert!(prepared.command.is_some());

        let waiting = ask_as(&state, "s1", "r1");

        assert!(!state.acp_permissions()[0].batchable);
        state.acp_permission_cancel_session("s1");
        waiting.join().unwrap();
    }

    #[test]
    fn a_start_that_restores_a_saved_or_forked_session_is_marked_whatever_it_signs() {
        let (state, _dir, _) = state("taint-restored");
        let state = Arc::new(state);

        for (call_id, key, session) in [
            ("c1", "nativeSessionId", "s1"),
            ("c2", "forkSessionId", "s2"),
        ] {
            let mut input = start_input("claude", "f1");

            input["sessionId"] = json!(session);
            input[key] = json!("agent-side-id");

            // Signed with no taint at all: the core cannot know what the restored context holds.
            let prepared = state
                .acp_prepare(&tainted_call("acp_start", input, call_id, json!([])))
                .unwrap();

            assert!(prepared.command.is_some(), "{key}");
            assert!(prepared.tainted_by.is_empty());
        }

        let restored = ask_as(&state, "s1", "r1");
        let forked = ask_as(&state, "s2", "r2");
        // A fresh start of a third session, with nothing restored and nothing signed, is not marked.
        let mut fresh = start_input("claude", "f1");

        fresh["sessionId"] = json!("s3");
        state
            .acp_prepare(&tainted_call("acp_start", fresh, "c3", json!([])))
            .unwrap();

        let plain = ask_as(&state, "s3", "r3");

        for pending in state.acp_permissions() {
            assert_eq!(pending.batchable, pending.session_id == "s3");
        }

        for session in ["s1", "s2", "s3"] {
            state.acp_permission_cancel_session(session);
        }

        for waiting in [restored, forked, plain] {
            waiting.join().unwrap();
        }
    }

    fn resumed_start(session: &str, call_id: &str, taint: Value) -> Signed {
        let mut input = start_input("claude", "f1");

        input["sessionId"] = json!(session);
        input["nativeSessionId"] = json!("agent-side-id");
        input["resumed"] = json!(true);

        tainted_call("acp_start", input, call_id, taint)
    }

    #[test]
    fn a_chat_resumed_after_a_restart_is_allowed_from_another_device_one_request_at_a_time() {
        use crate::acp_permission::Outcome;

        let (state, _dir, _) = state("resumed-remote");
        let state = Arc::new(state);

        assert!(state
            .acp_prepare(&resumed_start("s1", "c1", json!([])))
            .unwrap()
            .command
            .is_some());

        let waiting = ask_as(&state, "s1", "r1");

        assert!(!state.acp_permissions()[0].batchable);
        assert!(state
            .acp_permission_answer_batch(&[id_of_session(&state, "s1")])
            .is_err());

        state.acp_permission_answer_remote("s1", "r1", "y").unwrap();
        assert_eq!(
            waiting.join().unwrap(),
            Outcome::Selected {
                option_id: "y".into()
            }
        );
    }

    #[test]
    fn a_resumed_chat_that_holds_untrusted_content_is_allowed_only_in_the_window() {
        use crate::acp_permission::LOCAL_ONLY;

        let (state, _dir, _) = state("resumed-tainted");
        let state = Arc::new(state);

        // What the session was given before the restart is signed into its start; what it is given after rides on a send.
        state
            .acp_prepare(&resumed_start("s1", "c1", json!(["web"])))
            .unwrap();
        state
            .acp_prepare(&resumed_start("s2", "c2", json!([])))
            .unwrap();
        state
            .acp_prepare(&tainted_call(
                "acp_send",
                send_to("s2"),
                "c3",
                json!(["files"]),
            ))
            .unwrap();

        for (session, request) in [("s1", "r1"), ("s2", "r2")] {
            let waiting = ask_as(&state, session, request);

            assert_eq!(
                state
                    .acp_permission_answer_remote(session, request, "y")
                    .unwrap_err(),
                LOCAL_ONLY
            );
            state.acp_permission_cancel_session(session);
            waiting.join().unwrap();
        }
    }

    #[test]
    fn a_saved_or_forked_session_that_is_not_signed_as_resumed_is_allowed_only_in_the_window() {
        use crate::acp_permission::LOCAL_ONLY;

        let (state, _dir, _) = state("restored-remote");
        let state = Arc::new(state);

        for (call_id, key, session) in [
            ("c1", "nativeSessionId", "s1"),
            ("c2", "forkSessionId", "s2"),
        ] {
            let mut input = start_input("claude", "f1");

            input["sessionId"] = json!(session);
            input[key] = json!("agent-side-id");
            state
                .acp_prepare(&tainted_call("acp_start", input, call_id, json!([])))
                .unwrap();

            let waiting = ask_as(&state, session, call_id);

            assert_eq!(
                state
                    .acp_permission_answer_remote(session, call_id, "y")
                    .unwrap_err(),
                LOCAL_ONLY
            );
            state.acp_permission_cancel_session(session);
            waiting.join().unwrap();
        }
    }

    #[test]
    fn a_start_signed_as_resumed_names_the_session_it_loads_and_says_nothing_else() {
        let (state, _dir, _) = state("resumed-shape");

        for (key, value) in [
            // No session to load, and a fork, which is never one Neore had open itself.
            (None, json!(true)),
            (Some("forkSessionId"), json!(true)),
            (Some("nativeSessionId"), json!(false)),
            (Some("nativeSessionId"), json!("true")),
            (Some("nativeSessionId"), Value::Null),
        ] {
            let mut input = start_input("claude", "f1");

            if let Some(key) = key {
                input[key] = json!("agent-side-id");
            }
            input["resumed"] = value;

            let prepared = state.acp_prepare(&call("acp_start", input)).unwrap();

            assert!(prepared.command.is_none());
            assert_eq!(
                prepared.refusal.as_deref(),
                Some("a resumed start names the session it loads")
            );
        }
    }

    #[test]
    fn a_call_the_core_refuses_marks_nothing() {
        let (state, _dir, _) = state("taint-refused");
        let state = Arc::new(state);
        // A start for a pair nobody approved is refused: it never reaches an agent.
        let prepared = state
            .acp_prepare(&tainted_call(
                "acp_start",
                start_input("other-agent", "f1"),
                "c1",
                json!(["files"]),
            ))
            .unwrap();

        assert!(prepared.command.is_none());

        let waiting = ask_as(&state, "s1", "r1");

        assert!(state.acp_permissions()[0].batchable);
        state.acp_permission_cancel_session("s1");
        waiting.join().unwrap();
    }

    #[test]
    fn a_new_mark_tells_the_window_to_read_the_list_again_only_when_it_changes_a_waiting_request() {
        let (state, _dir, events) = state("taint-event");
        let state = Arc::new(state);
        let changed = || {
            events
                .lock()
                .unwrap()
                .iter()
                .filter(|event| matches!(event, Event::AcpPermissionsChanged))
                .count()
        };
        let waiting = ask_as(&state, "s1", "r1");
        let tainted = tainted_call("acp_send", send_to("s1"), "c1", json!(["files"]));

        // A request that could be approved with others now cannot: the window's "Approve all" must go.
        state.acp_prepare(&tainted).unwrap();
        assert_eq!(changed(), 1);

        // Prepared again, or for a session nothing waits on: nothing the window shows has changed.
        state.acp_prepare(&tainted).unwrap();
        state
            .acp_prepare(&tainted_call(
                "acp_send",
                send_to("s2"),
                "c2",
                json!(["files"]),
            ))
            .unwrap();
        assert_eq!(changed(), 1);

        state.acp_permission_cancel_session("s1");
        waiting.join().unwrap();
    }

    #[test]
    fn a_core_that_restarted_marks_a_session_again_when_it_prepares_the_same_signed_envelope() {
        let (state, dir, _) = state("taint-replay");
        let signed = tainted_call("acp_send", send_to("s1"), "c1", json!(["files"]));

        let first = state.acp_prepare(&signed).unwrap();

        drop(state);

        // A restart: a new core over the same pairing. Marks are in memory, so it knows none until the envelope the
        // desktop kept for the held send is prepared again.
        let fresh = Arc::new(DeviceState::new(&dir, Box::new(|_| {})));
        let waiting = ask_as(&fresh, "s1", "r1");

        assert!(fresh.acp_permissions()[0].batchable);

        // Prepared again, it comes back the same way, and the session is marked.
        let again = fresh.acp_prepare(&signed).unwrap();

        assert!(again.command.is_some());
        assert_eq!(first.command, again.command);
        assert_eq!(first.tainted_by, again.tainted_by);
        assert!(!fresh.acp_permissions()[0].batchable);

        let later = ask_as(&fresh, "s1", "r2");

        assert!(fresh
            .acp_permissions()
            .iter()
            .all(|pending| !pending.batchable));

        fresh.acp_permission_cancel_session("s1");
        waiting.join().unwrap();
        later.join().unwrap();
    }

    #[test]
    fn a_decline_is_its_own_signed_action_that_names_no_option() {
        let (state, _dir, _) = state("decline-command");
        let decline = |input: Value| {
            state
                .acp_prepare(&call("acp_permission_answer", input))
                .unwrap()
        };

        let prepared = decline(json!({ "sessionId": "s1", "requestId": "r1", "decline": true }));

        assert_eq!(
            prepared.command,
            Some(AcpCommand::PermissionDecline {
                request_id: "r1".into(),
                session_id: "s1".into(),
            })
        );

        // An option beside it is refused, whatever it is: a decline can never be turned into an allow.
        for option in [json!("y"), json!(""), json!(7)] {
            let named = decline(json!({
                "sessionId": "s1", "requestId": "r1", "decline": true, "optionId": option
            }));

            assert!(named.command.is_none());
            assert_eq!(named.refusal.as_deref(), Some("a decline names no option"));
        }

        // `decline` is a boolean `true` and nothing else; without it an answer still names an option.
        for flag in [json!("true"), json!(1), json!(false)] {
            let plain = decline(json!({ "sessionId": "s1", "requestId": "r1", "decline": flag }));

            assert_eq!(
                plain.refusal.as_deref(),
                Some("an answer names a session, a request and an option")
            );
        }

        assert_eq!(
            decline(json!({ "sessionId": "s1", "requestId": "r1", "optionId": "y" })).command,
            Some(AcpCommand::PermissionAnswer {
                option_id: "y".into(),
                request_id: "r1".into(),
                session_id: "s1".into(),
            })
        );
    }

    #[test]
    fn a_remote_decline_gives_the_agent_what_the_windows_no_gives_and_never_an_allow() {
        use crate::acp_permission::{Outcome, ALREADY_ANSWERED};

        let (state, _dir, events) = state("decline-remote");
        let state = Arc::new(state);

        state
            .acp_prepare(&tainted_call(
                "acp_send",
                send_to("s1"),
                "c1",
                json!(["files"]),
            ))
            .unwrap();

        // The agent offered an allow and nothing to say no with: the request is cancelled, never allowed.
        let only_allow = ask_with(&state, "s1", "r1", &[("allow_once", "y")]);
        let with_reject = ask_as(&state, "s1", "r2");
        let other_session = ask_as(&state, "s2", "r3");

        assert_eq!(
            state.acp_permission_decline_remote("s2", "r1").unwrap_err(),
            ALREADY_ANSWERED
        );
        assert_eq!(
            state.acp_permission_decline_remote("s1", "").unwrap_err(),
            ALREADY_ANSWERED
        );
        assert_eq!(state.acp_permissions().len(), 3);

        state.acp_permission_decline_remote("s1", "r1").unwrap();
        assert_eq!(only_allow.join().unwrap(), Outcome::Cancelled);

        state.acp_permission_decline_remote("s1", "r2").unwrap();
        assert_eq!(
            with_reject.join().unwrap(),
            Outcome::Selected {
                option_id: "n".into()
            }
        );

        // Gone now: a second decline finds nothing.
        assert_eq!(
            state.acp_permission_decline_remote("s1", "r2").unwrap_err(),
            ALREADY_ANSWERED
        );
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, Event::AcpPermissionsChanged)));

        state.acp_permission_cancel_session("s2");
        assert_eq!(other_session.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn a_request_the_agent_withdrew_leaves_the_window_and_is_already_answered_for_another_device() {
        use crate::acp_permission::{Outcome, ALREADY_ANSWERED};

        let (state, _dir, events) = state("withdrawn");
        let state = Arc::new(state);
        let waiting = ask_as(&state, "s1", "r1");

        assert!(!state.acp_permission_cancel("s2", "r1"));
        assert!(state.acp_permission_cancel("s1", "r1"));
        assert_eq!(waiting.join().unwrap(), Outcome::Cancelled);
        assert!(state.acp_permissions().is_empty());
        assert_eq!(
            state
                .acp_permission_answer_remote("s1", "r1", "y")
                .unwrap_err(),
            ALREADY_ANSWERED
        );
        // The window is told to read its list again.
        assert_eq!(
            events
                .lock()
                .unwrap()
                .iter()
                .filter(|event| matches!(event, Event::AcpPermissionsChanged))
                .count(),
            1
        );
    }

    #[test]
    fn a_remote_allow_for_a_tainted_session_is_local_only_and_a_remote_decline_still_works() {
        use crate::acp_permission::{Outcome, LOCAL_ONLY};

        let (state, _dir, _) = state("taint-remote");
        let state = Arc::new(state);

        state
            .acp_prepare(&tainted_call(
                "acp_send",
                send_to("s1"),
                "c1",
                json!(["files"]),
            ))
            .unwrap();

        let first = ask_as(&state, "s1", "r1");
        let second = ask_as(&state, "s1", "r2");
        let clean = ask_as(&state, "s2", "r3");

        assert_eq!(
            state
                .acp_permission_answer_remote("s1", "r1", "y")
                .unwrap_err(),
            LOCAL_ONLY
        );
        // Nothing was answered by the refusal, and the window shows the same two requests.
        assert_eq!(state.acp_permissions().len(), 3);

        state.acp_permission_answer_remote("s1", "r1", "n").unwrap();
        assert_eq!(
            first.join().unwrap(),
            Outcome::Selected {
                option_id: "n".into()
            }
        );

        // The window may still allow what is left of that session, once.
        state
            .acp_permission_answer(id_of_session(&state, "s1"), "y")
            .unwrap();
        assert_eq!(
            second.join().unwrap(),
            Outcome::Selected {
                option_id: "y".into()
            }
        );

        // A session that was never marked is allowed from another device, as before.
        state.acp_permission_answer_remote("s2", "r3", "y").unwrap();
        assert_eq!(
            clean.join().unwrap(),
            Outcome::Selected {
                option_id: "y".into()
            }
        );
    }

    #[test]
    fn an_untainted_call_prepares_without_a_taint_key_and_a_malformed_taint_is_refused() {
        let (state, _dir, _) = state("taint-shape");
        let prepared = state.acp_prepare(&call("acp_send", send_to("s1"))).unwrap();
        let shown = serde_json::to_value(&prepared).unwrap();

        // The old shape, byte for byte: no key appears for a call that carries no taint.
        assert!(shown.get("taintedBy").is_none());
        assert_eq!(prepared.tainted_by, Vec::<String>::new());

        for bad in [
            json!("files"),
            json!({ "files": true }),
            json!([1]),
            json!(7),
        ] {
            let error = state
                .acp_prepare(&tainted_call("acp_send", send_to("s1"), "c9", bad))
                .unwrap_err();

            // A short phrase that names nothing the call held.
            assert_eq!(error, "the request is malformed");
        }
    }
    fn question_fields() -> Vec<crate::acp_question::Field> {
        use crate::acp_question::{Field, Kind};

        let field = |id: &str, kind, required| Field {
            id: id.into(),
            kind,
            label: id.into(),
            description: None,
            required,
            choices: matches!(kind, Kind::Choice).then(|| vec!["a".into(), "b".into()]),
            min: None,
            max: None,
            format: None,
            default: None,
        };

        vec![
            field("f0", Kind::Text, true),
            field("f1", Kind::Choice, false),
        ]
    }

    fn ask_question(
        state: &Arc<DeviceState>,
        session: &str,
        request_id: &str,
    ) -> std::thread::JoinHandle<crate::acp_question::Outcome> {
        let asking = Arc::clone(state);
        let request = crate::acp_question::QuestionRequest {
            agent_label: "Claude Code".into(),
            fields: question_fields(),
            message: "A question with its own words".into(),
            request_id: request_id.into(),
            session_id: session.into(),
        };
        let handle = std::thread::spawn(move || asking.acp_question_ask(request));

        while !state
            .acp_questions()
            .iter()
            .any(|view| view.request_id == request_id && view.session_id == session)
        {
            std::thread::yield_now();
        }

        handle
    }

    #[test]
    fn an_answer_command_is_accept_with_answers_or_decline_with_none_and_nothing_else() {
        use crate::acp_question::{Answer, AnswerValue, MAX_FIELDS, MAX_TEXT_ANSWER_CHARS};

        let (state, _dir, _) = state("answer-parse");
        let prepare = |input: Value| state.acp_prepare(&call("acp_answer", input)).unwrap();
        let named = |extra: Value| {
            let mut input = json!({ "sessionId": "s1", "requestId": "q1" });

            input
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            input
        };

        assert_eq!(
            prepare(named(json!({ "action": "accept", "answers": [
                { "id": "f0", "value": "hi" }, { "id": "f1", "value": [1] }, { "id": "f2", "value": 2.5 }, { "id": "f3", "value": true }
            ] })))
            .command,
            Some(AcpCommand::QuestionAnswer {
                answers: vec![
                    Answer { id: "f0".into(), value: AnswerValue::Text("hi".into()) },
                    Answer { id: "f1".into(), value: AnswerValue::Picks(vec![1]) },
                    Answer { id: "f2".into(), value: AnswerValue::Number(2.5) },
                    Answer { id: "f3".into(), value: AnswerValue::Bool(true) },
                ],
                request_id: "q1".into(),
                session_id: "s1".into(),
            })
        );
        assert_eq!(
            prepare(named(json!({ "action": "accept", "answers": [] }))).command,
            Some(AcpCommand::QuestionAnswer {
                answers: vec![],
                request_id: "q1".into(),
                session_id: "s1".into()
            })
        );
        assert_eq!(
            prepare(named(json!({ "action": "decline" }))).command,
            Some(AcpCommand::QuestionDecline {
                request_id: "q1".into(),
                session_id: "s1".into()
            })
        );

        let many: Vec<Value> = (0..=MAX_FIELDS)
            .map(|n| json!({ "id": format!("f{n}"), "value": true }))
            .collect();
        let long = "x".repeat(MAX_TEXT_ANSWER_CHARS + 1);
        let refused: Vec<(Value, &str)> = vec![
            (
                json!({ "sessionId": "s1", "action": "decline" }),
                "an answer names a session and a request",
            ),
            (
                json!({ "sessionId": "s1", "requestId": "", "action": "decline" }),
                "an answer names a session and a request",
            ),
            (named(json!({})), "an answer is accept or decline"),
            (
                named(json!({ "action": "cancel" })),
                "an answer is accept or decline",
            ),
            (
                named(json!({ "action": 1 })),
                "an answer is accept or decline",
            ),
            (
                named(json!({ "action": "decline", "answers": [] })),
                "a decline carries no answers",
            ),
            (
                named(json!({ "action": "accept" })),
                "the answers are not a short list of id and value",
            ),
            (
                named(json!({ "action": "accept", "answers": "x" })),
                "the answers are not a short list of id and value",
            ),
            (
                named(json!({ "action": "accept", "answers": many })),
                "the answers are not a short list of id and value",
            ),
            (
                named(json!({ "action": "accept", "answers": [{ "id": "f0" }] })),
                "the answers are not a short list of id and value",
            ),
            (
                named(json!({ "action": "accept", "answers": [{ "id": "f0", "value": null }] })),
                "the answers are not a short list of id and value",
            ),
            (
                named(
                    json!({ "action": "accept", "answers": [{ "id": "f0", "value": { "a": 1 } }] }),
                ),
                "the answers are not a short list of id and value",
            ),
            (
                named(json!({ "action": "accept", "answers": [{ "id": "f0", "value": [-1] }] })),
                "the answers are not a short list of id and value",
            ),
            (
                named(json!({ "action": "accept", "answers": [{ "id": "f0", "value": [1.5] }] })),
                "the answers are not a short list of id and value",
            ),
            (
                named(
                    json!({ "action": "accept", "answers": [{ "id": "f0", "value": "x", "extra": 1 }] }),
                ),
                "the answers are not a short list of id and value",
            ),
            (
                named(json!({ "action": "accept", "answers": [{ "id": "f0", "value": long }] })),
                "an answer is too long",
            ),
            (
                named(
                    json!({ "action": "accept", "answers": [{ "id": "toolong", "value": "x" }] }),
                ),
                "an answer is too long",
            ),
        ];

        for (input, reason) in refused {
            let prepared = prepare(input.clone());

            assert!(prepared.command.is_none(), "{input}");
            assert_eq!(prepared.refusal.as_deref(), Some(reason), "{input}");
        }
    }

    #[test]
    fn a_remote_answer_is_checked_against_the_question_and_the_first_one_wins() {
        use crate::acp_question::Outcome as Question;
        use crate::acp_question::{Answer, AnswerValue, ALREADY_ANSWERED};

        let (state, _dir, events) = state("question-remote");
        let state = Arc::new(state);
        let waiting = ask_question(&state, "s1", "q1");
        let other = ask_question(&state, "s2", "q2");
        let text = |id: &str, value: &str| Answer {
            id: id.into(),
            value: AnswerValue::Text(value.into()),
        };

        // Wrong session, wrong id: nothing is taken, and the reason is the fixed one.
        assert_eq!(
            state
                .acp_question_answer_remote("s2", "q1", vec![text("f0", "x")])
                .unwrap_err(),
            ALREADY_ANSWERED
        );
        // A bad value leaves it waiting, and the reason repeats nothing the person typed.
        let error = state
            .acp_question_answer_remote(
                "s1",
                "q1",
                vec![text("f0", "secret-words"), text("f1", "no")],
            )
            .unwrap_err();

        assert_eq!(error, "f1: wrong kind of value");
        assert!(state
            .acp_question_answer_remote("s1", "q1", vec![])
            .is_err());
        assert_eq!(state.acp_questions().len(), 2);

        state
            .acp_question_answer_remote("s1", "q1", vec![text("f0", "fine")])
            .unwrap();
        assert_eq!(
            waiting.join().unwrap(),
            Question::Answered {
                answers: vec![text("f0", "fine")]
            }
        );
        // The window answering late, or a second remote answer, finds it gone.
        assert_eq!(
            state
                .acp_question_answer_remote("s1", "q1", vec![text("f0", "again")])
                .unwrap_err(),
            ALREADY_ANSWERED
        );
        assert_eq!(
            state.acp_question_decline_remote("s1", "q1").unwrap_err(),
            ALREADY_ANSWERED
        );

        state.acp_question_decline_remote("s2", "q2").unwrap();
        assert_eq!(other.join().unwrap(), Question::Declined);
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, Event::AcpQuestionsChanged)));
        assert!(events
            .lock()
            .unwrap()
            .iter()
            .any(|event| matches!(event, Event::AcpQuestion { .. })));
    }

    #[test]
    fn a_tainted_sessions_question_is_answered_remotely_like_any_other_and_the_audit_holds_no_words(
    ) {
        use crate::acp_question::{Answer, AnswerValue};

        let (state, dir, _) = state("question-taint");
        let state = Arc::new(state);

        state
            .acp_prepare(&tainted_call(
                "acp_send",
                send_to("s1"),
                "c1",
                json!(["files"]),
            ))
            .unwrap();
        // Unlike a permission request of the same session, which a remote allow would get `local_only` for.
        let waiting = ask_question(&state, "s1", "q1");

        state
            .acp_question_answer_remote(
                "s1",
                "q1",
                vec![Answer {
                    id: "f0".into(),
                    value: AnswerValue::Text("my-typed-answer".into()),
                }],
            )
            .unwrap();
        waiting.join().unwrap();

        let audit = std::fs::read_to_string(dir.join("device-audit.jsonl")).unwrap();

        assert!(audit.contains("acp: question"));
        assert!(audit.contains("answered from the web"));
        assert!(!audit.contains("my-typed-answer"));
        assert!(!audit.contains("A question with its own words"));
    }

    #[test]
    fn closing_the_window_and_cancelling_a_session_settle_waiting_questions() {
        use crate::acp_question::Outcome as Question;

        let (state, _dir, _) = state("question-close");
        let state = Arc::new(state);
        let one = ask_question(&state, "s1", "q1");
        let two = ask_question(&state, "s2", "q2");

        state.acp_question_cancel_session("s1");
        assert_eq!(one.join().unwrap(), Question::Cancelled);
        state.deny_prompts();
        assert_eq!(two.join().unwrap(), Question::Declined);
        assert!(state.acp_questions().is_empty());
    }

    fn worktrees_on_for_f1(settings: &mut Settings) {
        settings.folder_features.insert(
            "f1".into(),
            crate::acp_worktree::FolderFeatures {
                worktrees: true,
                ..Default::default()
            },
        );
    }

    fn open_session(state: &DeviceState, session: &str, worktree: Option<&str>) {
        state.acp_sessions.expect(
            state.acp_sessions.generation(),
            session,
            crate::acp_sessions::SessionIdentity {
                agent_key: "claude".into(),
                device_id: "dev1".into(),
                folder_id: "f1".into(),
                worktree_id: worktree.map(str::to_owned),
            },
        );
        assert!(state.acp_sessions.opened(session));
    }

    const RUN: &str = "11111111-2222-4333-8444-555555555555";

    fn retire_input() -> Value {
        json!({ "folderId": "f1", "keptThreadId": "t9", "runId": RUN, "worktreeId": "0a1b2c3d" })
    }

    #[test]
    fn a_retire_is_judged_by_the_registry_and_for_the_chat_its_envelope_names() {
        let with = |run: Option<&str>, thread: &str| {
            let mut worktree = registered("0a1b2c3d", thread);

            worktree.run_id = run.map(str::to_owned);
            worktree
        };
        let prepared = |name: &str, worktree: crate::acp_worktree::AcpWorktree, input: Value| {
            let (state, _dir, _) = state_with(name, |settings| {
                worktrees_on_for_f1(settings);
                settings.acp_worktrees.push(worktree);

                let mut kept = registered("0a1b2c3e", "t9");

                kept.run_id = Some(RUN.into());
                settings.acp_worktrees.push(kept);
            });

            state.acp_prepare(&call("acp_retire", input)).unwrap()
        };

        assert_eq!(
            prepared("retire-ok", with(Some(RUN), "t1"), retire_input()).command,
            Some(AcpCommand::Retire {
                folder_id: "f1".into(),
                kept_thread_id: "t9".into(),
                run_id: RUN.into(),
                thread_id: "t1".into(),
                worktree_id: "0a1b2c3d".into(),
            })
        );

        for (name, worktree, reason) in [
            ("retire-other", with(Some(RUN), "t2"), "other_chat"),
            ("retire-kept", with(Some(RUN), "t9"), "kept_chat"),
            ("retire-no-run", with(None, "t1"), "not_of_run"),
        ] {
            let refused = prepared(name, worktree, retire_input());

            assert!(refused.command.is_none(), "{name}");
            assert_eq!(refused.refusal.as_deref(), Some(reason));
        }

        let mut path = retire_input();

        path["path"] = json!("/home/me/neore");
        assert!(prepared("retire-path", with(Some(RUN), "t1"), path)
            .command
            .is_none());
    }

    #[test]
    fn a_retires_answer_is_signed_for_a_retire_alone() {
        let (state, _dir, _) = state("retire-sign");
        let answer = r#"{"phrase":"stayed","reason":"in_use"}"#;
        let signed = state
            .acp_sign_list(&call("acp_retire", retire_input()), answer)
            .unwrap();

        assert_eq!(result_of(&signed)["output"], json!(answer));
        assert!(state
            .acp_sign_list(&call("acp_move", move_plan()), answer)
            .is_err());
    }

    fn move_plan() -> Value {
        json!({ "mode": "plan", "sessionId": "s1" })
    }

    fn move_apply() -> Value {
        json!({
            "mode": "apply", "sessionId": "s1", "token": "b".repeat(64),
            "worktree": { "id": "0a1b2c3d", "prefix": "team/" }
        })
    }

    #[test]
    fn a_move_takes_its_folder_from_the_open_session_and_only_while_the_switch_is_on() {
        let (on, _dir, _) = state_with("move-ok", worktrees_on_for_f1);

        open_session(&on, "s1", None);

        let plan = on.acp_prepare(&call("acp_move", move_plan())).unwrap();

        assert_eq!(
            plan.command,
            Some(AcpCommand::Move {
                agent_key: "claude".into(),
                folder_id: "f1".into(),
                folder_label: "neore".into(),
                folder_path: "/home/me/neore".into(),
                mode: crate::acp_move::MoveMode::Plan,
                session_id: "s1".into(),
                token: None,
                worktree: None,
            })
        );

        let apply = on.acp_prepare(&call("acp_move", move_apply())).unwrap();

        assert_eq!(
            apply.command,
            Some(AcpCommand::Move {
                agent_key: "claude".into(),
                folder_id: "f1".into(),
                folder_label: "neore".into(),
                folder_path: "/home/me/neore".into(),
                mode: crate::acp_move::MoveMode::Apply,
                session_id: "s1".into(),
                token: Some("b".repeat(64)),
                worktree: Some(crate::acp_move::MoveWorktree {
                    id: "0a1b2c3d".into(),
                    prefix: Some("team/".into())
                }),
            })
        );

        let (off, _dir, _) = state("move-off");

        open_session(&off, "s1", None);

        let refused = off.acp_prepare(&call("acp_move", move_plan())).unwrap();

        assert!(refused.command.is_none());
        assert_eq!(refused.refusal.as_deref(), Some("not_enabled"));
    }

    #[test]
    fn a_move_is_refused_for_a_session_the_core_does_not_have_open_or_one_in_a_worktree() {
        let (state, _dir, _) = state_with("move-session", worktrees_on_for_f1);

        // No session: the call's word is not a record.
        let none = state.acp_prepare(&call("acp_move", move_plan())).unwrap();

        assert_eq!(none.refusal.as_deref(), Some("session_not_open"));

        // Announced by a verified start but not reported open yet.
        state.acp_sessions.expect(
            state.acp_sessions.generation(),
            "s1",
            crate::acp_sessions::SessionIdentity {
                agent_key: "claude".into(),
                device_id: "dev1".into(),
                folder_id: "f1".into(),
                worktree_id: None,
            },
        );

        let waiting = state.acp_prepare(&call("acp_move", move_plan())).unwrap();

        assert_eq!(waiting.refusal.as_deref(), Some("session_not_open"));

        open_session(&state, "s2", Some("0a1b2c3d"));

        let inside = state
            .acp_prepare(&call(
                "acp_move",
                json!({ "mode": "plan", "sessionId": "s2" }),
            ))
            .unwrap();

        assert_eq!(inside.refusal.as_deref(), Some("already_in_worktree"));
    }

    #[test]
    fn a_move_is_refused_for_anything_but_ids_a_mode_and_a_token() {
        let (state, _dir, _) = state_with("move-refused", worktrees_on_for_f1);

        open_session(&state, "s1", None);

        let with = |change: &dyn Fn(&mut Value), apply: bool| {
            let mut input = if apply { move_apply() } else { move_plan() };

            change(&mut input);
            input
        };

        for (input, reason) in [
            (
                with(&|input| input["path"] = json!("/etc"), false),
                "a move names ids, never a path",
            ),
            (
                with(&|input| input["folderId"] = json!("f1"), false),
                "a move names ids, never a path",
            ),
            (
                with(&|input| input["mode"] = json!("both"), false),
                "a move is a plan or an apply",
            ),
            (
                with(&|input| input["mode"] = json!(1), false),
                "a move is a plan or an apply",
            ),
            (
                with(&|input| input["sessionId"] = json!(""), false),
                "a move names a session",
            ),
            (
                with(&|input| input["token"] = json!("x".repeat(64)), false),
                "a plan carries no token and no worktree",
            ),
            (
                with(
                    &|input| input["worktree"] = json!({ "id": "0a1b2c3d" }),
                    false,
                ),
                "a plan carries no token and no worktree",
            ),
            (
                with(
                    &|input| {
                        input.as_object_mut().unwrap().remove("token");
                    },
                    true,
                ),
                "an apply names its plan",
            ),
            (
                with(&|input| input["token"] = json!("B".repeat(64)), true),
                "an apply names its plan",
            ),
            (
                with(
                    &|input| {
                        input.as_object_mut().unwrap().remove("worktree");
                    },
                    true,
                ),
                "an apply names its worktree",
            ),
            (
                with(&|input| input["worktree"] = json!("0a1b2c3d"), true),
                "an apply names its worktree",
            ),
            (
                with(&|input| input["worktree"]["path"] = json!("/tmp/x"), true),
                "an apply names its worktree by id and prefix",
            ),
            (
                with(&|input| input["worktree"]["id"] = json!("0A1B2C3D"), true),
                "an apply names its worktree by an id of the right shape",
            ),
            (
                with(&|input| input["worktree"]["id"] = json!("../x"), true),
                "an apply names its worktree by an id of the right shape",
            ),
            (
                with(&|input| input["worktree"]["prefix"] = json!("a b"), true),
                "a branch prefix is not one a move takes",
            ),
            (
                with(&|input| input["worktree"]["prefix"] = json!(4), true),
                "a branch prefix is not one a move takes",
            ),
            (json!([]), "a move names a session and a mode"),
        ] {
            let prepared = state.acp_prepare(&call("acp_move", input)).unwrap();

            assert!(prepared.command.is_none(), "{reason}");
            assert_eq!(prepared.refusal.as_deref(), Some(reason));
        }
    }

    #[test]
    fn a_move_is_never_run_for_a_server() {
        let (state, _dir, _) = state_with("move-server", worktrees_on_for_f1);
        let server: crate::store::Host = serde_json::from_value(json!({
            "address": "build-box", "deviceId": "dev2", "name": "build-box", "port": 22, "roots": [], "user": "me"
        }))
        .unwrap();

        open_session(&state, "s1", None);

        for input in [move_plan(), move_apply()] {
            assert_eq!(
                state.acp_move_command(&input, Some(&server)),
                Err("a move runs on this computer, not on a server".to_owned())
            );
        }
    }

    #[test]
    fn each_tool_signs_only_its_own_list() {
        let (state, _dir, _) = state_with("move-list", worktrees_on_for_f1);
        let moved = call("acp_move", move_plan());
        let plan = json!({
            "hooks": false, "more": false, "phrase": "planned",
            "rows": [{ "change": "new", "fate": "copied", "path": "a.txt" }],
            "terminals": 0, "token": "a".repeat(64), "unnamed": 0,
            "totals": {
                "copied": { "changed": 0, "deleted": 0, "new": 1 },
                "stays": { "changed": 0, "deleted": 0, "new": 0 }
            }
        })
        .to_string();
        let signed = result_of(&state.acp_sign_list(&moved, &plan).unwrap());

        assert_eq!(signed["status"], "completed");
        assert!(signed["output"].as_str().unwrap().contains("\"planned\""));
        assert!(state
            .acp_sign_list(
                &moved,
                r#"{"phrase":"restored","counts":{"restored":1,"skipped":0}}"#
            )
            .is_err());
        assert!(state
            .acp_sign_list(&call("acp_restore", restore_input(true)), &plan)
            .is_err());
        assert!(state
            .acp_sign_list(&call("acp_commit", commit_input("f1", "fix: x")), &plan)
            .is_err());
    }

    /// A sign-in call as the backend signs it: no chat.
    fn auth_call(tool: &str, input: Value) -> Signed {
        envelope::sign_value(
            &secret(),
            Domain::Call,
            &json!({
                "v": 1, "kind": "call", "callId": "c1", "deviceId": "dev1", "tool": tool,
                "input": input, "threadTitle": "", "taintedBy": [],
                "issuedAt": 1, "expiresAt": now_ms() + 60_000, "nonce": "n1"
            }),
        )
    }

    fn sign_in_on(settings: &mut Settings) {
        settings.acp_remote_sign_in = true;
    }

    fn auth_refusal(state: &DeviceState, tool: &str, input: Value) -> Option<String> {
        state.acp_prepare(&auth_call(tool, input)).unwrap().refusal
    }

    #[test]
    fn a_sign_in_call_is_refused_while_the_switch_is_off() {
        let (state, _dir, _) = state("auth-off");

        for (tool, input) in [
            ("acp_auth_status", json!({ "agentKey": "claude" })),
            (
                "acp_auth_start",
                json!({ "agentKey": "claude", "methodId": "chat-gpt-device-code" }),
            ),
            (
                "acp_auth_step",
                json!({ "agentKey": "claude", "action": "sign_out" }),
            ),
        ] {
            assert_eq!(
                auth_refusal(&state, tool, input).as_deref(),
                Some(crate::acp_auth::SWITCH_OFF),
                "{tool}"
            );
        }
    }

    #[test]
    fn a_sign_in_call_is_for_an_approved_agent_and_names_no_chat() {
        let (state, _dir, _) = state_with("auth-approved", sign_in_on);
        let status =
            |agent: &str| auth_refusal(&state, "acp_auth_status", json!({ "agentKey": agent }));

        assert_eq!(status("claude"), None);
        // Registered nowhere, or the shape of a path.
        assert_eq!(
            status("gemini").as_deref(),
            Some(crate::acp_auth::NOT_APPROVED)
        );
        assert_eq!(
            status("../claude").as_deref(),
            Some("a sign-in call names an agent")
        );

        // A call that names a chat is not a sign-in call.
        let with_thread = call("acp_auth_status", json!({ "agentKey": "claude" }));

        assert_eq!(
            state.acp_prepare(&with_thread).unwrap().refusal.as_deref(),
            Some(crate::acp_auth::NO_THREAD_FOR_SIGN_IN)
        );
    }

    #[test]
    fn an_agent_registered_but_approved_for_no_folder_is_refused() {
        let (state, _dir, _) = state_with("auth-no-folder", |settings| {
            settings.acp_remote_sign_in = true;
            settings.acp_consents.clear();
        });

        assert_eq!(
            auth_refusal(&state, "acp_auth_status", json!({ "agentKey": "claude" })).as_deref(),
            Some(crate::acp_auth::NOT_APPROVED)
        );
    }

    #[test]
    fn only_a_method_on_the_allowlist_starts_remotely() {
        let (state, _dir, _) = state_with("auth-start", sign_in_on);
        let start = |method: Value| {
            auth_refusal(
                &state,
                "acp_auth_start",
                json!({ "agentKey": "claude", "methodId": method }),
            )
        };

        assert_eq!(start(json!("chat-gpt-device-code")), None);
        // The agent's own browser method and a terminal login are finished on the computer.
        assert_eq!(
            start(json!("chat-gpt")).as_deref(),
            Some(crate::acp_auth::NOT_REMOTE)
        );
        assert_eq!(
            start(json!("login")).as_deref(),
            Some(crate::acp_auth::NOT_REMOTE)
        );
        assert_eq!(start(json!(1)).as_deref(), Some("a start names a method"));
        assert_eq!(start(json!("")).as_deref(), Some("a start names a method"));

        let command = state
            .acp_prepare(&auth_call(
                "acp_auth_start",
                json!({ "agentKey": "claude", "methodId": "chat-gpt-device-code" }),
            ))
            .unwrap()
            .command
            .unwrap();

        assert_eq!(
            serde_json::to_value(&command).unwrap(),
            json!({ "kind": "authStart", "agentKey": "claude", "methodId": "chat-gpt-device-code" })
        );
    }

    #[test]
    fn a_step_names_what_its_action_needs() {
        let (state, _dir, _) = state_with("auth-step", sign_in_on);
        let step = |input: Value| auth_refusal(&state, "acp_auth_step", input);
        let shape = Some("a step names what its action needs".to_owned());

        assert_eq!(
            step(json!({ "agentKey": "claude", "action": "sign_out" })),
            None
        );
        assert_eq!(
            step(json!({ "agentKey": "claude", "action": "cancel", "attemptId": "a1" })),
            None
        );
        assert_eq!(
            step(json!({ "agentKey": "claude", "action": "wait", "attemptId": "a1", "seen": 3 })),
            None
        );
        assert_eq!(
            step(json!({ "agentKey": "claude", "action": "wait", "attemptId": "a1" })),
            shape
        );
        assert_eq!(
            step(json!({ "agentKey": "claude", "action": "cancel" })),
            shape
        );
        assert_eq!(
            step(json!({ "agentKey": "claude", "action": "sign_out", "attemptId": "a1" })),
            shape
        );
        assert_eq!(
            step(json!({ "agentKey": "claude", "action": "remove" })).as_deref(),
            Some("a step is a wait, a cancel or a sign out")
        );
    }

    #[test]
    fn a_sign_in_call_is_never_a_servers() {
        use crate::store::Host;

        let host = |id: &str| Host {
            acp_agents: Vec::new(),
            acp_consents: Vec::new(),
            acp_context: false,
            acp_trusted_projects: Default::default(),
            address: "build.example.com".into(),
            alternates: Vec::new(),
            allow_shell_network: false,
            allow_unsandboxed_shell: false,
            device_id: id.into(),
            forward_agent: false,
            identity_file: None,
            name: "build-box".into(),
            port: 22,
            roots: Vec::new(),
            secret: "c".repeat(64),
            user: "deploy".into(),
        };
        let (state, _dir, _) = state_with("auth-server", |settings| {
            settings.acp_remote_sign_in = true;
            settings.hosts.push(host("dev-host"));
        });
        let command = state.acp_auth_command(
            &CallEnvelope {
                agent_id: None,
                agent_name: None,
                call_id: "c1".into(),
                device_id: "dev-host".into(),
                expires_at: 0,
                input: json!({ "agentKey": "claude" }),
                issued_at: 0,
                shell_jobs: false,
                shell_wake: false,
                kind: "call".into(),
                nonce: "n".into(),
                origin: None,
                tainted_by: Vec::new(),
                thread_id: None,
                thread_title: String::new(),
                tool: "acp_auth_status".into(),
                v: 1,
            },
            Some(&host("dev-host")),
        );

        assert!(command.is_err());
    }

    #[test]
    fn a_sign_in_document_is_signed_only_for_a_sign_in_call_and_only_as_a_closed_shape() {
        let (state, _dir, _) = state_with("auth-sign", sign_in_on);
        let status =
            json!({ "kind": "status", "canSignOut": true, "methods": [], "state": "signed_in" })
                .to_string();
        let signed = auth_call("acp_auth_status", json!({ "agentKey": "claude" }));
        let result = result_of(&state.acp_sign_list(&signed, &status).unwrap());

        assert_eq!(result["status"], "completed");
        assert!(result["output"].as_str().unwrap().contains("signed_in"));
        assert!(state
            .acp_sign_list(
                &signed,
                r#"{"kind":"status","state":"signed_in","note":"x"}"#
            )
            .is_err());
        // Not for a call of another kind.
        assert!(state
            .acp_sign_list(&call("acp_commit", commit_input("f1", "fix: x")), &status)
            .is_err());
    }

    #[test]
    fn the_signed_sign_in_document_never_reaches_the_audit_log() {
        let (state, _dir, _) = state_with("auth-audit", sign_in_on);
        let waiting = json!({
            "kind": "attempt", "attemptId": "a1", "methodName": "Device code", "revision": 1, "state": "waiting",
            "link": "https://auth.example.com/device?code=SECRETLINK", "message": "SECRETWORDS"
        })
        .to_string();

        state
            .acp_sign_list(
                &auth_call(
                    "acp_auth_start",
                    json!({ "agentKey": "claude", "methodId": "chat-gpt-device-code" }),
                ),
                &waiting,
            )
            .unwrap();

        let audit = state.audit_tail().join("\n");

        // The call itself is audited, so an empty read cannot be what makes the next two assertions hold.
        assert!(audit.contains("acp_auth_start"));

        assert!(!audit.contains("SECRETLINK"));
        assert!(!audit.contains("SECRETWORDS"));
    }

    #[test]
    fn a_usage_call_names_a_view_or_a_session_and_never_a_chat() {
        let (state, _dir, _) = state_with("usage-calls", |_| {});
        let prepared =
            |tool: &str, input: Value| state.acp_prepare(&auth_call(tool, input)).unwrap();
        let command = |tool: &str, input: Value| prepared(tool, input).command;

        assert_eq!(
            command("acp_usage_read", json!({ "view": "week" })),
            Some(AcpCommand::UsageRead {
                view: UsageView::Week
            })
        );
        assert_eq!(
            command(
                "acp_usage_stop",
                json!({ "force": true, "sessionId": "s-1" })
            ),
            Some(AcpCommand::UsageStop {
                force: true,
                session_id: Some("s-1".into())
            })
        );
        assert_eq!(
            command("acp_usage_stop", json!({ "force": false })),
            Some(AcpCommand::UsageStop {
                force: false,
                session_id: None
            })
        );

        // An id that is there and is none must not read as "all of them".
        for input in [
            json!({}),
            json!({ "force": "yes" }),
            json!({ "force": false, "sessionId": "" }),
            json!({ "force": false, "sessionId": null }),
            json!({ "force": false, "sessionId": 4711 }),
        ] {
            assert_eq!(command("acp_usage_stop", input), None);
        }

        for input in [
            json!({}),
            json!({ "view": "year" }),
            json!({ "view": ["now"] }),
        ] {
            assert_eq!(command("acp_usage_read", input), None);
        }

        let of_a_chat = call("acp_usage_read", json!({ "view": "now" }));

        assert!(state.acp_prepare(&of_a_chat).unwrap().refusal.is_some());
    }

    #[test]
    fn a_page_that_asks_again_and_again_does_not_fill_the_log_and_a_stop_is_in_it() {
        let (state, _dir, _) = state_with("usage-audit", |_| {});
        let past =
            json!({ "kind": "past", "bars": [], "isKept": true, "period": "day", "slow": [], "totalMemoryKb": 1 })
                .to_string();
        let read = auth_call("acp_usage_read", json!({ "view": "day" }));
        let result = result_of(&state.acp_sign_list(&read, &past).unwrap());

        assert!(result["output"].as_str().unwrap().contains("\"day\""));
        assert!(state.audit_tail().is_empty());

        let stop = auth_call("acp_usage_stop", json!({ "force": false }));

        state
            .acp_sign_list(&stop, r#"{"kind":"stop","outcome":"ended"}"#)
            .unwrap();
        assert!(state.audit_tail().join("\n").contains("acp_usage_stop"));
    }
}
