//! What a backend-sent `acp_commit` may ask for: the text of one commit message, and the one line of detail the computer
//! signs back.
//!
//! The backend names a folder the person already shared and the message; everything else (which branch, which files, where
//! it is pushed) is judged on this computer by the desktop from the repository itself, never from the call. The message is
//! text only: it is read by git as a message, never as an argument.
//!
//! Several commits from one set of changes are the same call, once each. Before them a `plan` asks what stands now: the
//! desktop keeps that state under a token and answers the token and one state for each path, by index. Each commit then
//! names the token, and is made only while the files are still as the plan found them.

/// The longest commit message accepted, in bytes.
pub const MESSAGE_MAX: usize = 4096;
/// The most files one commit names, and the longest path, in bytes (the desktop tracker keeps at most 200 per turn).
pub const PATHS_MAX: usize = 200;
pub const PATH_MAX: usize = 512;
/// The longest detail line the computer signs back, in bytes: a branch, a commit id and a repository address, or a
/// plan's token and one short state for each of [`PATHS_MAX`] paths.
pub const DETAIL_MAX: usize = 1536;

/// A plan's token, as the desktop mints it: 32 lowercase hex digits.
pub fn is_plan_token(text: &str) -> bool {
    text.len() == 32 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A commit message: not blank, within [`MESSAGE_MAX`], no NUL or control character but `\n \r \t`. `Err` is a phrase for the thread.
pub fn message(text: &str) -> Result<String, &'static str> {
    if text.trim().is_empty() {
        return Err("a commit has a message");
    }

    if text.len() > MESSAGE_MAX {
        return Err("that commit message is too long");
    }

    if text
        .chars()
        .any(|character| character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
    {
        return Err("a commit message is plain text");
    }

    Ok(text.trim_end().to_owned())
}

/// The files a commit stages, as the chat changed them: relative paths inside the repository, at most [`PATHS_MAX`], never empty.
/// A path is text only: no NUL or control character, no leading `/` or `-`, no `..` or `.` segment, no backslash, no `:` (a
/// drive or a pathspec magic), no `.git` segment. The desktop stages them as literal paths, so no pathspec syntax is read.
pub fn paths(list: &[&str]) -> Result<Vec<String>, &'static str> {
    if list.is_empty() {
        return Err("a commit names the files it stages");
    }

    if list.len() > PATHS_MAX {
        return Err("a commit names too many files");
    }

    let mut kept: Vec<String> = Vec::with_capacity(list.len());

    for path in list {
        let plain = !path.is_empty()
            && path.len() <= PATH_MAX
            && !path.starts_with('/')
            && !path.starts_with('-')
            && !path
                .chars()
                .any(|c| c.is_control() || matches!(c, '\\' | ':'))
            && path.split('/').all(|segment| {
                !segment.is_empty()
                    && segment != "."
                    && segment != ".."
                    && !segment.eq_ignore_ascii_case(".git")
            });

        if !plain {
            return Err("a commit stages plain paths inside the repository");
        }

        if !kept.iter().any(|seen| seen == path) {
            kept.push((*path).to_owned());
        }
    }

    Ok(kept)
}

/// The detail of a finished commit, signed back in the result: one line, within [`DETAIL_MAX`], no control character.
pub fn detail(text: &str) -> Result<String, &'static str> {
    if text.is_empty()
        || text.len() > DETAIL_MAX
        || text.chars().any(|c| c.is_control() && c != '\t')
    {
        return Err("a commit's detail is one short line");
    }

    Ok(text.to_owned())
}

#[cfg(feature = "keychain")]
mod command {
    use serde_json::Value;

    use crate::acp_call::{id_of, refusal, AcpCommand, CommitWorktree};
    use crate::acp_worktree::{consent_for_id, SessionRoot};
    use crate::engine::DeviceState;
    use crate::store::Host;

