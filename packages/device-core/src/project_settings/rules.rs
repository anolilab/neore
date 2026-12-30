//! What an agent has to be told to work in a project without the project's own settings (`apps/desktop/src/acp/without-project.ts`): a chat that nobody typed the start of. Nothing
//! the repository brings can then run by itself there, whatever a new version of the agent loads, so nothing has to be compared.
//!
//! The settings also hold what the project forbids, and that is not given up with them: without its `deny` rules Claude Code reads a `.env` file of the project and asks nobody
//! (measured with 2.1.355). So the rules that only restrict go in as the caller's own.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

use super::{is_root, MAX_FILE_BYTES, MAX_PARENTS};
use crate::winpath::strip_verbatim;

const SETTINGS: &[&str] = &[".claude/settings.json", ".claude/settings.local.json"];

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
pub struct Alone {
    /// Claude Code's rules of the project that have something asked about, or forbid it.
    pub ask: Vec<String>,
    pub deny: Vec<String>,
    /// Every folder whose settings an agent there would take: the one it works in, those above it up to the root of the repository, and the main folder of a worktree.
    pub folders: Vec<String>,
}

/// `others`: the folders outside the one the agent works in that it reads settings of. None when a file of settings cannot be read: what it forbids is not known.
pub fn alone(worked_in: &Path, others: &[PathBuf]) -> Option<Alone> {
    let above: Vec<&Path> = worked_in.ancestors().take(MAX_PARENTS).collect();
    // Without a repository there is no folder above that belongs to the project.
    let inside = above.iter().position(|folder| is_root(folder)).unwrap_or(0);
    let mut alone = Alone::default();

    for folder in above[..=inside]
        .iter()
        .copied()
        .chain(others.iter().map(PathBuf::as_path))
    {
        for path in SETTINGS {
            let Some(settings) = settings_at(&folder.join(path))? else {
                continue;
            };

            // A rule for a path from the top of the project is meant for the worktree too when it comes from the main folder.
            for root in [folder, worked_in] {
                add_rules(&mut alone.ask, &settings["permissions"]["ask"], root)?;
                add_rules(&mut alone.deny, &settings["permissions"]["deny"], root)?;
            }
        }

        alone.folders.push(text_of(folder)?);
    }

    Some(alone)
}

/// The settings in a file: `Some(None)` where there is none, `None` where it cannot be read.
fn settings_at(path: &Path) -> Option<Option<Value>> {
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(error) => {
            return matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            )
            .then_some(None);
        }
    };

    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return None;
    }

    let mut text = String::new();

    fs::File::open(path)
        .ok()?
        .take(MAX_FILE_BYTES)
        .read_to_string(&mut text)
        .ok()?;

    if text.trim().is_empty() {
        return Some(None);
    }

    serde_json::from_str::<Value>(&text)
        .ok()
        .filter(Value::is_object)
        .map(Some)
}

/// Adds rules as they read outside the file they are in: a path with one `/` in front is meant from the folder of the settings there, and from another one elsewhere
/// (measured).
fn add_rules(rules: &mut Vec<String>, list: &Value, root: &Path) -> Option<()> {
    let list = match list {
        Value::Null => return Some(()),
        list => list.as_array()?,
    };

    for rule in list {
        let rule = rule.as_str()?;
        let rule = match rule.split_once("(/") {
            Some((tool, path)) if !path.starts_with('/') && is_for_paths(tool) => {
                format!(
                    "{tool}(/{}/{path}",
                    from_the_top(&text_of(root)?, cfg!(windows))?
                )
            }
            _ => rule.to_owned(),
        };

        if !rules.contains(&rule) {
            rules.push(rule);
        }
    }

    Some(())
}

/// Not `Bash(/usr/bin/x)`: there the text is a command.
fn is_for_paths(tool: &str) -> bool {
    matches!(
        tool.trim(),
        "Edit"
            | "Glob"
            | "Grep"
            | "LS"
            | "MultiEdit"
            | "NotebookEdit"
            | "NotebookRead"
            | "Read"
            | "Write"
    )
}

/// An absolute path as Claude Code's rules write one behind their first `/`: `/home/x`, and `/c/x` for `C:\x`. The path is read as a pattern there: with a bracket as it is the
/// rule matches nothing, and with a `\` in front of the bracket it holds (measured with 2.1.358, as are the other signs a name can have). None for a path that cannot be
/// written so that it surely holds: one with a `\` in a name, and one with a bracket on Windows, where the sign in front would be read as part of the path.
fn from_the_top(path: &str, is_windows: bool) -> Option<String> {
    if is_windows {
        let path = path.replace('\\', "/");

        return (!path.contains(['[', ']'])).then(|| match path.split_once(':') {
            Some((drive, rest)) if drive.len() == 1 => {
                format!("/{}{rest}", drive.to_ascii_lowercase())
            }
            _ => path,
        });
    }

    (!path.contains('\\')).then(|| path.replace('[', "\\[").replace(']', "\\]"))
}

fn text_of(folder: &Path) -> Option<String> {
    folder.to_str().map(strip_verbatim)
}

#[cfg(test)]
mod tests;
