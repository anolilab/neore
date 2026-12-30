//! What the person's terminal gives git beside its configuration. The app may have been started without it, and git run from here would then not say what the person's own
//! git reads: another file of settings, another folder for the ignore file, a pager from a variable.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use super::git::{is_below, is_command_away};
use super::kept::is_kept_out;
use super::HomeFolders;

/// The variables that count: every `GIT_*`, and these.
const NAMES: &[&str] = &[
    "EDITOR",
    "HOME",
    "PAGER",
    "PATH",
    "SSH_ASKPASS",
    "VISUAL",
    "XDG_CONFIG_HOME",
];

/// Those that name a command git starts, as a setting of the person's does.
const COMMANDS: &[&str] = &[
    "EDITOR",
    "GIT_ASKPASS",
    "GIT_EDITOR",
    "GIT_EXTERNAL_DIFF",
    "GIT_PAGER",
    "GIT_SEQUENCE_EDITOR",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "PAGER",
    "SSH_ASKPASS",
    "VISUAL",
];

/// Those that move no file git reads and start nothing. Any other `GIT_*` may.
const PLAIN: &[&str] = &[
    "GIT_AUTHOR_DATE",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_NAME",
    "GIT_COMMITTER_DATE",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_LFS_SKIP_SMUDGE",
    "GIT_MERGE_AUTOEDIT",
    "GIT_OPTIONAL_LOCKS",
    "GIT_TERMINAL_PROMPT",
];

/// Whether a variable is one git goes by.
pub fn counts(name: &str) -> bool {
    name.starts_with("GIT_") || NAMES.contains(&name)
}

/// Where the person's own files are for git, when what the app was started with (`own`) and what their terminal has (`terminal`) lead it to the same ones, and none of it
/// makes git run something of the worktree.
pub fn home_folders(
    terminal: &BTreeMap<String, String>,
    own: &HomeFolders,
    root: &Path,
) -> Option<HomeFolders> {
    let set = |name: &str| terminal.get(name).filter(|value| !value.is_empty());
    let config = |xdg: Option<PathBuf>| xdg.unwrap_or_else(|| own.home.join(".config"));
    let is_same = set("HOME").is_none_or(|home| Path::new(home) == own.home)
        && config(set("XDG_CONFIG_HOME").map(PathBuf::from)) == config(own.xdg_config.clone());
    let is_harmless = |(name, value): (&String, &String)| {
        if COMMANDS.contains(&name.as_str()) {
            is_command_away(value, root, &own.home)
        } else {
            !name.starts_with("GIT_")
                || name.starts_with("GIT_PS1_")
                || PLAIN.contains(&name.as_str())
        }
    };

    (is_same
        && terminal.iter().all(is_harmless)
        && set("PATH").is_none_or(|path| looks_outside(path, root)))
    .then(|| own.clone())
}

/// Whether no program is looked up in the worktree where a rule could put one.
fn looks_outside(path: &str, root: &Path) -> bool {
    std::env::split_paths(path).all(|folder| {
        if folder.components().any(|part| part == Component::ParentDir) {
            return false;
        }

        // From whatever folder the person is in.
        let inside = if folder.is_absolute() {
            if !is_below(&folder, root) {
                return true;
            }

            match folder.strip_prefix(root) {
                Ok(inside) => inside,
                Err(_) => return false,
            }
        } else {
            &folder
        };
        let names: Vec<_> = inside
            .components()
            .filter(|part| *part != Component::CurDir)
            .map(|part| part.as_os_str().to_string_lossy())
            .chain([Cow::Borrowed("program")])
            .collect();

        // A folder a tool fills (`node_modules/.bin`) is kept out of every rule.
        is_kept_out(&names.join("/"))
    })
}

#[cfg(test)]
mod tests;
