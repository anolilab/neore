//! Whether a path a request names is an ordinary file of the session's worktree, and whether a command could reach past it.

use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use super::ignored::is_ignored;
use super::kept::{is_filled_folder, is_kept_out};
use super::Why;
use crate::agent_policy::Resolved;
use crate::folder_view::{check_relative, is_short_name};
use crate::fs::{open_regular, Refusal};
use crate::sandbox::{self, NetworkTier, Policy};
use crate::unseen::{self, TextKind};
use crate::{actions, protect, winpath};

/// The most entries of a worktree looked at for links. One with more has none that is known, so everything in it waits.
const MAX_ENTRIES: usize = 200_000;

/// What git's configuration says of the repository, read by the caller before the agent starts and from every scope git reads. A caller that cannot read
/// it makes no [`Place`].
#[derive(Clone, Debug, Default)]
pub struct GitSettings {
    /// A `hook.<name>.command` is set (git 2.54 and later): git runs it, whatever file changes.
    pub has_hook_commands: bool,
    /// `core.hooksPath`, absolute: folders git runs hooks from, beside the usual one.
    pub hook_folders: Vec<PathBuf>,
    /// The ignore files git reads beside every `.gitignore`, absolute, there or not: `info/exclude` of the repository's common git folder, and
    /// `core.excludesFile` or else git's own default for it (`$XDG_CONFIG_HOME/git/ignore`, `~/.config/git/ignore`).
    pub ignore_files: Vec<PathBuf>,
}

/// The worktree a session works in, by its real path, as it is when a turn begins.
#[derive(Clone, Debug)]
pub struct Place {
    confines_commands: bool,
    git: GitSettings,
    /// Where a kept-out name leads that is a link, and any ignore file of `git` in the worktree: changing it there changes the other. `None` when that is not
    /// known for certain.
    kept_targets: Option<Vec<PathBuf>>,
    root: PathBuf,
}

impl Place {
    /// `root` is the session's folder: canonical, or nothing in it is ever allowed. Walks it for links, so a caller makes one for a turn and not for a request.
    pub fn new(root: PathBuf, git: GitSettings) -> Place {
        let kept_targets = kept_targets(&root, &git.ignore_files, MAX_ENTRIES);

        Place {
            confines_commands: false,
            git,
            kept_targets,
            root,
        }
    }

    /// The same place, knowing how Neore's own agent was started there. Its commands count as confined only when the sandbox alone decides what they reach:
    /// it is required, there is one here, it lets them write in this worktree and nowhere else but for the protected paths, there is no network, the home folder
    /// is hidden, and no service of this computer would act for them. **No start asks for the last one today**, so this holds for none yet; and Linux cannot keep a
    /// command from the protected paths ([`sandbox::protect_gap`]), so there it holds for none at all.
    pub fn with_commands_of(self, tools: &Resolved) -> Place {
        let confines_commands = self.is_real()
            && !tools.shell.allow_unsandboxed
            && sandbox::local_ipc_support().is_ok()
            && actions::shell_policy(&tools.roots, tools.shell, &tools.confinement).is_ok_and(
                |(_, policy)| policy.is_some_and(|policy| confines(&self.root, &policy)),
            );

        Place {
            confines_commands,
            ..self
        }
    }

    #[cfg(test)]
    pub(super) fn confined_for_test(self) -> Place {
        Place {
            confines_commands: true,
            ..self
        }
    }

    pub(super) fn confines_commands(&self) -> bool {
        self.confines_commands
    }

    /// Still a folder, and no part of its path a link.
    fn is_real(&self) -> bool {
        self.root.is_dir() && fs::canonicalize(&self.root).is_ok_and(|real| real == self.root)
    }

