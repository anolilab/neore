//! What a signed `acp_move` may ask for, and the one bounded document the computer signs back for it.
//!
//! A move carries the uncommitted work of a thread that runs in an approved folder into a new git worktree of that folder. The call names a
//! session and a mode, and nothing that is a place: `plan` reads, `apply` makes the worktree and copies. The folder comes from the core's own
//! record of the open session (`acp_sessions`: the ids a verified start announced), and must be the approved folder itself, never a worktree;
//! the folder's worktrees switch (set only in the local window) must be on. Files are copied by [`DeviceState::acp_move_copy`], which takes
//! ids and a relative path and walks both roots without following a link.
//!
//! The answer is its own closed document, like a restore's (`acp_checkpoint.rs`): a plan's rows, totals and token, or the phrase `ready` with
//! totals and the branch. [`output`] is the only way one is signed: a closed shape, at most [`LIST_MAX_BYTES`] and [`LIST_MAX_PATHS`], and
//! every path in it judged the way the writer judges one. A move that ends any other way is refused with one of [`REFUSALS`].

use serde::{Deserialize, Serialize};

/// The most rows a plan lists. Totals count every file; more rows than this are left out (`more`), never a refusal.
pub const LIST_MAX_PATHS: usize = 200;
/// The whole signed document, in bytes.
pub const LIST_MAX_BYTES: usize = 16 * 1024;
const TOKEN_LEN: usize = 64;
const PREFIX_MAX_BYTES: usize = 40;

/// The fixed words a move is refused with once the core let it through: the backend and the web match them, so they are tokens.
pub const REFUSALS: [&str; 20] = [
    "already_in_worktree",
    "changed_since",
    "copy_failed",
    "deadline",
    "failed",
    "git_failed",
    "interrupted",
    "no_room",
    "no_thread",
    "not_a_repository",
    "not_idle",
    "other_chat_running",
    "session_gone",
    "too_many_changes",
    "too_many_worktrees",
    "unsafe_state",
    "unsupported_platform",
    "work_running",
    "worktree_failed",
    "worktree_taken",
];

/// Why a call is refused before anything is done, besides the shape phrases: the folder's worktrees switch is off, or the session is not
/// one this computer has open in the approved folder.
pub const NOT_ENABLED: &str = "not_enabled";
pub const SESSION_NOT_OPEN: &str = "session_not_open";
pub const IN_WORKTREE: &str = "already_in_worktree";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Changed,
    New,
    Deleted,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Fate {
    Copied,
    Stays,
}

/// Why a file stays in the project folder.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Why {
    HardLinked,
    Hidden,
    Ignored,
    NestedRepository,
    NotAFile,
    Secret,
    Submodule,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Row {
    pub change: Change,
    pub fate: Fate,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<Why>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Counts {
    pub changed: u32,
    pub deleted: u32,
    pub new: u32,
}

/// Every file of the move, by what becomes of it (also those a plan does not list).
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Totals {
    pub copied: Counts,
    pub stays: Counts,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct MoveOutput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hooks: Option<bool>,
    /// Rows left out of `rows`: the plan lists at most [`LIST_MAX_PATHS`] and 16 KiB of them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    more: Option<bool>,
    phrase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rows: Option<Vec<Row>>,
    /// Terminals of the session that end with its process.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    terminals: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token: Option<String>,
    totals: Totals,
    /// Files that stay and are not named in a row: a name that is not UTF-8 or that the writer would not take.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unnamed: Option<u32>,
}

fn token_ok(token: &str) -> bool {
    token.len() == TOKEN_LEN
        && token
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// A branch prefix: letters, digits and `._-`, with `/` between parts, short, and not one that git or a path would read as something else.
pub fn prefix_ok(prefix: &str) -> bool {
    !prefix.is_empty()
        && prefix.len() <= PREFIX_MAX_BYTES
        && !prefix.starts_with(['-', '/', '.'])
        && !prefix.contains("//")
        && !prefix.contains("..")
        && !prefix.contains("@{")
        && prefix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'/'))
}

/// A row's path. A file that is copied is judged exactly as a restore's row is. A file that stays is only named: a credential file is listed
/// by name (never opened), so its path is judged as text and for `.git`, and must in fact be one; any other stay is judged in full.
fn row_ok(row: &Row) -> bool {
    match (row.fate, row.why) {
        (Fate::Copied, None) => crate::fs::writer::judged(&row.path).is_ok(),
        (Fate::Stays, Some(Why::Secret)) => {
            crate::folder_view::check_relative(&row.path).is_ok_and(|segments| {
                !segments.is_empty()
                    && !segments
                        .iter()
                        .any(|segment| segment.eq_ignore_ascii_case(".git"))
            }) && crate::secret_names::is_secret_path(&row.path)
        }
        (Fate::Stays, Some(_)) => crate::fs::writer::judged(&row.path).is_ok(),
        _ => false,
    }
}

