//! The device wire format — the Rust half of `backend/lunora/devices/lib/signing.ts`.
//!
//! Everything that crosses the page is a JSON `payload` STRING plus
//! `hex(HMAC-SHA256(secret, "neore-device:<domain>:v1\n" + payload))`. The
//! verifier checks the exact bytes it received and only then parses them, so
//! neither side needs canonical JSON. The page relays envelopes but cannot
//! invent, alter or replay one: the signature, the device id, the expiry and a
//! one-time nonce are all checked here.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::hmac::{constant_time_eq, hmac_sha256, to_hex};
use super::state_file::{self, State};
use super::store;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Domain {
    Call,
    Result,
    Manifest,
    /// Where a call is on this device (`prompting` / `running`), for the chat.
    Progress,
    /// That a background command which wakes its chat has ended, with the last of its output (`engine/shell_jobs.rs`).
    JobEnd,
    /// A batch of a coding agent's turn output, posted by the main process straight to the backend.
    Turn,
    /// One request to the backend's device upload route (`/hosts/uploads`), signed over what the route checks it against.
    Upload,
    /// The question a computer asks about the threads of its worktrees, and its report of what it did with them (`/hosts/worktree-state`).
    WorktreeState,
    /// A short ticket that lets this computer's own window look at the files of one open session (`FilesTicket`).
    Files,
    /// The computer's load warnings (three booleans), sent with a heartbeat.
    Load,
    /// One request of a machine that paired itself by code to the backend's `/hosts/service` (`headless/client.rs`).
    Service,
    /// A post about a dev server the computer shares with its owner's other devices (`/hosts/preview`).
    Preview,
    /// What coding agents used on this computer, in numbers, or the deletion of it (`/hosts/agent-usage`, `token_usage/wire.rs`).
    AgentUsage,
    /// The backend's word that this device was removed from the account, signed at the removal (`removal_notice_holds`).
    Removed,
}

impl Domain {
    fn prefix(self) -> &'static str {
        match self {
            Domain::Call => "neore-device:call:v1\n",
            Domain::Result => "neore-device:result:v1\n",
            Domain::Manifest => "neore-device:manifest:v1\n",
            Domain::Progress => "neore-device:progress:v1\n",
            Domain::JobEnd => "neore-device:job_end:v1\n",
            Domain::Turn => "neore-device:turn:v1\n",
            Domain::Upload => "neore-device:upload:v1\n",
            Domain::WorktreeState => "neore-device:worktree_state:v1\n",
            Domain::Files => "neore-device:files:v1\n",
            Domain::Load => "neore-device:load:v1\n",
            Domain::Service => "neore-device:service:v1\n",
            Domain::Preview => "neore-device:preview:v1\n",
            Domain::AgentUsage => "neore-device:agent_usage:v1\n",
            Domain::Removed => "neore-device:removed:v1\n",
        }
    }
}

pub fn sign(secret: &str, domain: Domain, payload: &str) -> String {
    let mut message = String::with_capacity(domain.prefix().len() + payload.len());

    message.push_str(domain.prefix());
    message.push_str(payload);

    to_hex(&hmac_sha256(secret.as_bytes(), message.as_bytes()))
}

pub fn verify(secret: &str, domain: Domain, payload: &str, signature: &str) -> bool {
    constant_time_eq(
        sign(secret, domain, payload).as_bytes(),
        signature.as_bytes(),
    )
}

/// A payload and its signature, as the page relays them.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Signed {
    pub payload: String,
    pub signature: String,
}

/// What made a call that the person did not: nobody typed what it brings. It is part of what is signed, and rides in an envelope of its own version: a build
/// from before it reads `v: 1` alone and refuses the call, where an unknown field would be dropped and the prompt run as the person's.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CallOrigin {
    pub kind: OriginKind,
    /// What it goes by, shown to the person: an API key's name.
    pub name: String,
    /// The id the switch for this kind had on the computer when the backend read it: a call signed under an earlier switch-on is refused.
    pub switch_id: String,
    /// It made the chat this call belongs to, and the call is part of making it.
    #[serde(default)]
    pub starts_chat: bool,
    /// Which of the person's own arrangements started a run. Named by [`OriginKind::Unattended`] alone, and always.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<RunSource>,
    /// A run's prompt leaves before this or not at all: one that waited past its time belongs to work nobody expects any more. Named with `source`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leave_by: Option<u64>,
}

/// Each has a switch of its own on the computer ([`crate::engine::DeviceState::origin_refusal`]) and refusals of its own (`acp_call.rs`): both match on it, so a new
/// one does not compile until it has them.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OriginKind {
    ApiKey,
    /// Something the person arranged earlier, which starts work while they are away: [`RunSource`].
    Unattended,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RunSource {
    /// What it waited for was done.
    Dependency,
    /// The person said "run now", and is not there for what it asks.
    Manual,
    Schedule,
    Webhook,
    /// Something that happened in an app the person connected.
    Event,
    PullRequest,
}

impl RunSource {
    /// Somebody else can have written what it brings. The person switches such runs on apart, fewer of them start, and no rule of the person's answers in one.
    pub fn brings_others_text(self) -> bool {
        match self {
            RunSource::Dependency | RunSource::Manual | RunSource::Schedule => false,
            RunSource::Webhook | RunSource::Event | RunSource::PullRequest => true,
        }
    }
}

