//! What a signed `acp_handoff` may ask for, and the one bounded document the computer signs back for it.
//!
//! A handoff carries the uncommitted work of a chat to another computer through the repository's own remote: `plan` reads, `capture` makes one
//! commit outside the repository and pushes it as one branch (`neore/handoff/<id>`), `delete` takes the pushed branch away again. The call names ids, a mode,
//! the plan's token and two keyed hashes, and nothing that is a place: the folder (or the chat's registered worktree) comes from the core's own
//! record of the open session (`acp_sessions`) and from the person's approval, a delete's from the approval alone. Everything about the repository
//! is judged by the desktop (`apps/desktop/src/acp/handoff/`).
//!
//! `repoKey` and `seal` are hashes under a key of this account's: the first stands for the remote's address, the second for the commit that was pushed.
//! The backend derives that key from a secret of its own and gives it to the account's computers. So whoever reads the stored rows alone learns
//! neither, and one account's hashes say nothing about another's; the backend itself could test a guess (an address it already suspects) against one.
//!
//! [`output`] is the only way an answer is signed: a closed shape, bounded like a move's, and a call that ends any other way is refused with one
//! of [`REFUSALS`].

use serde::{Deserialize, Serialize};

use crate::acp_move::{path_ok, token_ok, Change, Fate, Totals, LIST_MAX_BYTES, LIST_MAX_PATHS};

const KEYED_HASH_LEN: usize = 32;

/// The fixed words a handoff is refused with once the core let it through: the backend and the web match them, so they are tokens.
pub const REFUSALS: [&str; 29] = [
    "branch_changed",
    "branch_unknown",
    "changed_since",
    "deadline",
    "delete_failed",
    "different_repository",
    "failed",
    "git_failed",
    "interrupted",
    "large_in_commits",
    "no_remote",
    "no_room",
    "no_thread",
    "not_a_repository",
    "not_idle",
    "not_on_remote_yet",
    "nothing_to_carry",
    "other_chat_running",
    "push_failed",
    "push_unknown",
    "remote_moved",
    "remote_unreachable",
    "remote_unsupported",
    "secret_in_commits",
    "session_gone",
    "too_many_changes",
    "unsafe_state",
    "unsupported_platform",
    "work_running",
];

/// Why a file is not carried.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Why {
    /// A git filter would change it on its way into a commit, an encrypting one above all, and no filter runs for a handoff.
    Filtered,
    HardLinked,
    Hidden,
    Ignored,
    /// Kept in large file storage: the commit would hold a pointer to content the remote does not have.
    LargeFile,
    /// The shared secret detector found something in its contents.
    LooksSecret,
    NestedRepository,
    NotAFile,
    Secret,
    Submodule,
    TooLarge,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
