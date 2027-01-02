//! What a signed `acp_restore` may ask for, and the one bounded document the computer signs back for it.
//!
//! A restore puts the files of one folder back to a recorded state (the desktop's `checkpoints/`). The backend names ids
//! only: the folder (and its worktree), the checkpoint, whether this is the dry run, and for an apply the plan token and
//! which rows of the plan the person ticked, as indexes; or the fingerprint of one block of the turn's diff to undo
//! (`apps/desktop/src/acp/checkpoints/block.ts`), with no plan. No path and no file content comes in with the call: the
//! root is the approval's, and the paths and bytes are the computer's own, found by diffing recorded states. A call is refused unless the folder's checkpoints
//! switch is on (set only in the local window).
//!
//! The answer is not one of the fixed phrases of the other `acp_*` calls: a dry run has to carry the list of files a
//! restore would change, so the person can read it before confirming. [`output`] is the only way such a document is
//! signed. It is a closed shape, at most [`LIST_MAX_BYTES`] and [`LIST_MAX_PATHS`], and every path in it is judged the
//! way the writer judges one, so no path of a secret file or of a `.git` folder can ride in it.

use serde::{Deserialize, Serialize};

/// The most paths a plan lists: a restore of more is refused with `too_many`, not cut.
pub const LIST_MAX_PATHS: usize = 200;
/// The whole signed document, in bytes.
pub const LIST_MAX_BYTES: usize = 16 * 1024;
/// A plan token is a SHA-256 in lower-case hex.
const TOKEN_LEN: usize = 64;
/// `ckpt_` and 20 random bytes in hex.
const ID_HEX_LEN: usize = 40;

/// The fixed phrases a restore ends with. The backend and the web match them, so they are tokens, not sentences.
pub const PHRASES: [&str; 12] = [
    "block_unavailable",
    "checkpoint_gone",
    "folder_changed",
    "git_missing",
    "interrupted",
    "not_enabled",
    "outside_folder",
    "partly_restored",
    "planned",
    "restored",
    "session_running",
    "too_many",
];