/// The calls that can have an origin.
const ORIGIN_TOOLS: [&str; 2] = ["acp_send", "acp_start"];
const ORIGIN_NAME_MAX: usize = 200;

/// How long after the backend made a call its run may still begin. It bounds what the desktop has to read as a number, too.
pub const RUN_AHEAD_MS: u64 = 24 * 60 * 60 * 1000;

/// The id of one switch-on ([`CallOrigin::switch_id`]).
pub(crate) fn new_switch_id() -> Result<String, String> {
    crate::random::hex::<16>().map_err(|_| "no random number could be read".to_owned())
}

impl CallOrigin {
    pub(crate) fn brings_others_text(&self) -> bool {
        self.source.is_some_and(RunSource::brings_others_text)
    }

    /// Whether the envelope's version, origin and tool belong together: `v: 1` names no origin, `v: 2` names one, and only on a start or a send.
    fn fits(call: &CallEnvelope) -> bool {
        match (call.v, &call.origin) {
            (1, None) => true,
            (2, Some(origin)) => {
                ORIGIN_TOOLS.contains(&call.tool.as_str())
                    && (1..=crate::acp_call::ID_MAX).contains(&call.call_id.len())
                    && !origin.switch_id.is_empty()
                    && origin.name.len() <= ORIGIN_NAME_MAX
                    && !origin.name.chars().any(char::is_control)
                    && match origin.kind {
                        OriginKind::ApiKey => origin.source.is_none() && origin.leave_by.is_none(),
                        OriginKind::Unattended => {
                            origin.source.is_some()
                                && call.issued_at <= call.expires_at
                                && origin.leave_by.is_some_and(|leave_by| {
                                    leave_by <= call.issued_at.saturating_add(RUN_AHEAD_MS)
                                })
                        }
                    }
            }
            _ => false,
        }
    }
}

/// A call the backend signed for this device.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallEnvelope {
    pub call_id: String,
    pub device_id: String,
    pub expires_at: u64,
    #[serde(default)]
    pub input: Value,
    /// The backend's clock when it signed the call; 0 when an older backend did not say. Only used to explain a refusal.
    #[serde(default)]
    pub issued_at: u64,
    /// The backend can stop background commands, so a `shell_run` may leave one running (`jobs.rs`). An older backend
    /// leaves it out and a command is stopped at its timeout.
    #[serde(default)]
    pub shell_jobs: bool,
    /// The backend takes the signed report of a command's end ([`Domain::JobEnd`]) and may wake the chat for this call. Signed
    /// only for a call of a turn the person started.
    #[serde(default)]
    pub shell_wake: bool,
    pub kind: String,
    pub nonce: String,
    /// Who asked, when it was not the person in the app. Only ever with `v: 2`, see [`CallOrigin::fits`].
    #[serde(default)]
    pub origin: Option<CallOrigin>,
    #[serde(default)]
    pub tainted_by: Vec<String>,
    /// The agent that asks, and its name: which browser profile it uses. Absent for the plain assistant, and from an older backend.
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub agent_name: Option<String>,
    /// The chat the call came from. Every chat call names one; the only calls without one are the global instruction
    /// files, started from a project's settings (`backend/lunora/devices/global-instructions.ts`).
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub thread_title: String,
    pub tool: String,
    pub v: u8,
}

/// Envelopes further ahead than this are refused — the backend never issues
/// one past its 5-minute deadline; the rest is clock skew.
pub const MAX_ENVELOPE_AHEAD_MS: u64 = 15 * 60 * 1000;

/// Stands in a history that was damaged for the calls it held, until the last of them has expired: no call is accepted before. No call has an
/// empty nonce ([`verify_call`]).
const LOST: &str = "";

/// Nonces seen, kept until their envelope would have expired anyway. A persisted
/// set reloads them, so a restart cannot replay an envelope still inside its window.
#[derive(Default)]
pub struct NonceSet {
    entries: HashMap<String, u64>,
    path: Option<PathBuf>,
    /// Also sync the folder after each save. Only the strict set does: a desktop keeps its history as before, without
    /// a folder sync per call or a refusal on a file system that will not sync a folder.
    sync_folder: bool,
    /// The stored history could not be read: no call is accepted until it is, since one of it could be accepted again.
    unread: bool,
}

impl NonceSet {
    /// Loads the stored nonces, dropping those whose envelope has expired.
    pub fn persisted(path: &Path, now: u64) -> Self {
        let mut set = NonceSet {
            path: Some(path.to_owned()),
            unread: true,
            ..NonceSet::default()
        };

        set.read(now);

        set
    }

    /// How long no call is accepted yet, since one that already ran could be among those a damaged history held. The end is limited to what it can
    /// be from now on: it was written by this computer's clock, which may have run ahead then.
    pub fn wait_left(&mut self, now: u64) -> Option<u64> {
        let until = self.entries.get_mut(LOST)?;

        *until = (*until).min(now + MAX_ENVELOPE_AHEAD_MS);

        Some(until.saturating_sub(now)).filter(|left| *left > 0)
    }