struct Row {
    change: Change,
    fate: Fate,
    path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    why: Option<Why>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct HandoffOutput {
    /// Local commits the remote does not have, which a push takes along.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    commits: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    more: Option<bool>,
    phrase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rows: Option<Vec<Row>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    totals: Option<Totals>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unnamed: Option<u32>,
}

/// A keyed hash as the desktop makes one (`repo-key.ts`): 32 lower-case hex digits.
pub fn keyed_hash_ok(value: &str) -> bool {
    value.len() == KEYED_HASH_LEN
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn row_ok(row: &Row) -> bool {
    match (row.fate, row.why) {
        (Fate::Copied, None) => path_ok(&row.path, false),
        (Fate::Stays, Some(why)) => path_ok(&row.path, why == Why::Secret),
        _ => false,
    }
}

/// Checks the document the desktop wants signed and returns it as the core will sign it (re-serialised, so nothing the check did not look at
/// can ride along). `Err` is a short phrase, never the document.
pub fn output(body: &str) -> Result<String, String> {
    const REFUSED: &str = "that handoff result is not one the computer signs";

    if body.len() > LIST_MAX_BYTES {
        return Err(REFUSED.to_owned());
    }

    let parsed: HandoffOutput = serde_json::from_str(body).map_err(|_| REFUSED.to_owned())?;
    let has_list = parsed.more.is_some()
        || parsed.rows.is_some()
        || parsed.token.is_some()
        || parsed.unnamed.is_some();
    let has_counts = parsed.commits.is_some() && parsed.totals.is_some();
    let shape_ok = match parsed.phrase.as_str() {
        "planned" => {
            has_counts
                && parsed.seal.is_none()
                && parsed.more.is_some()
                && parsed.unnamed.is_some()
                && parsed.token.as_deref().is_some_and(token_ok)
                && parsed
                    .rows
                    .as_ref()
                    .is_some_and(|rows| rows.len() <= LIST_MAX_PATHS && rows.iter().all(row_ok))
        }
        "captured" => has_counts && !has_list && parsed.seal.as_deref().is_some_and(keyed_hash_ok),
        "deleted" => {
            !has_list
                && parsed.commits.is_none()
                && parsed.totals.is_none()
                && parsed.seal.is_none()
        }
        _ => false,
    };

    if !shape_ok {
        return Err(REFUSED.to_owned());
    }

    let text = serde_json::to_string(&parsed).map_err(|_| REFUSED.to_owned())?;

    if text.len() > LIST_MAX_BYTES {
        return Err(REFUSED.to_owned());
    }

    Ok(text)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffMode {
    Capture,
    Delete,
    Plan,
}

mod command {
    use serde_json::{Map, Value};

    use crate::acp_call::{id_of, refusal, AcpCommand, CommitWorktree};
    use crate::acp_move::{token_ok, SESSION_NOT_OPEN};
    use crate::acp_worktree::{consent_for_id, valid_id};
    use crate::engine::DeviceState;
    use crate::store::Host;

    use super::{keyed_hash_ok, HandoffMode};

    /// The keys of each mode, all of them required but a delete's `seal`: a push nobody heard the end of has none, and the computer that made it
    /// knows the commit by its own note. Any other key, a path above all, refuses the call.
    fn keys_of(mode: HandoffMode) -> &'static [&'static str] {
        match mode {
            HandoffMode::Capture => &["handoffId", "mode", "repoKey", "sessionId", "token"],
            HandoffMode::Delete => &["folderId", "handoffId", "mode", "repoKey", "seal"],
            HandoffMode::Plan => &["mode", "repoKey", "sessionId"],
        }
    }

    fn text_of(
        object: &Map<String, Value>,
        key: &str,
        ok: fn(&str) -> bool,
    ) -> Result<Option<String>, String> {
        match object.get(key) {
            None => Ok(None),
            Some(Value::String(text)) if ok(text) => Ok(Some(text.clone())),
            Some(_) => Err("a handoff's ids are not of the right shape".to_owned()),
        }
    }

    impl DeviceState {
        /// A handoff runs on this computer, in the open session's own folder or worktree (a delete: in an approved folder). A server is refused.
        pub(crate) fn acp_handoff_command(
            &self,
            input: &Value,
            host: Option<&Host>,
        ) -> Result<AcpCommand, String> {
            if host.is_some() {
                return refusal("a handoff runs on this computer, not on a server");
            }

            let Some(object) = input.as_object() else {
                return refusal("a handoff names ids and a mode");
            };
            let mode = match object.get("mode").and_then(Value::as_str) {
                Some("plan") => HandoffMode::Plan,
                Some("capture") => HandoffMode::Capture,
                Some("delete") => HandoffMode::Delete,
                _ => return refusal("a handoff is a plan, a capture or a delete"),
            };
            let keys = keys_of(mode);
            let may_lack = |key: &str| mode == HandoffMode::Delete && key == "seal";

            if object.keys().any(|key| !keys.contains(&key.as_str()))
                || keys
                    .iter()
                    .any(|key| !object.contains_key(*key) && !may_lack(key))
            {
                return refusal("a handoff names the ids of its mode and nothing else");
            }

            let handoff_id = text_of(object, "handoffId", valid_id)?;
            let seal = text_of(object, "seal", keyed_hash_ok)?;
            let token = text_of(object, "token", token_ok)?;
            let Some(repo_key) = text_of(object, "repoKey", keyed_hash_ok)? else {
                return refusal("a handoff names its repository");
            };
            let settings = self.settings();
            let (root, session_id) = if mode == HandoffMode::Delete {
                let Some(folder_id) = id_of(input, "folderId") else {
                    return refusal("a delete names a folder");
                };

                (consent_for_id(&settings, None, &folder_id, None), None)
            } else {
                let Some(session_id) = id_of(input, "sessionId") else {
                    return refusal("a handoff names a session");
                };
                // The session is the core's own record of a start it verified and the desktop reported open: its folder, worktree and agent are not
                // the call's words.
                let Some(open) = self.acp_sessions.get(&session_id) else {
                    return refusal(SESSION_NOT_OPEN);
                };

                (
                    consent_for_id(
                        &settings,
                        Some(&open.identity.agent_key),
                        &open.identity.folder_id,
                        open.identity.worktree_id.as_deref(),
                    ),
                    Some(session_id),
                )
            };
            let Some(root) = root else {
                return refusal("not approved on this computer");
            };

            Ok(AcpCommand::Handoff {
                folder_id: root.consent.folder_id,
                folder_path: root.consent.folder_path,
                handoff_id,
                mode,
                repo_key,
                seal,
                session_id,
                token,
                worktree: root.worktree.map(|worktree| CommitWorktree {
                    id: worktree.id,
                    path: worktree.path,
                }),
            })
        }
    }
}

#[cfg(all(test, unix))]
mod tests;
