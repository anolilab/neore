//! What a signed `acp_retire` may ask for, and the one bounded document the computer signs back for it.
//!
//! Of the chats one message was sent to, a person keeps one. A retire is for one of the others: its agent is ended, what its worktree holds is
//! committed to the worktree's own branch, and the worktree is removed. The call names ids and nothing that is a place, and its word alone removes
//! nothing: [`refusal_of`] judges it against this computer's own registry, which holds the chat a worktree was made for and the run that chat was
//! started in ([`AcpWorktree::run_id`](crate::acp_worktree::AcpWorktree), written when the worktree was made). The desktop asks the same rule
//! again right before each step ([`DeviceState::acp_retire_refusal`]).
//!
//! The answer is a closed document: `removed`, or `stayed` with one of [`REASONS`]. [`output`] is the only way one is signed.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::acp_call::{id_of, refusal, AcpCommand};
use crate::acp_worktree::{
    consent_for_id, registered_as, run_holds, valid_branch, valid_commit, valid_id, valid_run,
    worktrees_on,
};
use crate::engine::DeviceState;
use crate::store::{Host, Settings};

const KEYS: [&str; 4] = ["folderId", "keptThreadId", "runId", "worktreeId"];

/// What the registry says against a retire. The backend and the web match these words.
pub const NOT_REGISTERED: &str = "not_registered";
pub const OTHER_CHAT: &str = "other_chat";
pub const NOT_OF_RUN: &str = "not_of_run";
pub const KEPT_CHAT: &str = "kept_chat";
pub const KEPT_GONE: &str = "kept_gone";
pub const NOT_ENABLED: &str = "not_enabled";
pub const NOT_APPROVED: &str = "not_approved";

/// Why a worktree stayed, as the desktop answers it.
pub const REASONS: [&str; 28] = [
    NOT_REGISTERED,
    OTHER_CHAT,
    NOT_OF_RUN,
    KEPT_CHAT,
    KEPT_GONE,
    NOT_ENABLED,
    NOT_APPROVED,
    "agent_running",
    "commit_failed",
    "commit_refused",
    "detached",
    "elsewhere",
    "failed",
    "git_refused",
    "half_removed",
    "hidden_files",
    "ignored_files",
    "in_progress",
    "in_use",
    "loose_commits",
    "not_there",
    "other_kept",
    "own_repository",
    "pairing_changed",
    "still_removing",
    "too_late",
    "unreadable",
    "unsaved",
];

const OUTPUT_MAX_BYTES: usize = 1024;

/// The ids of one retire: the worktree, the chat it must have been made for, the run that chat must be of, and the chat of that run that is kept.
#[derive(Clone, Copy, Debug)]
pub struct Retire<'a> {
    pub folder_id: &'a str,
    pub kept_thread_id: &'a str,
    pub run_id: &'a str,
    pub thread_id: &'a str,
    pub worktree_id: &'a str,
}

/// Why this computer does not retire the worktree, or `None`. One rule for the call and for every step of it. A worktree git deleted only a part of is
/// not refused here: what becomes of it is the removal's to say.
pub(crate) fn refusal_of(settings: &Settings, retire: &Retire) -> Option<&'static str> {
    let Some(worktree) = registered_as(settings, retire.folder_id, retire.worktree_id) else {
        return Some(NOT_REGISTERED);
    };

    if worktree.thread_id == retire.kept_thread_id {
        return Some(KEPT_CHAT);
    }

    if worktree.thread_id != retire.thread_id {
        return Some(OTHER_CHAT);
    }

    // One made before this computer kept the run says nothing of it, and nothing the call says can stand in for that.
    if worktree.run_id.as_deref() != Some(retire.run_id) {
        return Some(NOT_OF_RUN);
    }

    // Whatever the calls say, one worktree of the run stays here: the one of the chat they name as kept.
    if !run_holds(
        settings,
        retire.folder_id,
        retire.run_id,
        retire.kept_thread_id,
    ) {
        return Some(KEPT_GONE);
    }

    if consent_for_id(settings, None, retire.folder_id, None).is_none() {
        return Some(NOT_APPROVED);
    }

    (!worktrees_on(settings, retire.folder_id)).then_some(NOT_ENABLED)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RetireOutput {
    /// The branch the work is on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    /// The commit that branch was on when the folder was left.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    commit: Option<String>,
    phrase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

/// Checks the document the desktop wants signed and returns it as the core will sign it. `Err` is a short phrase, never the document.
pub fn output(body: &str) -> Result<String, String> {
    const REFUSED: &str = "that result is not one the computer signs";

    if body.len() > OUTPUT_MAX_BYTES {
        return Err(REFUSED.to_owned());
    }

    let parsed: RetireOutput = serde_json::from_str(body).map_err(|_| REFUSED.to_owned())?;
    let shape_ok = match (parsed.phrase.as_str(), parsed.reason.as_deref()) {
        // Without them the work is where nobody knows any more, and no branch is named.
        ("removed", None) => parsed.branch.is_some() == parsed.commit.is_some(),
        // The commit is the one on no branch, so the person can put one on it.
        ("stayed", Some("loose_commits")) => parsed.branch.is_none(),
        ("stayed", Some(reason)) => {
            REASONS.contains(&reason) && parsed.branch.is_some() == parsed.commit.is_some()
        }
        _ => false,
    };

    if !shape_ok
        || !parsed.branch.as_deref().is_none_or(valid_branch)
        || !parsed.commit.as_deref().is_none_or(valid_commit)
    {
        return Err(REFUSED.to_owned());
    }

    serde_json::to_string(&parsed).map_err(|_| REFUSED.to_owned())
}

impl DeviceState {
    /// Whether the worktree may still be retired, asked by the desktop inside the worktree's lock before each step. `None` when it may.
    pub fn acp_retire_refusal(&self, retire: &Retire) -> Option<&'static str> {
        refusal_of(&self.settings(), retire)
    }

    /// `thread_id` is the chat the backend made the call for, from the signed envelope.
    pub(crate) fn acp_retire_command(
        &self,
        input: &Value,
        thread_id: Option<&str>,
        host: Option<&Host>,
    ) -> Result<AcpCommand, String> {
        if host.is_some() {
            return refusal("a worktree is removed on this computer, not on a server");
        }

        let known_keys = input
            .as_object()
            .is_some_and(|object| object.keys().all(|key| KEYS.contains(&key.as_str())));

        if !known_keys {
            return refusal("a retire names ids, never a path");
        }

        let (
            Some(folder_id),
            Some(kept_thread_id),
            Some(run_id),
            Some(worktree_id),
            Some(thread_id),
        ) = (
            id_of(input, "folderId"),
            id_of(input, "keptThreadId"),
            id_of(input, "runId").filter(|id| valid_run(id)),
            id_of(input, "worktreeId").filter(|id| valid_id(id)),
            thread_id.map(str::to_owned),
        )
        else {
            return refusal("a retire names a folder, a worktree, its run and the chat to keep");
        };

        let refused = self.acp_retire_refusal(&Retire {
            folder_id: &folder_id,
            kept_thread_id: &kept_thread_id,
            run_id: &run_id,
            thread_id: &thread_id,
            worktree_id: &worktree_id,
        });

        match refused {
            Some(reason) => refusal(reason),
            None => Ok(AcpCommand::Retire {
                folder_id,
                kept_thread_id,
                run_id,
                thread_id,
                worktree_id,
            }),
        }
    }
}

#[cfg(test)]
mod tests;