/// Checks the document the desktop wants signed and returns it as the core will sign it (re-serialised, so nothing the check did not look at
/// can ride along). `Err` is a short phrase, never the document.
pub fn output(body: &str) -> Result<String, String> {
    const REFUSED: &str = "that move result is not one the computer signs";

    if body.len() > LIST_MAX_BYTES {
        return Err(REFUSED.to_owned());
    }

    let parsed: MoveOutput = serde_json::from_str(body).map_err(|_| REFUSED.to_owned())?;
    let shape_ok = match parsed.phrase.as_str() {
        "planned" => {
            parsed.branch.is_none()
                && parsed.token.as_deref().is_some_and(token_ok)
                && parsed.hooks.is_some()
                && parsed.more.is_some()
                && parsed.terminals.is_some()
                && parsed.unnamed.is_some()
                && parsed
                    .rows
                    .as_ref()
                    .is_some_and(|rows| rows.len() <= LIST_MAX_PATHS && rows.iter().all(row_ok))
        }
        "ready" => {
            parsed
                .branch
                .as_deref()
                .is_some_and(crate::acp_worktree::valid_branch)
                && parsed.token.is_none()
                && parsed.hooks.is_none()
                && parsed.more.is_none()
                && parsed.rows.is_none()
                && parsed.terminals.is_none()
                && parsed.unnamed.is_none()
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

/// `plan` or `apply`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MoveMode {
    Apply,
    Plan,
}

/// The worktree an apply asks for: the id (eight hex digits, from the backend) and the branch prefix the project uses, when it has one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct MoveWorktree {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
}

mod command {
    use serde_json::Value;

    use crate::acp_call::{id_of, refusal, AcpCommand};
    use crate::acp_worktree::{consent_for_id, valid_id, worktrees_on};
    use crate::engine::DeviceState;
    use crate::fs::writer;
    use crate::store::Host;

    use std::path::PathBuf;

    use super::{
        prefix_ok, token_ok, MoveMode, MoveWorktree, IN_WORKTREE, NOT_ENABLED, SESSION_NOT_OPEN,
    };

    /// Every key a move call may carry. Anything else, a path above all, refuses the call.
    const KEYS: [&str; 4] = ["mode", "sessionId", "token", "worktree"];

    impl DeviceState {
        /// The roots a copy between the approved folder and one of its worktrees uses, by ids only: the folder must be approved with its
        /// worktrees switch on, and the worktree registered under it ([`consent_for_id`] also asks the switch).
        fn move_roots(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
        ) -> Result<(PathBuf, Option<PathBuf>), String> {
            let settings = self.settings();
            let folder = consent_for_id(&settings, None, folder_id, None)
                .ok_or_else(|| "not approved on this computer".to_owned())?;

            if !worktrees_on(&settings, folder_id) {
                return Err(NOT_ENABLED.to_owned());
            }

            let worktree = match worktree_id {
                None => None,
                Some(id) => Some(PathBuf::from(
                    consent_for_id(&settings, None, folder_id, Some(id))
                        .ok_or_else(|| "not approved on this computer".to_owned())?
                        .path(),
                )),
            };

            Ok((PathBuf::from(folder.path()), worktree))
        }

        /// What `rel` is in the approved folder (`worktree_id` absent) or in one of its worktrees, as JSON (`kind`, `mode`, `size`, `sha256`,
        /// `hardLinked`), or `None` when nothing is there. Never follows a link. Throws a fixed phrase.
        pub fn acp_move_observe(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
            rel: &str,
        ) -> Result<Option<String>, String> {
            let (folder, worktree) = self.move_roots(folder_id, worktree_id)?;
            let root = worktree.unwrap_or(folder);

            writer::observe(&root, rel)
                .map_err(|error| error.phrase().to_owned())?
                .map(|seen| serde_json::to_string(&seen).map_err(|_| "io".to_owned()))
                .transpose()
        }

        /// Copies one file or link from the approved folder into its registered worktree, byte for byte and mode for mode, with no link followed
        /// at any component of either, and only while the source looks as the plan saw it (`changed` otherwise). What was read from the source comes
        /// back as in [`Self::acp_move_observe`].
        pub fn acp_move_copy(
            &self,
            folder_id: &str,
            worktree_id: &str,
            rel: &str,
            expect: Option<&writer::SourceLook>,
        ) -> Result<String, String> {
            let (folder, worktree) = self.move_roots(folder_id, Some(worktree_id))?;
            let worktree = worktree.ok_or_else(|| "io".to_owned())?;
            let seen = writer::copy(&folder, &worktree, rel, expect)
                .map_err(|error| error.phrase().to_owned())?;

            serde_json::to_string(&seen).map_err(|_| "io".to_owned())
        }

        /// Removes a file or link from a registered worktree (never from the approved folder).
        pub fn acp_move_remove(
            &self,
            folder_id: &str,
            worktree_id: &str,
            rel: &str,
        ) -> Result<(), String> {
            let (_, worktree) = self.move_roots(folder_id, Some(worktree_id))?;
            let worktree = worktree.ok_or_else(|| "io".to_owned())?;

            writer::remove(&worktree, rel, &writer::Expect::Any)
                .map_err(|error| error.phrase().to_owned())
        }

        /// Removes a folder of a registered worktree when it is empty.
        pub fn acp_move_remove_empty_dir(
            &self,
            folder_id: &str,
            worktree_id: &str,
            rel: &str,
        ) -> Result<(), String> {
            let (_, worktree) = self.move_roots(folder_id, Some(worktree_id))?;
            let worktree = worktree.ok_or_else(|| "io".to_owned())?;

            writer::remove_empty_dir(&worktree, rel).map_err(|error| error.phrase().to_owned())
        }

        /// A move runs on this computer, in the session's approved folder, while that folder's worktrees switch is on. A server is refused.
        pub(crate) fn acp_move_command(
            &self,
            input: &Value,
            host: Option<&Host>,
        ) -> Result<AcpCommand, String> {
            if host.is_some() {
                return refusal("a move runs on this computer, not on a server");
            }

            let Some(object) = input.as_object() else {
                return refusal("a move names a session and a mode");
            };

            if object.keys().any(|key| !KEYS.contains(&key.as_str())) {
                return refusal("a move names ids, never a path");
            }

            let Some(session_id) = id_of(input, "sessionId") else {
                return refusal("a move names a session");
            };
            let mode = match input.get("mode").and_then(Value::as_str) {
                Some("plan") => MoveMode::Plan,
                Some("apply") => MoveMode::Apply,
                _ => return refusal("a move is a plan or an apply"),
            };
            let (token, worktree) = match mode {
                MoveMode::Plan => {
                    if object.contains_key("token") || object.contains_key("worktree") {
                        return refusal("a plan carries no token and no worktree");
                    }

                    (None, None)
                }
                MoveMode::Apply => {
                    let token = match input.get("token").and_then(Value::as_str) {
                        Some(token) if token_ok(token) => token.to_owned(),
                        _ => return refusal("an apply names its plan"),
                    };
                    let Some(request) = input.get("worktree").and_then(Value::as_object) else {
                        return refusal("an apply names its worktree");
                    };

                    if request.keys().any(|key| key != "id" && key != "prefix") {
                        return refusal("an apply names its worktree by id and prefix");
                    }

                    let id = match request.get("id").and_then(Value::as_str) {
                        Some(id) if valid_id(id) => id.to_owned(),
                        _ => {
                            return refusal(
                                "an apply names its worktree by an id of the right shape",
                            )
                        }
                    };
                    let prefix = match request.get("prefix") {
                        None | Some(Value::Null) => None,
                        Some(Value::String(prefix)) if prefix_ok(prefix) => Some(prefix.clone()),
                        Some(_) => return refusal("a branch prefix is not one a move takes"),
                    };

                    (Some(token), Some(MoveWorktree { id, prefix }))
                }
            };

            // The session is the core's own record of a start it verified and the desktop reported open: its folder and agent are not the call's words.
            let Some(open) = self.acp_sessions.get(&session_id) else {
                return refusal(SESSION_NOT_OPEN);
            };

            if open.identity.worktree_id.is_some() {
                return refusal(IN_WORKTREE);
            }

            let settings = self.settings();
            let Some(root) = consent_for_id(
                &settings,
                Some(&open.identity.agent_key),
                &open.identity.folder_id,
                None,
            ) else {
                return refusal("not approved on this computer");
            };

            if !worktrees_on(&settings, &open.identity.folder_id) {
                return refusal(NOT_ENABLED);
            }

            Ok(AcpCommand::Move {
                agent_key: open.identity.agent_key,
                folder_id: open.identity.folder_id,
                folder_label: root.consent.folder_label,
                folder_path: root.consent.folder_path,
                mode,
                session_id,
                token,
                worktree,
            })
        }
    }
}

#[cfg(test)]
mod tests;