    /// The file's place in the worktree, `/` between its names, when a change of it may be allowed. `from_root`: a path that is not absolute starts at the
    /// worktree, as Neore's own agent reads one; of any other agent it is refused.
    ///
    /// The spelling is judged first and alike on every system, by the strictest: what Windows would read as another name is refused everywhere. Then the
    /// disk: every part that is there must be spelled as it is there (which settles short names, letter case and the two ways to write an accent), be no
    /// link, and the file must have one name. Last, whether the person would see the change.
    pub(super) fn judge(&self, path: &str, from_root: bool) -> Result<String, Why> {
        if !self.is_real() {
            return Err(Why::Outside);
        }

        if self.git.has_hook_commands {
            return Err(Why::GitHooks);
        }

        if unseen::spell(path, TextKind::Command).marks {
            return Err(Why::HiddenText);
        }

        let relative = self.below_root(path, from_root)?;
        let names = check_relative(&relative).map_err(|_| Why::Spelling)?;

        // An agent may trim the path it is given, so no name has a blank at an end.
        if names.is_empty()
            || names
                .iter()
                .any(|name| is_short_name(name) || name.trim() != *name)
        {
            return Err(Why::Spelling);
        }

        let target = names
            .iter()
            .fold(self.root.clone(), |path, name| path.join(name));

        if is_kept_out(&relative) || self.is_hook(&target) {
            return Err(Why::KeptOut);
        }

        let kept_targets = self.kept_targets.as_ref().ok_or(Why::Unreadable)?;

        if kept_targets
            .iter()
            .any(|kept| protect::is_below_in_any_case(&target, kept))
        {
            return Err(Why::KeptOut);
        }

        self.judge_on_disk(&names)?;

        match is_ignored(&self.root, &names, &self.git.ignore_files) {
            Ok(false) => Ok(relative),
            Ok(true) => Err(Why::Unseen),
            Err(_) => Err(Why::Unreadable),
        }
    }

    /// The path below the root, `/` between its names whatever the system writes.
    fn below_root(&self, path: &str, from_root: bool) -> Result<String, Why> {
        if winpath::refuse(path).is_err() {
            return Err(Why::Spelling);
        }

        let plain = winpath::plain(Path::new(path));

        if plain.is_absolute() {
            let root = winpath::plain(&self.root);

            as_written(&plain)
                .strip_prefix(as_written(&root).as_str())
                .and_then(|rest| rest.strip_prefix('/').map(str::to_owned))
                .ok_or(Why::Outside)
        } else {
            // A path from the root of a drive is not absolute on Windows and starts there all the same.
            Some(as_written(&plain))
                .filter(|path| from_root && !path.starts_with('/'))
                .ok_or(Why::Outside)
        }
    }

    /// Whether the file lies in a folder of hooks. When the folder is written so that no comparison here can tell (from nowhere, with a step up, by a way
    /// that cannot be followed, or inside the worktree with a name beyond ASCII, which has more than one form), every file counts.
    fn is_hook(&self, target: &Path) -> bool {
        let depth = winpath::plain(&self.root).components().count();
        let holds = |folder: &Path| {
            let is_hard_to_compare = protect::is_below_in_any_case(folder, &self.root)
                && winpath::plain(folder)
                    .components()
                    .skip(depth)
                    .any(|part| !part.as_os_str().to_string_lossy().is_ascii());

            is_hard_to_compare || protect::is_below_in_any_case(target, folder)
        };

        self.git
            .hook_folders
            .iter()
            .any(|folder| real_place(folder).is_none_or(|real| holds(folder) || holds(&real)))
    }