    fn read(&mut self, now: u64) {
        let Some(path) = &self.path else {
            return;
        };

        match store::load_nonces(path) {
            Ok(State::Damaged) => {
                self.entries = HashMap::from([(LOST.to_owned(), now + MAX_ENVELOPE_AHEAD_MS)]);

                // Written down, so a restart does not begin the wait anew. This run waits all the same.
                let _ = store::save_nonces(path, &self.entries);
            }
            Ok(state) => {
                self.entries = state.value().unwrap_or_default();
                self.entries.retain(|_, expiry| *expiry > now);

                let written = self.entries.get(LOST).copied();

                // Limited for the next start as well, which would begin the wait anew otherwise.
                if self.wait_left(now).is_some() && self.entries.get(LOST).copied() != written {
                    if let Some(path) = &self.path {
                        let _ = store::save_nonces(path, &self.entries);
                    }
                }
            }
            Err(error) => {
                eprintln!("[device-core] the calls seen before could not be read: {error}");

                return;
            }
        }

        self.unread = false;
    }

    /// [`persisted`](Self::persisted) for a caller that must not run on a lost history: a stored file that cannot be
    /// read or parsed is an error.
    pub fn persisted_strict(path: &Path, now: u64) -> Result<Self, String> {
        let mut entries = store::load_nonces_strict(path)?;

        entries.retain(|_, expiry| *expiry > now);

        // A power loss that brought back the previous history would make an accepted call replayable.
        Ok(NonceSet {
            entries,
            path: Some(path.to_owned()),
            sync_folder: true,
            unread: false,
        })
    }

    /// `false` when the nonce was already used (a replay), or when it cannot be
    /// recorded: a nonce that is not on disk would not survive a restart.
    pub fn insert(&mut self, nonce: &str, expires_at: u64, now: u64) -> bool {
        if self.unread {
            self.read(now);

            if self.unread {
                return false;
            }
        }

        self.entries.retain(|_, expiry| *expiry > now);

        if self.wait_left(now).is_some() || self.entries.contains_key(nonce) {
            return false;
        }

        self.entries.insert(nonce.to_owned(), expires_at);

        if let Some(path) = &self.path {
            let saved = store::save_nonces(path, &self.entries).and_then(|()| {
                if self.sync_folder {
                    state_file::sync_folder_of(path)
                } else {
                    Ok(())
                }
            });

            if saved.is_err() {
                self.entries.remove(nonce);

                return false;
            }
        }

        true
    }
}

/// The backend<->desktop protocol this build reports in its signed manifest. It moves when the backend must treat an
/// older app as outdated; it is NOT the desktop<->SSH-host wire version (`host::PROTOCOL_VERSION`).
/// 10: `acp_move` (a plan and an apply) ships in this protocol, the backend's `MIN_MOVE_PROTOCOL`; nothing more is claimed for it here.
/// 11: the sign-in calls (`acp_auth_status`, `acp_auth_start`, `acp_auth_step`), the backend's `MIN_AUTH_PROTOCOL`.
/// 12: the skills on the computer (`skills_list`, `skills_read`), the backend's `MIN_COMPUTER_SKILLS_PROTOCOL`.
/// 13: `acp_handoff` and a start's `worktree.handoff`, the backend's `MIN_HANDOFF_PROTOCOL`.
/// 14: a start's `worktree.startBranches`, the backend's `MIN_START_BRANCH_PROTOCOL`.
/// 15: a send's `steer: { turnId }`, words added to the running turn, the backend's `MIN_STEER_PROTOCOL`.
/// 16: a steer's `report: true`, the backend takes the steer events (`steer`, `steer_outcome`), the backend's `MIN_STEER_EVENT_PROTOCOL`.
/// 17: a start's `resumed: true`, a resumed chat whose requests may be allowed from another device, the backend's `MIN_RESUMED_ALLOW_PROTOCOL`.
/// 18: a start's `worktree.only` and an offer's `worktreesLeft`, the backend's `MIN_WORKTREE_ONLY_PROTOCOL`.
/// 19: a start's `model`, taken before the first prompt or nothing is sent, the backend's `MIN_START_MODEL_PROTOCOL`.
/// 20: `acp_retire` and a start's `worktree.run`, the backend's `MIN_RETIRE_PROTOCOL`.
/// 21: what the agents use, for a page on another device (`acp_usage_read`, `acp_usage_stop`), the backend's `MIN_USAGE_PROTOCOL`.
/// 22: a call an API key made (`v: 2` with an `origin`) and the manifest's `keyStarts`, the backend's `MIN_KEY_START_PROTOCOL`.
/// 23: a run nobody is there for (an `origin` of kind `unattended`) and the manifest's `unattended`. Nothing sent such a run to it.
/// 24: a run says too that the person started it, or that it waited for another one (`RunSource`), the backend's `MIN_UNATTENDED_PROTOCOL`.
/// 25: a run a webhook started, under a switch of its own (the manifest's `othersSwitchId`), the backend's `MIN_WEBHOOK_RUN_PROTOCOL`. One of before would let a rule answer in it.
/// 26: a start's `asks: true`, an agent that opens in the mode in which it asks or not at all, the backend's `MIN_ASKING_START_PROTOCOL`.
/// 27: several commits from one set of changes: `acp_commit` takes a `plan` and a `planToken`, the backend's `MIN_COMMIT_PLAN_PROTOCOL`. One of
/// before drops the token and would commit without the check.
pub const BACKEND_PROTOCOL_VERSION: u32 = 27;

/// How far ahead of this computer's clock the backend's signing time must be before the clock is blamed.
const CLOCK_SKEW_NOTICE_MS: u64 = 2 * 60 * 1000;

