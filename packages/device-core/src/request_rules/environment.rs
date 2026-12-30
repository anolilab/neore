//! What the person's terminal gives git beside its configuration. The app may have been started without it, and git run from here would then not say what the person's own
//! git reads: another file of settings, another folder for the ignore file, a pager from a variable.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::ffi::OsString;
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

/// Where the person's own files are for git, when what the app was started with (`own`) and what each of their terminals has lead it to the same ones, and none of it
/// makes git run something of the worktree.
pub fn home_folders(
    terminals: &[BTreeMap<String, String>],
    own: &HomeFolders,
    root: &Path,
) -> Option<HomeFolders> {
    terminals
        .iter()
        .all(|terminal| is_harmless(terminal, own, root))
        .then(|| own.clone())
}

/// The folder git takes for the home folder. On Windows, without a `HOME`, it looks at `HOMEDRIVE` and `HOMEPATH` before `USERPROFILE`, and goes by the first only if it is
/// there: where the two are not the same, nobody can say which it was.
pub fn git_home(is_windows: bool, get: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let set = |name: &str| get(name).filter(|value| !value.is_empty());

    if let Some(home) = set("HOME") {
        return Some(home.into());
    }

    if !is_windows {
        return None;
    }

    let profile = set("USERPROFILE")?;
    let is_same = match (set("HOMEDRIVE"), set("HOMEPATH")) {
        (None, None) => true,
        (drive, path) => {
            let mut home = drive.unwrap_or_default();

            home.push(path.unwrap_or_default());
            as_compared(&home) == as_compared(&profile)
        }
    };

    is_same.then(|| profile.into())
}

fn as_compared(path: &OsString) -> String {
    path.to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// The `PATH` on which the person's own git is found, when each of their terminals finds the same one. Another git can read another file of settings beside theirs
/// (`--system`), so what this one says is what theirs goes by.
pub fn git_path(terminals: &[BTreeMap<String, String>]) -> Option<String> {
    let found: Vec<(&String, PathBuf)> = terminals
        .iter()
        .map(|terminal| {
            let path = terminal.get("PATH")?;

            Some((path, git_on(path)?))
        })
        .collect::<Option<_>>()?;
    let (path, git) = found.first()?;

    found
        .iter()
        .all(|(_, other)| other == git)
        .then(|| (*path).clone())
}

/// The first git in a folder given by its full path, as the desktop looks for it (`commit.ts`), by its real path.
fn git_on(path: &str) -> Option<PathBuf> {
    let name = if cfg!(windows) { "git.exe" } else { "git" };

    entries(path, cfg!(windows))
        .iter()
        .map(|folder| Path::new(folder).join(name))
        .filter(|git| git.is_absolute() && is_program_file(git))
        .find_map(|git| std::fs::canonicalize(git).ok())
}

#[cfg(unix)]
fn is_program_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;

    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_program_file(path: &Path) -> bool {
    path.is_file()
}

fn is_harmless(terminal: &BTreeMap<String, String>, own: &HomeFolders, root: &Path) -> bool {
    let set = |name: &str| terminal.get(name).filter(|value| !value.is_empty());
    let config = |xdg: Option<PathBuf>| xdg.unwrap_or_else(|| own.home.join(".config"));
    let is_same = set("HOME").is_none_or(|home| Path::new(home) == own.home)
        && config(set("XDG_CONFIG_HOME").map(PathBuf::from)) == config(own.xdg_config.clone());
    let is_known = |(name, value): (&String, &String)| {
        if COMMANDS.contains(&name.as_str()) {
            is_command_away(value, root, &own.home)
        } else {
            !name.starts_with("GIT_")
                || name.starts_with("GIT_PS1_")
                || PLAIN.contains(&name.as_str())
        }
    };

    is_same
        && terminal.iter().all(is_known)
        && set("PATH").is_none_or(|path| looks_outside(path, root, cfg!(windows)))
}

/// The folders of a `PATH`. An empty one is the folder somebody is in, but for git on Windows, which passes over it: the person's own `Path` there usually ends in a `;`.
/// There a folder can also be written in quotes, with a `;` in its name.
fn entries(path: &str, is_windows: bool) -> Vec<String> {
    if !is_windows {
        return path.split(':').map(str::to_owned).collect();
    }

    let mut folders = vec![String::new()];
    let mut is_quoted = false;

    for c in path.chars() {
        match c {
            '"' => is_quoted = !is_quoted,
            ';' if !is_quoted => folders.push(String::new()),
            _ => folders.last_mut().unwrap().push(c),
        }
    }

    folders.retain(|folder| !folder.is_empty());

    folders
}

/// Whether no program is looked up in the worktree where a rule could put one.
fn looks_outside(path: &str, root: &Path, is_windows: bool) -> bool {
    entries(path, is_windows).into_iter().all(|folder| {
        let mut folder = PathBuf::from(folder);

        if folder.components().any(|part| part == Component::ParentDir) {
            // Where a step up leads is for the disk to say, and from the folder somebody is in nobody can.
            match std::fs::canonicalize(&folder) {
                Ok(real) if folder.is_absolute() => folder = real,
                _ => return false,
            }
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