    fn judge_on_disk(&self, names: &[&str]) -> Result<(), Why> {
        let mut there = self.root.clone();

        for (index, name) in names.iter().enumerate() {
            let next = there.join(name);
            let meta = match fs::symlink_metadata(&next) {
                Ok(meta) => meta,
                // The rest is new.
                Err(error) if error.kind() == ErrorKind::NotFound => break,
                Err(_) => return Err(Why::Unreadable),
            };

            if meta.is_symlink() {
                return Err(Why::Link);
            }

            if index + 1 == names.len() {
                let is_closed = |real: &Path| is_kept_out(&real.to_string_lossy());

                open_regular(std::slice::from_ref(&self.root), &next, &is_closed).map_err(
                    |refusal| match refusal {
                        Refusal::Closed => Why::KeptOut,
                        Refusal::HardLinked => Why::OtherNames,
                        Refusal::NotAFile => Why::NotAFile,
                        Refusal::Open(_) => Why::Unreadable,
                    },
                )?;
            } else if !meta.is_dir() {
                return Err(Why::NotAFile);
            } else {
                match fs::symlink_metadata(next.join(".git")) {
                    Err(error) if error.kind() == ErrorKind::NotFound => {}
                    Err(_) => return Err(Why::Unreadable),
                    // The worktree's own git says at most that the folder differs.
                    Ok(_) => return Err(Why::Unseen),
                }
            }

            there = next;
        }

        let real = fs::canonicalize(&there).map_err(|_| Why::Unreadable)?;

        // Compared as text: `Path` treats some spellings as equal.
        if winpath::plain(&real).as_os_str() == winpath::plain(&there).as_os_str() {
            Ok(())
        } else {
            Err(Why::Spelling)
        }
    }
}

/// Where a path that may not be there yet would be: its nearest part that is there by its real path, and the rest as written. `None` when that cannot be said.
fn real_place(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return None;
    }

    let mut rest = Vec::new();
    let mut there = path;

    loop {
        match fs::symlink_metadata(there) {
            // A link that leads nowhere ends here too.
            Ok(_) => {
                let real = fs::canonicalize(there).ok()?;

                return Some(rest.iter().rev().fold(real, |path, name| path.join(name)));
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                rest.push(there.file_name()?);
                there = there.parent()?;
            }
            Err(_) => return None,
        }
    }
}

/// The places in `root` that a kept-out link there leads to, and the ignore files that lie in it. `None` when one of them leads nowhere, a folder cannot be
/// read, or there are more than `max` entries. Not looked into: git's own folder, and those a tool fills, whose links are the tool's.
fn kept_targets(root: &Path, ignore_files: &[PathBuf], max: usize) -> Option<Vec<PathBuf>> {
    let mut targets: Vec<PathBuf> = ignore_files
        .iter()
        .map(|file| real_place(file))
        .collect::<Option<_>>()?;
    let mut folders = vec![root.to_owned()];
    let mut left = max;

    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(&folder).ok()? {
            let entry = entry.ok()?;
            let kind = entry.file_type().ok()?;
            let path = entry.path();

            left = left.checked_sub(1)?;

            if kind.is_symlink() {
                let relative = path.strip_prefix(root).ok()?;

                if is_kept_out(&relative.to_string_lossy()) {
                    targets.push(fs::canonicalize(&path).ok()?);
                }
            } else if kind.is_dir() {
                let name = entry.file_name();
                let name = name.to_string_lossy();

                if name != ".git" && !is_filled_folder(&name) {
                    folders.push(path);
                }
            }
        }
    }

    Some(targets)
}

/// One separator, and one letter for a drive: how a path is compared with the root, whose other names must match exactly.
fn as_written(path: &Path) -> String {
    let path = path.to_string_lossy();

    if !cfg!(windows) {
        return path.into_owned();
    }

    let mut path = path.replace('\\', "/");

    if path.as_bytes().get(1) == Some(&b':') {
        path[..1].make_ascii_uppercase();
    }

    path
}

/// Whether a command under this policy can change nothing but ordinary files of `root` and reach nobody.
fn confines(root: &Path, policy: &Policy) -> bool {
    policy.writable == [root]
        && policy.network == NetworkTier::Off
        && policy.network_gap.is_none()
        && policy.home.is_some()
        && policy.isolate_ipc
        && policy.protect.is_some()
        && sandbox::protect_gap(Some(policy), true).is_none()
}

#[cfg(test)]
mod tests;