    impl DeviceState {
        /// A commit is made in a folder the person shared with some coding agent, by the id the offers named. A server's folders
        /// are not reached this way: the commit runs on this computer.
        pub(crate) fn acp_commit_command(
            &self,
            input: &Value,
            host: Option<&Host>,
        ) -> Result<AcpCommand, String> {
            if host.is_some() {
                return refusal("a commit runs on this computer, not on a server");
            }

            let Some(folder_id) = id_of(input, "folderId") else {
                return refusal("a commit names a folder");
            };
            // A plan reads and commits nothing, so it carries no message; a value that is not `true` is not a plan.
            let is_plan = match input.get("plan") {
                None => false,
                Some(Value::Bool(true)) => true,
                Some(_) => return refusal("not approved on this computer"),
            };
            let message = match input.get("message").and_then(Value::as_str) {
                Some(text) => match crate::acp_commit::message(text) {
                    Ok(message) => message,
                    Err(reason) => return refusal(reason),
                },
                None if is_plan => String::new(),
                None => return refusal("a commit has a message"),
            };
            // A key that is there must be a token: a commit of a series is never made without its check.
            let plan_token = match input.get("planToken") {
                None => None,
                Some(Value::String(token)) if crate::acp_commit::is_plan_token(token) => {
                    Some(token.clone())
                }
                Some(_) => return refusal("not approved on this computer"),
            };
            let names: Vec<&str> = match input.get("paths").and_then(Value::as_array) {
                Some(list) => list.iter().filter_map(Value::as_str).collect(),
                None => return refusal("a commit names the files it stages"),
            };

            if names.len() != input["paths"].as_array().map_or(0, Vec::len) {
                return refusal("a commit stages plain paths inside the repository");
            }

            let paths = match crate::acp_commit::paths(&names) {
                Ok(paths) => paths,
                Err(reason) => return refusal(reason),
            };
            // The thread's worktree, when the backend names one: a key that is there must hold a well-formed id, and the commit then
            // runs in that registered worktree or not at all. It never falls back to the approved folder, whose files are another tree's.
            let worktree_id = match input.get("worktreeId") {
                None => None,
                Some(Value::String(id)) if crate::acp_worktree::valid_id(id) => Some(id.as_str()),
                Some(_) => return refusal("not approved on this computer"),
            };

            match consent_for_id(&self.settings(), None, &folder_id, worktree_id) {
                Some(SessionRoot { consent, worktree }) => {
                    let worktree = worktree.map(|worktree| CommitWorktree {
                        id: worktree.id,
                        path: worktree.path,
                    });

                    Ok(if is_plan {
                        AcpCommand::CommitPlan {
                            folder_id,
                            folder_label: consent.folder_label,
                            folder_path: consent.folder_path,
                            paths,
                            worktree,
                        }
                    } else {
                        AcpCommand::Commit {
                            folder_id,
                            folder_label: consent.folder_label,
                            folder_path: consent.folder_path,
                            message,
                            paths,
                            plan_token,
                            worktree,
                        }
                    })
                }
                None => refusal("not approved on this computer"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_message_is_kept_and_its_trailing_blanks_are_not() {
        assert_eq!(
            message("fix: a thing\n\nBody line.\n\n"),
            Ok("fix: a thing\n\nBody line.".to_owned())
        );
        assert_eq!(message("tab\tin it"), Ok("tab\tin it".to_owned()));
    }

    #[test]
    fn a_blank_too_long_or_control_message_is_refused() {
        for text in [
            "",
            "  \n\t ",
            "a\u{0}b",
            "a\u{7}b",
            "a\u{1b}[31mb",
            "a\u{85}b",
        ] {
            assert!(message(text).is_err(), "{text:?} must be refused");
        }

        assert!(message(&"a".repeat(MESSAGE_MAX)).is_ok());
        assert_eq!(
            message(&"a".repeat(MESSAGE_MAX + 1)),
            Err("that commit message is too long")
        );
    }

    #[test]
    fn plain_relative_paths_are_kept_once_each() {
        assert_eq!(
            paths(&["src/a.ts", "README.md", "src/a.ts", "dir/with space/b.txt"]),
            Ok(vec![
                "src/a.ts".to_owned(),
                "README.md".to_owned(),
                "dir/with space/b.txt".to_owned()
            ])
        );
    }

    #[test]
    fn a_path_that_escapes_names_git_or_is_pathspec_magic_is_refused() {
        for path in [
            "",
            "/etc/passwd",
            "../up",
            "a/../b",
            "./a",
            "a//b",
            "a/",
            "-rf",
            ":(top)x",
            "C:\\x",
            "a\\b",
            ".git/config",
            "a/.GIT/hooks/x",
            "a\u{0}b",
            "a\nb",
            &"a".repeat(PATH_MAX + 1),
        ] {
            assert!(paths(&[path]).is_err(), "{path:?} must be refused");
        }

        assert!(paths(&[]).is_err());
        assert!(paths(&vec!["a"; PATHS_MAX + 1]).is_err());
    }

    #[test]
    fn a_detail_is_one_short_line() {
        assert!(detail("feature\tabc123\thttps://github.com/a/b.git").is_ok());

        for text in ["", "two\nlines", "bell\u{7}", &"a".repeat(DETAIL_MAX + 1)] {
            assert!(detail(text).is_err(), "{text:?} must be refused");
        }
    }
}