/// A sentence naming the clock when the backend signed the call at a time still in the future for this computer by
/// more than [`CLOCK_SKEW_NOTICE_MS`], else nothing. A call that is merely old (held past its lifetime, redelivered
/// after a lapsed claim) looks the same as a fast clock, so only the unambiguous direction is named.
pub fn clock_hint(issued_at: u64, now: u64) -> String {
    if issued_at == 0 || issued_at <= now.saturating_add(CLOCK_SKEW_NOTICE_MS) {
        return String::new();
    }

    let minutes = (issued_at - now) / 60_000;

    format!(
        ". This computer's clock is about {minutes} minutes behind the server's. Set the date and time to update automatically, then try again."
    )
}

/// Why no call is accepted yet, and for about how long.
pub fn wait_words(left: u64) -> String {
    let minutes = left.div_ceil(60_000);
    let unit = if minutes == 1 { "minute" } else { "minutes" };

    format!("the list of requests this computer already ran was damaged, so it accepts none for about {minutes} {unit}: one of them could run a second time")
}

pub fn verify_call(
    secret: &str,
    device_id: &str,
    signed: &Signed,
    now: u64,
    nonces: &mut NonceSet,
) -> Result<CallEnvelope, String> {
    let call = verify_call_unrecorded(secret, device_id, signed, now)?;

    if call.nonce.is_empty() || !nonces.insert(&call.nonce, call.expires_at, now) {
        return Err(nonces.wait_left(now).map_or_else(
            || "the request was already used or could not be recorded".into(),
            wait_words,
        ));
    }

    Ok(call)
}

/// Everything [`verify_call`] checks except the nonce. A coding-agent command is redelivered under the
/// same envelope when its claim lapses (`acp_call.rs`), so its replay defence is the main process's receipt
/// log, keyed by the signed call id and kept until the envelope expires, not a nonce spent at the first look.
pub fn verify_call_unrecorded(
    secret: &str,
    device_id: &str,
    signed: &Signed,
    now: u64,
) -> Result<CallEnvelope, String> {
    if !verify(secret, Domain::Call, &signed.payload, &signed.signature) {
        return Err("the request is not signed for this device".into());
    }

    let call: CallEnvelope =
        serde_json::from_str(&signed.payload).map_err(|_| "the request is malformed")?;

    if !CallOrigin::fits(&call) || call.kind != "call" || call.device_id != device_id {
        return Err("the request is not for this device".into());
    }

    if call.expires_at <= now {
        return Err(format!(
            "the request has expired{}",
            clock_hint(call.issued_at, now)
        ));
    }

    if call.expires_at > now + MAX_ENVELOPE_AHEAD_MS {
        return Err(format!(
            "the request expires too far ahead{}",
            clock_hint(call.issued_at, now)
        ));
    }

    Ok(call)
}

/// How long a files ticket lives, from the time the backend signed it.
pub const FILES_TICKET_LIFETIME_MS: u64 = 5 * 60 * 1000;
const FILES_ID_MAX: usize = 128;

/// What the backend signs so that this computer's window may look at the files of one open session: ids and times, never a
/// path, a name or content. One ticket serves many requests until it expires, so it spends no nonce; its replay defence is
/// the expiry, the session that must be open now, and the folder's switch.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesTicket {
    pub device_id: String,
    pub expires_at: u64,
    pub folder_id: String,
    pub issued_at: u64,
    pub kind: String,
    pub nonce: String,
    pub session_id: String,
    pub v: u8,
    #[serde(default)]
    pub worktree_id: Option<String>,
}

/// Checks a ticket for this device: signature under the `files` domain, shape, device, and expiry. Whether the session is
/// open, the folder's switch is on and the folder is approved is the caller's to check.
pub fn verify_files_ticket(
    secret: &str,
    device_id: &str,
    signed: &Signed,
    now: u64,
) -> Result<FilesTicket, String> {
    if !verify(secret, Domain::Files, &signed.payload, &signed.signature) {
        return Err("the ticket is not signed for this device".into());
    }

    let ticket: FilesTicket =
        serde_json::from_str(&signed.payload).map_err(|_| "the ticket is malformed")?;
    let id_ok = |id: &str| (1..=FILES_ID_MAX).contains(&id.len());

    if ticket.v != 1
        || ticket.kind != "files"
        || ticket.device_id != device_id
        || !id_ok(&ticket.session_id)
        || !id_ok(&ticket.folder_id)
        || ticket.worktree_id.as_deref().is_some_and(|id| !id_ok(id))
        || !(1..=FILES_ID_MAX).contains(&ticket.nonce.len())
    {
        return Err("the ticket is not for this device".into());
    }

    if ticket.expires_at <= now {
        return Err(format!(
            "the ticket has expired{}",
            clock_hint(ticket.issued_at, now)
        ));
    }

    if ticket.expires_at > now + MAX_ENVELOPE_AHEAD_MS {
        return Err(format!(
            "the ticket expires too far ahead{}",
            clock_hint(ticket.issued_at, now)
        ));
    }

    // The backend signs five minutes; a longer life is not one of its tickets.
    if ticket.expires_at > ticket.issued_at.saturating_add(FILES_TICKET_LIFETIME_MS) {
        return Err("the ticket lives longer than the backend signs".into());
    }

    Ok(ticket)
}