/// Whether `id` is the shape of a checkpoint id the desktop mints.
pub fn checkpoint_id_ok(id: &str) -> bool {
    id.strip_prefix("ckpt_").is_some_and(|hex| {
        hex.len() == ID_HEX_LEN
            && hex
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn token_ok(token: &str) -> bool {
    token.len() == TOKEN_LEN
        && token
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RestoreOp {
    /// The file is put back as it was recorded.
    Restore,
    /// The file is gone now and was there: it is made again.
    Recreate,
    /// The file was not there at the chosen point: it is removed.
    Delete,
}

/// One row of a plan. `edited`: changed between turns, by someone else (unticked). `conflict`: on disk, in no recorded
/// state (unticked).
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RestorePath {
    pub conflict: bool,
    pub edited: bool,
    pub op: RestoreOp,
    pub path: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RestoreCounts {
    pub restored: u32,
    pub skipped: u32,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct RestoreOutput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    counts: Option<RestoreCounts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    paths: Option<Vec<RestorePath>>,
    phrase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    token: Option<String>,
}

fn path_ok(path: &str) -> bool {
    crate::fs::writer::judged(path).is_ok()
}

/// Checks the document the desktop wants signed and returns it as the core will sign it (re-serialised, so nothing the
/// check did not look at can ride along). `Err` is a short phrase, never the document.
pub fn output(body: &str) -> Result<String, String> {
    const REFUSED: &str = "that restore result is not one the computer signs";

    if body.len() > LIST_MAX_BYTES {
        return Err(REFUSED.to_owned());
    }

    let parsed: RestoreOutput = serde_json::from_str(body).map_err(|_| REFUSED.to_owned())?;

    if !PHRASES.contains(&parsed.phrase.as_str()) {
        return Err(REFUSED.to_owned());
    }

    let shape_ok = match parsed.phrase.as_str() {
        "planned" => {
            parsed.counts.is_none()
                && parsed.token.as_deref().is_some_and(token_ok)
                && parsed.paths.as_ref().is_some_and(|paths| {
                    paths.len() <= LIST_MAX_PATHS && paths.iter().all(|row| path_ok(&row.path))
                })
        }
        "restored" | "partly_restored" => {
            parsed.counts.is_some() && parsed.token.is_none() && parsed.paths.is_none()
        }
        _ => parsed.counts.is_none() && parsed.token.is_none() && parsed.paths.is_none(),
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

#[cfg(feature = "keychain")]
mod command {
    use serde_json::Value;

    use crate::acp_call::{id_of, refusal, AcpCommand, CommitWorktree};
    use crate::acp_worktree::{checkpoints_on, consent_for_id, SessionRoot};
    use crate::engine::DeviceState;
    use crate::fs::writer::WriteError;
    use crate::store::Host;

    use std::path::PathBuf;

    use crate::fs::writer::{self, Expect, Stamp};

    use super::{checkpoint_id_ok, token_ok, LIST_MAX_PATHS};

    /// The fixed word of a folder whose checkpoints switch is off.
    const NOT_ENABLED: &str = "not_enabled";

    /// Why a folder does not cover a checkpoint call.
    enum Gate {
        NotApproved,
        NotEnabled,
    }

    /// What a write expects to find at its last component: `any`, `absent`, or the stamp (JSON) the capture read.
    fn parse_expect(text: &str) -> Result<Expect, String> {
        match text {
            "any" => Ok(Expect::Any),
            "absent" => Ok(Expect::Absent),
            other => serde_json::from_str::<Stamp>(other)
                .map(Expect::Is)
                .map_err(|_| WriteError::Path.phrase().to_owned()),
        }
    }

    /// Every key a restore call may carry. Anything else, a `path` above all, refuses the call.
    const KEYS: [&str; 8] = [
        "block",
        "checkpointId",
        "dryRun",
        "folderId",
        "planToken",
        "redo",
        "selected",
        "worktreeId",
    ];

    impl DeviceState {
        /// The approval that covers a checkpoint call, by the ids the offers name, and only while the folder's checkpoints switch is on.
        /// The paths come from the person's approval; the caller never names one.
        fn checkpoint_session_root(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
        ) -> Result<SessionRoot, Gate> {
            let settings = self.settings();
            let root =
                consent_for_id(&settings, None, folder_id, worktree_id).ok_or(Gate::NotApproved)?;

            if checkpoints_on(&settings, folder_id) {
                Ok(root)
            } else {
                Err(Gate::NotEnabled)
            }
        }

        /// The folder a checkpoint write may change: [`Self::checkpoint_session_root`]'s path, or the fixed word of why not.
        fn checkpoint_root(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
        ) -> Result<PathBuf, String> {
            self.checkpoint_session_root(folder_id, worktree_id)
                .map(|root| PathBuf::from(root.path()))
                .map_err(|gate| match gate {
                    Gate::NotApproved => WriteError::Outside.phrase().to_owned(),
                    Gate::NotEnabled => NOT_ENABLED.to_owned(),
                })
        }

        /// What `rel` is in the folder: a stamp as JSON, or `None` when nothing is there.
        pub fn checkpoint_stat(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
            rel: &str,
        ) -> Result<Option<String>, String> {
            let root = self.checkpoint_root(folder_id, worktree_id)?;

            writer::stat(&root, rel)
                .map_err(|error| error.phrase().to_owned())?
                .map(|stamp| serde_json::to_string(&stamp).map_err(|_| "io".to_owned()))
                .transpose()
        }

        pub fn checkpoint_write_file(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
            rel: &str,
            bytes: &[u8],
            executable: bool,
            expect: &str,
        ) -> Result<(), String> {
            let root = self.checkpoint_root(folder_id, worktree_id)?;

            writer::write_file(&root, rel, bytes, executable, &parse_expect(expect)?)
                .map_err(|error| error.phrase().to_owned())
        }

        pub fn checkpoint_write_link(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
            rel: &str,
            target: &str,
            expect: &str,
        ) -> Result<(), String> {
            let root = self.checkpoint_root(folder_id, worktree_id)?;

            writer::write_link(&root, rel, target, &parse_expect(expect)?)
                .map_err(|error| error.phrase().to_owned())
        }

        pub fn checkpoint_remove(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
            rel: &str,
            expect: &str,
        ) -> Result<(), String> {
            let root = self.checkpoint_root(folder_id, worktree_id)?;

            writer::remove(&root, rel, &parse_expect(expect)?)
                .map_err(|error| error.phrase().to_owned())
        }

        /// Puts back the file a cut-off step left aside (`writer::put_back_cut_off`); `expect` is the stamp (JSON) the capture read.
        pub fn checkpoint_put_back(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
            rel: &str,
            expect: &str,
            is_replaced: bool,
        ) -> Result<bool, String> {
            let root = self.checkpoint_root(folder_id, worktree_id)?;

            match parse_expect(expect)? {
                Expect::Is(stamp) => writer::put_back_cut_off(&root, rel, &stamp, is_replaced),
                Expect::Any | Expect::Absent => Err(WriteError::Path),
            }
            .map_err(|error| error.phrase().to_owned())
        }

        pub fn checkpoint_remove_empty_dir(
            &self,
            folder_id: &str,
            worktree_id: Option<&str>,
            rel: &str,
        ) -> Result<(), String> {
            let root = self.checkpoint_root(folder_id, worktree_id)?;

            writer::remove_empty_dir(&root, rel).map_err(|error| error.phrase().to_owned())
        }

        /// A restore runs in the root the person's approval names, for a folder whose checkpoints switch is on. A server's
        /// folders are not reached this way.
        pub(crate) fn acp_restore_command(
            &self,
            input: &Value,
            host: Option<&Host>,
        ) -> Result<AcpCommand, String> {
            if host.is_some() {
                return refusal("a restore runs on this computer, not on a server");
            }

            let Some(object) = input.as_object() else {
                return refusal("a restore names a folder and a checkpoint");
            };

            if object.keys().any(|key| !KEYS.contains(&key.as_str())) {
                return refusal("a restore names ids and ticked rows, never a path");
            }

            let Some(folder_id) = id_of(input, "folderId") else {
                return refusal("a restore names a folder");
            };
            let checkpoint_id = match input.get("checkpointId").and_then(Value::as_str) {
                Some(id) if checkpoint_id_ok(id) => id.to_owned(),
                _ => return refusal("a restore names a checkpoint"),
            };
            let Some(dry_run) = input.get("dryRun").and_then(Value::as_bool) else {
                return refusal("a restore is a dry run or an apply");
            };
            let worktree_id = match input.get("worktreeId") {
                None => None,
                Some(Value::String(id)) if crate::acp_worktree::valid_id(id) => Some(id.as_str()),
                Some(_) => return refusal("not approved on this computer"),
            };
            let block = match input.get("block") {
                None => None,
                Some(Value::String(id)) if token_ok(id) => Some(id.clone()),
                Some(_) => return refusal("a block is named by its fingerprint"),
            };
            let redo = match input.get("redo") {
                None => false,
                Some(Value::Bool(redo)) if block.is_some() => *redo,
                Some(Value::Bool(_)) => return refusal("only a block is put back"),
                Some(_) => return refusal("a block is undone or put back"),
            };
            let (plan_token, selected) = if block.is_some() {
                if dry_run || object.contains_key("planToken") || object.contains_key("selected") {
                    return refusal("a block is undone at once, with no plan");
                }

                (None, Vec::new())
            } else if dry_run {
                if object.contains_key("planToken") || object.contains_key("selected") {
                    return refusal("a dry run carries no plan");
                }

                (None, Vec::new())
            } else {
                let token = match input.get("planToken").and_then(Value::as_str) {
                    Some(token) if token_ok(token) => token.to_owned(),
                    _ => return refusal("an apply names its plan"),
                };
                let Some(rows) = input.get("selected").and_then(Value::as_array) else {
                    return refusal("an apply names the rows that were ticked");
                };
                let mut picked: Vec<u32> = Vec::with_capacity(rows.len());

                for row in rows {
                    match row.as_u64() {
                        Some(index) if (index as usize) < LIST_MAX_PATHS => {
                            picked.push(index as u32)
                        }
                        _ => return refusal("an apply names rows of its plan"),
                    }
                }

                picked.sort_unstable();

                if picked.windows(2).any(|pair| pair[0] == pair[1]) {
                    return refusal("an apply names each row once");
                }

                (Some(token), picked)
            };

            match self.checkpoint_session_root(&folder_id, worktree_id) {
                Ok(SessionRoot { consent, worktree }) => Ok(AcpCommand::Restore {
                    block,
                    checkpoint_id,
                    dry_run,
                    folder_id,
                    folder_label: consent.folder_label,
                    folder_path: consent.folder_path,
                    plan_token,
                    redo,
                    selected,
                    worktree: worktree.map(|worktree| CommitWorktree {
                        id: worktree.id,
                        path: worktree.path,
                    }),
                }),
                Err(Gate::NotEnabled) => refusal(NOT_ENABLED),
                Err(Gate::NotApproved) => refusal("not approved on this computer"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(path: &str) -> RestorePath {
        RestorePath {
            conflict: false,
            edited: false,
            op: RestoreOp::Restore,
            path: path.to_owned(),
        }
    }

    fn planned(paths: &[RestorePath]) -> String {
        serde_json::json!({ "paths": paths, "phrase": "planned", "token": "a".repeat(64) })
            .to_string()
    }

    #[test]
    fn a_checkpoint_id_is_ckpt_and_forty_lowercase_hex() {
        assert!(checkpoint_id_ok(&format!("ckpt_{}", "0f".repeat(20))));

        for id in [
            "",
            "ckpt_",
            &format!("ckpt_{}", "0f".repeat(19)),
            &format!("ckpt_{}", "0F".repeat(20)),
            &format!("ckpt_{}", "0g".repeat(20)),
            &format!("CKPT_{}", "0f".repeat(20)),
            &format!("ckpt_{}/../x", "0f".repeat(17)),
        ] {
            assert!(!checkpoint_id_ok(id), "{id}");
        }
    }

    #[test]
    fn a_plan_signs_as_a_closed_document() {
        let body = planned(&[row("src/a.ts"), row("b.md")]);
        let signed = output(&body).unwrap();
        let back: Value = serde_json::from_str(&signed).unwrap();

        assert_eq!(back["phrase"], "planned");
        assert_eq!(back["paths"].as_array().unwrap().len(), 2);
        assert_eq!(back["paths"][0]["op"], "restore");
    }

    use serde_json::Value;

    #[test]
    fn a_result_phrase_carries_counts_and_nothing_else() {
        assert!(output(r#"{"phrase":"restored","counts":{"restored":3,"skipped":1}}"#).is_ok());
        assert!(
            output(r#"{"phrase":"partly_restored","counts":{"restored":3,"skipped":1}}"#).is_ok()
        );
        assert!(output(r#"{"phrase":"restored"}"#).is_err());
        assert!(output(r#"{"phrase":"folder_changed"}"#).is_ok());
        assert!(
            output(r#"{"phrase":"folder_changed","counts":{"restored":0,"skipped":0}}"#).is_err()
        );
        assert!(output(&format!(
            r#"{{"phrase":"restored","counts":{{"restored":1,"skipped":0}},"token":"{}"}}"#,
            "a".repeat(64)
        ))
        .is_err());
    }

    #[test]
    fn anything_that_is_not_the_closed_shape_is_refused() {
        for body in [
            "",
            "[]",
            "not json",
            r#"{"phrase":"made up"}"#,
            r#"{"phrase":"planned"}"#,
            r#"{"phrase":"restored","counts":{"restored":1,"skipped":0},"extra":"a path"}"#,
            r#"{"phrase":"folder_changed","detail":"git said: fatal: /home/me/x"}"#,
        ] {
            assert!(output(body).is_err(), "{body}");
        }
    }

    #[test]
    fn a_plan_refuses_a_bad_token_a_secret_a_git_path_and_a_path_that_is_not_plain() {
        let good = row("a.txt");

        for bad in [
            "",
            "../x",
            "/abs",
            "a//b",
            "a\\b",
            ".env",
            "k/server.pem",
            ".git/config",
            "sub/.ssh/id_rsa",
            "a\0b",
        ] {
            assert!(
                output(&planned(&[good.clone(), row(bad)])).is_err(),
                "{bad:?}"
            );
        }

        let short =
            serde_json::json!({ "paths": [good], "phrase": "planned", "token": "abc" }).to_string();

        assert!(output(&short).is_err());
    }

    #[test]
    fn the_list_is_bounded_by_count_and_by_bytes() {
        let rows: Vec<RestorePath> = (0..LIST_MAX_PATHS)
            .map(|n| row(&format!("f{n}.txt")))
            .collect();

        assert!(output(&planned(&rows)).is_ok());

        let too_many: Vec<RestorePath> = (0..=LIST_MAX_PATHS)
            .map(|n| row(&format!("f{n}.txt")))
            .collect();

        assert!(output(&planned(&too_many)).is_err());

        // 200 long paths fit the count but not the byte bound.
        let long: Vec<RestorePath> = (0..LIST_MAX_PATHS)
            .map(|n| row(&format!("{}/{n}.txt", "d".repeat(900))))
            .collect();

        assert!(output(&planned(&long)).is_err());
        assert!(output(&" ".repeat(LIST_MAX_BYTES + 1)).is_err());
    }
}