/// Whether this is the backend's notice that `device_id` was removed from its account: signed with the device's own secret under the
/// `removed` domain, which nothing else is signed in, and naming the device. It has no expiry: a removed device never comes back (a new
/// pairing has an id and a secret of its own), so an old notice says nothing false.
pub fn removal_notice_holds(secret: &str, device_id: &str, signed: &Signed) -> bool {
    if !verify(secret, Domain::Removed, &signed.payload, &signed.signature) {
        return false;
    }

    serde_json::from_str::<Value>(&signed.payload).is_ok_and(|notice| {
        notice["v"] == 1 && notice["kind"] == "removed" && notice["deviceId"] == device_id
    })
}

pub fn sign_value(secret: &str, domain: Domain, value: &Value) -> Signed {
    let payload = value.to_string();
    let signature = sign(secret, domain, &payload);

    Signed { payload, signature }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    const SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    /// Shared with `backend/lunora/devices/lib/signing.test.ts`.
    #[test]
    fn matches_the_backend_vectors() {
        assert_eq!(
            sign(SECRET, Domain::Call, r#"{"v":1,"kind":"call"}"#),
            "1b5fba44e5ec8d6a71b4b7d5b471382b89ca9b147ab0cf28976e9e7756a73ef6"
        );
        assert_eq!(
            sign(SECRET, Domain::Result, r#"{"v":1,"kind":"result"}"#),
            "daa229ed46e84f7169dea3c844bd5e85f69954c9c8dbf8e602d2e6bdee544925"
        );
        assert_eq!(
            sign(SECRET, Domain::Manifest, r#"{"v":1,"kind":"manifest"}"#),
            "594692da0c9e03e5b885fcecd59e21c8f9cc61c2bf6ca11f75da1ace7da8687f"
        );
        assert_eq!(
            sign(SECRET, Domain::Progress, r#"{"v":1,"kind":"progress"}"#),
            "11754e18ca1e841537e220af075d8908a42cb8bca86d8f0f133068e3a5d479c0"
        );
        assert_eq!(
            sign(SECRET, Domain::JobEnd, r#"{"v":1,"kind":"job_end"}"#),
            "7b2e94284850d02e5f694e691e3ccd665a79f07b70350d27f7f0ccb65b855df4"
        );
        assert_eq!(
            sign(SECRET, Domain::Service, r#"{"v":1,"kind":"service"}"#),
            "e21fc6bd80a9dbbc5f299183fcf2507089fa9279691d01be4eb225a35b63e8ec"
        );
        assert_eq!(
            sign(SECRET, Domain::Turn, r#"{"v":1,"kind":"turn"}"#),
            "8b75ddba17829fcc48f06be01cd218becd5ebe06877e6b92800587cba4a946b4"
        );
        assert_eq!(
            sign(SECRET, Domain::Upload, r#"{"v":1,"kind":"upload"}"#),
            "2eb42cf81aa660042f1289aa45be5f1625595dbe5575ddde914114cde70a0d1d"
        );
        assert_eq!(
            sign(
                SECRET,
                Domain::WorktreeState,
                r#"{"v":1,"kind":"worktree_state"}"#
            ),
            "77804c01580db102373da77dce6870b801a1c0e4f4bde4209470865ebf646b5d"
        );
        assert_eq!(
            sign(SECRET, Domain::Files, r#"{"v":1,"kind":"files"}"#),
            "1306dc43f4db8a468d039422f368cd6a8070ae51b2f335574c1bfc6480d6ca3e"
        );
        assert_eq!(
            sign(SECRET, Domain::Load, r#"{"v":1,"kind":"load"}"#),
            "e7ccf07881cb0eb82ac242312e65340bd426fff95c490ff30bdf018ff30334fc"
        );
        assert_eq!(
            sign(SECRET, Domain::Preview, r#"{"v":1,"kind":"preview"}"#),
            "7d73471ae58622b95c1610cbb786b7b1c802fe86d4d622a0e2ea3413879d2a2a"
        );
        assert_eq!(
            sign(
                SECRET,
                Domain::AgentUsage,
                r#"{"v":1,"kind":"agent_usage"}"#
            ),
            "e658189cc9d75fde05f5ac22bd79f2fe6c1e37299dde8b56a1f3a21fe1853adb"
        );
        assert_eq!(
            sign(SECRET, Domain::Removed, r#"{"v":1,"kind":"removed"}"#),
            "81beaa92471e3aa8a8eb579b11aa142751cddfb601f6052b3e3433b92fa6fc77"
        );
    }

    #[test]
    fn a_removal_notice_holds_only_for_the_device_it_names_and_only_from_the_backend() {
        let notice = |value: Value| sign_value(SECRET, Domain::Removed, &value);
        let removed = json!({ "v": 1, "kind": "removed", "deviceId": "dev1", "removedAt": 1_000 });

        assert!(removal_notice_holds(
            SECRET,
            "dev1",
            &notice(removed.clone())
        ));
        // Another device, and a pairing of the same computer that has a secret of its own.
        assert!(!removal_notice_holds(
            SECRET,
            "dev2",
            &notice(removed.clone())
        ));
        assert!(!removal_notice_holds(
            &"f".repeat(64),
            "dev1",
            &notice(removed.clone())
        ));
        // Signed for this device, but as something else: a turn post says what it likes in its fields.
        assert!(!removal_notice_holds(
            SECRET,
            "dev1",
            &sign_value(SECRET, Domain::Turn, &removed)
        ));
        assert!(!removal_notice_holds(
            SECRET,
            "dev1",
            &notice(json!({ "v": 1, "kind": "removal", "deviceId": "dev1" }))
        ));
        assert!(!removal_notice_holds(
            SECRET,
            "dev1",
            &Signed {
                payload: removed.to_string(),
                signature: String::new()
            }
        ));
    }

    fn files_ticket(overrides: Value) -> Signed {
        let mut base = json!({
            "v": 1, "kind": "files", "deviceId": "dev1", "sessionId": "s1", "folderId": "f1",
            "issuedAt": 1_000, "expiresAt": 1_000 + FILES_TICKET_LIFETIME_MS, "nonce": "n1"
        });

        for (key, value) in overrides.as_object().unwrap() {
            base[key] = value.clone();
        }

        sign_value(SECRET, Domain::Files, &base)
    }

    /// The ticket the backend signs, byte for byte, with the signature its own test pins (`backend/lunora/acp/files.test.ts`):
    /// a change to the domain or to how the signed bytes are made on either side fails both suites.
    #[test]
    fn the_ticket_the_backend_signs_is_one_this_core_accepts() {
        let signed = Signed {
            payload: r#"{"v":1,"kind":"files","deviceId":"dev1","sessionId":"s1","folderId":"f1","worktreeId":"0a1b2c3d","issuedAt":1000,"expiresAt":301000,"nonce":"n1"}"#.into(),
            signature: "a9bad8abfb00e8397d3e64bb35e60f94b1606151dd71da08197c40b5f116538a".into(),
        };
        let ticket = verify_files_ticket(SECRET, "dev1", &signed, 2_000).unwrap();

        assert_eq!(
            (
                ticket.session_id.as_str(),
                ticket.folder_id.as_str(),
                ticket.worktree_id.as_deref()
            ),
            ("s1", "f1", Some("0a1b2c3d"))
        );
        assert_eq!(
            ticket.expires_at - ticket.issued_at,
            FILES_TICKET_LIFETIME_MS
        );
        // The same bytes under another domain are not a ticket.
        assert!(verify_files_ticket(
            SECRET,
            "dev1",
            &Signed {
                signature: sign(SECRET, Domain::Call, &signed.payload),
                payload: signed.payload.clone(),
            },
            2_000
        )
        .is_err());
    }

    #[test]
    fn a_files_ticket_is_good_until_it_expires_and_is_not_used_up() {
        let signed = files_ticket(json!({ "worktreeId": "0a1b2c3d" }));

        // The same ticket serves many requests: no nonce is spent.
        for now in [2_000, 3_000, 1_000 + FILES_TICKET_LIFETIME_MS - 1] {
            let ticket = verify_files_ticket(SECRET, "dev1", &signed, now).unwrap();

            assert_eq!(
                (ticket.session_id.as_str(), ticket.folder_id.as_str()),
                ("s1", "f1")
            );
            assert_eq!(ticket.worktree_id.as_deref(), Some("0a1b2c3d"));
        }

        assert!(
            verify_files_ticket(SECRET, "dev1", &files_ticket(json!({})), 2_000)
                .unwrap()
                .worktree_id
                .is_none()
        );
    }

    #[test]
    fn a_worktree_state_signature_is_no_other_domain_s_signature() {
        let payload = r#"{"v":1,"kind":"worktree_state"}"#;

        for other in [
            Domain::Call,
            Domain::Result,
            Domain::Manifest,
            Domain::Progress,
            Domain::Turn,
            Domain::Upload,
        ] {
            assert!(!verify(
                SECRET,
                other,
                payload,
                &sign(SECRET, Domain::WorktreeState, payload)
            ));
            assert!(!verify(
                SECRET,
                Domain::WorktreeState,
                payload,
                &sign(SECRET, other, payload)
            ));
        }
    }

    #[test]
    fn a_files_ticket_is_refused_when_expired_forged_or_for_another_device() {
        let signed = files_ticket(json!({}));
        let expired = 1_000 + FILES_TICKET_LIFETIME_MS;

        // Expired, and replayed after it expired.
        assert!(verify_files_ticket(SECRET, "dev1", &signed, expired).is_err());
        assert!(verify_files_ticket(SECRET, "dev1", &signed, expired + 60_000).is_err());
        // Another device, another secret, an altered payload.
        assert!(verify_files_ticket(SECRET, "dev2", &signed, 2_000).is_err());
        assert!(verify_files_ticket(&"f".repeat(64), "dev1", &signed, 2_000).is_err());

        let mut altered = signed.clone();

        altered.payload = altered.payload.replace("\"s1\"", "\"s2\"");
        assert!(verify_files_ticket(SECRET, "dev1", &altered, 2_000).is_err());
        // A life longer than five minutes is not one the backend signs.
        assert!(verify_files_ticket(
            SECRET,
            "dev1",
            &files_ticket(json!({ "expiresAt": 1_000 + FILES_TICKET_LIFETIME_MS + 1 })),
            2_000
        )
        .is_err());
        // Too far ahead: the backend never signs a life this long.
        assert!(verify_files_ticket(
            SECRET,
            "dev1",
            &files_ticket(
                json!({ "issuedAt": 2_000 + MAX_ENVELOPE_AHEAD_MS, "expiresAt": 2_000 + MAX_ENVELOPE_AHEAD_MS + 1 })
            ),
            2_000
        )
        .is_err());
        // A call signature is not a ticket, and a ticket signature is not a call.
        let as_call = Signed {
            signature: sign(SECRET, Domain::Call, &signed.payload),
            payload: signed.payload.clone(),
        };

        assert!(verify_files_ticket(SECRET, "dev1", &as_call, 2_000).is_err());
        assert!(!verify(
            SECRET,
            Domain::Call,
            &signed.payload,
            &signed.signature
        ));
    }

    #[test]
    fn a_files_ticket_with_the_wrong_shape_is_refused() {
        for overrides in [
            json!({ "kind": "call" }),
            json!({ "v": 2 }),
            json!({ "sessionId": "" }),
            json!({ "folderId": "f".repeat(129) }),
            json!({ "worktreeId": "" }),
            json!({ "nonce": "" }),
        ] {
            assert!(
                verify_files_ticket(SECRET, "dev1", &files_ticket(overrides.clone()), 2_000)
                    .is_err(),
                "{overrides}"
            );
        }
    }

    #[test]
    fn an_upload_signature_is_not_a_turn_signature() {
        let payload = r#"{"v":1,"kind":"upload"}"#;

        assert!(!verify(
            SECRET,
            Domain::Turn,
            payload,
            &sign(SECRET, Domain::Upload, payload)
        ));
        assert!(!verify(
            SECRET,
            Domain::Upload,
            payload,
            &sign(SECRET, Domain::Turn, payload)
        ));
    }

    #[test]
    fn a_turn_signature_is_not_a_call_or_result_signature() {
        let payload = r#"{"v":1,"kind":"turn"}"#;

        assert!(!verify(
            SECRET,
            Domain::Call,
            payload,
            &sign(SECRET, Domain::Turn, payload)
        ));
        assert!(!verify(
            SECRET,
            Domain::Turn,
            payload,
            &sign(SECRET, Domain::Result, payload)
        ));
    }

    fn envelope(overrides: Value) -> Signed {
        let mut base = json!({
            "v": 1, "kind": "call", "callId": "c1", "deviceId": "dev1", "tool": "fs_read",
            "input": { "path": "a.txt" }, "threadId": "t1", "threadTitle": "T",
            "taintedBy": [], "issuedAt": 1_000, "expiresAt": 10_000, "nonce": "n1"
        });

        for (key, value) in overrides.as_object().unwrap() {
            base[key] = value.clone();
        }

        sign_value(SECRET, Domain::Call, &base)
    }

    #[test]
    fn accepts_a_fresh_envelope_once() {
        let mut nonces = NonceSet::default();
        let signed = envelope(json!({}));

        let call = verify_call(SECRET, "dev1", &signed, 2_000, &mut nonces).unwrap();
        assert_eq!(call.tool, "fs_read");
        assert!(verify_call(SECRET, "dev1", &signed, 2_000, &mut nonces).is_err());
    }

    fn nonce_file(name: &str) -> (TestDir, PathBuf) {
        let dir = TestDir::at(&format!("device-nonces-{name}"));
        let path = dir.join("device-nonces.json");

        (dir, path)
    }

    static NEXT_NONCE: AtomicU64 = AtomicU64::new(0);

    fn fresh_nonce() -> String {
        format!(
            "{}-{}",
            std::process::id(),
            NEXT_NONCE.fetch_add(1, Ordering::Relaxed)
        )
    }

    #[test]
    fn a_stored_nonce_is_still_refused_after_a_restart() {
        let (_dir, path) = nonce_file("reload");
        let first = fresh_nonce();
        let second = fresh_nonce();
        let mut before = NonceSet::persisted(&path, 1_000);

        assert!(before.insert(&first, 10_000, 1_000));

        let mut after = NonceSet::persisted(&path, 2_000);
        assert!(!after.insert(&first, 10_000, 2_000));
        assert!(after.insert(&second, 10_000, 2_000));
    }

    /// An empty history in the place of one that could not be read would let a call that was already accepted run again.
    #[test]
    fn no_call_is_accepted_until_the_history_can_be_read() {
        let (_dir, path) = nonce_file("unread");
        let nonce = fresh_nonce();

        // A folder in its place: there, and not readable on any system.
        std::fs::create_dir_all(&path).unwrap();

        let mut nonces = NonceSet::persisted(&path, 1_000);

        assert!(!nonces.insert(&nonce, 10_000, 1_000));

        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, json!({ &nonce: 10_000 }).to_string()).unwrap();

        assert!(!nonces.insert(&nonce, 10_000, 1_000));
        assert!(nonces.insert(&fresh_nonce(), 10_000, 1_000));
    }

    #[test]
    fn after_a_damaged_history_no_call_is_accepted_until_the_old_ones_expired() {
        let (_dir, path) = nonce_file("damaged");
        let over = 1_000 + MAX_ENVELOPE_AHEAD_MS;

        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{ not json").unwrap();

        assert!(!NonceSet::persisted(&path, 1_000).insert(&fresh_nonce(), over, 1_000));

        // Nor after a restart, which does not begin the wait anew.
        let mut nonces = NonceSet::persisted(&path, 2_000);

        assert!(!nonces.insert(&fresh_nonce(), over, 2_000));
        assert!(nonces.insert(&fresh_nonce(), over + 10_000, over));
    }

    #[test]
    fn a_wait_written_by_a_clock_that_ran_ahead_is_no_longer_than_any_other() {
        let day = 24 * 60 * 60 * 1000;
        let start = 10 * day;

        // Corrected before the next start, and corrected while the app runs.
        for restarts in [true, false] {
            let (_dir, path) = nonce_file(&format!("ahead-{restarts}"));

            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "{ not json").unwrap();

            let mut nonces = NonceSet::persisted(&path, start + day);

            if restarts {
                nonces = NonceSet::persisted(&path, start);
            }

            assert!(!nonces.insert(&fresh_nonce(), start + 1, start));

            // A later start does not begin it anew either.
            if restarts {
                nonces = NonceSet::persisted(&path, start + MAX_ENVELOPE_AHEAD_MS - 1);
            }

            let over = start + MAX_ENVELOPE_AHEAD_MS;

            assert!(!nonces.insert(&fresh_nonce(), over + 1, over - 1));
            assert!(nonces.insert(&fresh_nonce(), over + 1, over));
        }
    }

    #[test]
    fn a_refusal_during_the_wait_says_why_and_for_how_long() {
        let (_dir, path) = nonce_file("wait-words");

        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "{ not json").unwrap();

        let mut nonces = NonceSet::persisted(&path, 1_000);
        let left = nonces.wait_left(1_000 + 60_000).unwrap();

        assert!(wait_words(left).contains("was damaged, so it accepts none for about 14 minutes"));
        assert_eq!(nonces.wait_left(1_000 + MAX_ENVELOPE_AHEAD_MS), None);
    }

    #[test]
    fn an_expired_nonce_is_pruned_on_load() {
        let (_dir, path) = nonce_file("prune");
        let old = fresh_nonce();
        let mut before = NonceSet::persisted(&path, 1_000);

        assert!(before.insert(&old, 5_000, 1_000));

        let mut after = NonceSet::persisted(&path, 6_000);
        assert!(after.insert(&old, 20_000, 6_000));
    }

    #[test]
    fn refuses_a_forged_or_altered_envelope() {
        let mut nonces = NonceSet::default();
        let mut signed = envelope(json!({}));

        signed.payload = signed.payload.replace("a.txt", "b.txt");
        assert!(verify_call(SECRET, "dev1", &signed, 2_000, &mut nonces).is_err());

        let other = sign_value(
            &"f".repeat(64),
            Domain::Call,
            &serde_json::from_str(&envelope(json!({})).payload).unwrap(),
        );
        assert!(verify_call(SECRET, "dev1", &other, 2_000, &mut nonces).is_err());
    }

    #[test]
    fn refuses_a_result_signature_replayed_as_a_call() {
        let mut nonces = NonceSet::default();
        let call = envelope(json!({}));
        let as_result = Signed {
            signature: sign(SECRET, Domain::Result, &call.payload),
            payload: call.payload,
        };

        assert!(verify_call(SECRET, "dev1", &as_result, 2_000, &mut nonces).is_err());
    }

    #[test]
    fn refuses_another_device_expired_and_far_future_envelopes() {
        let mut nonces = NonceSet::default();

        assert!(verify_call(SECRET, "dev2", &envelope(json!({})), 2_000, &mut nonces).is_err());
        assert!(verify_call(
            SECRET,
            "dev1",
            &envelope(json!({ "nonce": "n2" })),
            10_000,
            &mut nonces
        )
        .is_err());
        assert!(verify_call(
            SECRET,
            "dev1",
            &envelope(json!({ "nonce": "n3", "expiresAt": 2_000 + MAX_ENVELOPE_AHEAD_MS + 1 })),
            2_000,
            &mut nonces
        )
        .is_err());
    }

    #[test]
    fn a_skewed_clock_is_named_in_the_refusal() {
        let mut nonces = NonceSet::default();
        let ten_minutes = 10 * 60 * 1000;

        // This computer is ten minutes ahead of the server: indistinguishable from a call held that long, so no blame.
        let ahead = verify_call(
            SECRET,
            "dev1",
            &envelope(json!({ "nonce": "n4", "issuedAt": 1_000, "expiresAt": 5_000 })),
            1_000 + ten_minutes,
            &mut nonces,
        )
        .unwrap_err();

        assert_eq!(ahead, "the request has expired");

        // This computer is twenty minutes behind: the call looks like it expires far in the future.
        let signed_at = 100 * 60 * 1000;
        let behind = verify_call(
            SECRET,
            "dev1",
            &envelope(
                json!({ "nonce": "n5", "issuedAt": signed_at, "expiresAt": signed_at + 5_000 }),
            ),
            signed_at - 20 * 60 * 1000,
            &mut nonces,
        )
        .unwrap_err();

        assert!(behind.contains("too far ahead"), "{behind}");
        assert!(behind.contains("20 minutes behind the server"), "{behind}");
    }

    #[test]
    fn a_slow_answer_does_not_blame_the_clock() {
        let mut nonces = NonceSet::default();
        let expired = verify_call(
            SECRET,
            "dev1",
            &envelope(json!({ "nonce": "n6", "issuedAt": 1_000, "expiresAt": 2_000 })),
            3_000,
            &mut nonces,
        )
        .unwrap_err();

        assert_eq!(expired, "the request has expired");
    }
}
