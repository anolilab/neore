//! Whether a path a request names is an ordinary file of the session's worktree, and whether a command could reach past it.

use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use super::kept::is_kept_out;
use super::Why;
use crate::agent_policy::Resolved;
use crate::sandbox::{self, NetworkTier, Policy};
use crate::unseen::{self, TextKind};
use crate::{actions, protect, winpath};

/// The worktree a session works in, by its real path.
#[derive(Clone, Debug)]
pub struct Place {
    confines_commands: bool,
    /// Folders git runs hooks from, beside the usual ones: the repository's `core.hooksPath`.
    hook_folders: Vec<PathBuf>,
    root: PathBuf,
}

impl Place {
    /// `root` is the session's folder: canonical, or nothing in it is ever allowed. `hook_folders` is what the repository's configuration names as
    /// `core.hooksPath`, absolute; a caller that could not read the configuration makes no `Place`.
    pub fn new(root: PathBuf, hook_folders: Vec<PathBuf>) -> Place {
        Place {
            confines_commands: false,
            hook_folders,
            root,
        }
    }

    /// The same place, knowing how Neore's own agent was started there. Its commands count as confined only when the sandbox alone decides what they reach:
    /// it is required, there is one here, it lets them write in this worktree and nowhere else, there is no network, the home folder is hidden, and no
    /// service of this computer would act for them. **No start asks for the last one today**, so this holds for none yet.
    pub fn with_commands_of(self, tools: &Resolved) -> Place {
        let planned = sandbox::policy_for_call(
            &sandbox::support(),
            tools.shell.allow_unsandboxed,
            tools.shell.network,
            &tools.roots,
            actions::canonical_home().as_deref(),
        );
        let confines_commands = self.is_real()
            && confines(
                &self.root,
                tools,
                planned.as_ref().ok().and_then(Option::as_ref),
                sandbox::local_ipc_support().is_ok(),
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
    /// link, and the file must have one name.
    pub(super) fn judge(&self, path: &str, from_root: bool) -> Result<String, Why> {
        if !self.is_real() {
            return Err(Why::Outside);
        }

        if unseen::spell(path, TextKind::Command).marks {
            return Err(Why::HiddenText);
        }

        let names = self.names_in_root(path, from_root)?;

        if names.iter().any(|name| !is_plain(name)) {
            return Err(Why::Spelling);
        }

        let relative = names.join("/");
        let target = names
            .iter()
            .fold(self.root.clone(), |path, name| path.join(name));

        if is_kept_out(&relative) || self.is_hook(&target) {
            return Err(Why::KeptOut);
        }

        self.judge_on_disk(&names)?;

        Ok(relative)
    }

    /// The names below the root, split as the system splits them.
    fn names_in_root(&self, path: &str, from_root: bool) -> Result<Vec<String>, Why> {
        if winpath::refuse(path).is_err() {
            return Err(Why::Spelling);
        }

        let plain = winpath::plain(Path::new(path))
            .to_string_lossy()
            .into_owned();
        let inside = if Path::new(&plain).is_absolute() {
            let root = winpath::plain(&self.root);
            let root = root.to_str().ok_or(Why::Outside)?;

            as_written(&plain)
                .strip_prefix(as_written(root).as_str())
                .and_then(|rest| rest.strip_prefix('/').map(str::to_owned))
                .ok_or(Why::Outside)?
        } else {
            // A path from the root of a drive is not absolute on Windows and starts there all the same.
            Some(as_written(&plain))
                .filter(|path| from_root && !path.starts_with('/'))
                .ok_or(Why::Outside)?
        };

        Ok(inside.split('/').map(str::to_owned).collect())
    }

    /// Whether the file lies in a folder of hooks. When the folder is written so that no text comparison here can tell (from nowhere, with a step up, or
    /// inside the worktree with a name beyond ASCII, which has more than one form), every file counts.
    fn is_hook(&self, target: &Path) -> bool {
        let depth = winpath::plain(&self.root).components().count();
        let holds = |folder: &Path| {
            let is_hard_to_compare = !folder.is_absolute()
                || folder
                    .components()
                    .any(|part| matches!(part, Component::ParentDir))
                || (protect::is_below(folder, &self.root)
                    && winpath::plain(folder)
                        .components()
                        .skip(depth)
                        .any(|part| !part.as_os_str().to_string_lossy().is_ascii()));

            is_hard_to_compare || protect::is_below(target, folder)
        };

        self.hook_folders
            .iter()
            .any(|folder| holds(folder) || fs::canonicalize(folder).is_ok_and(|real| holds(&real)))
    }

    fn judge_on_disk(&self, names: &[String]) -> Result<(), Why> {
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

            if index + 1 < names.len() {
                if !meta.is_dir() {
                    return Err(Why::NotAFile);
                }
            } else if !meta.is_file() {
                return Err(Why::NotAFile);
            } else {
                let file = fs::File::open(&next).map_err(|_| Why::Unreadable)?;

                if crate::fs::file_has_other_names(&file).map_err(|_| Why::Unreadable)? {
                    return Err(Why::OtherNames);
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

/// One separator, and one letter for a drive: how a path is compared with the root, whose other names must match exactly.
fn as_written(path: &str) -> String {
    if !cfg!(windows) {
        return path.to_owned();
    }

    let mut path = path.replace('\\', "/");

    if path.as_bytes().get(1) == Some(&b':') {
        path[..1].make_ascii_uppercase();
    }

    path
}

/// Whether a name can only be read one way: not empty, not a step up, no separator of another system in it, no blank at an end (an agent may trim the
/// path it is given), and not like a Windows short name (`GIT~1`), which stands for a longer one.
fn is_plain(name: &str) -> bool {
    let is_short = name
        .split('~')
        .skip(1)
        .any(|rest| rest.starts_with(|first: char| first.is_ascii_digit()));

    !matches!(name, "" | "." | "..") && !name.contains('\\') && !is_short && name.trim() == name
}

/// [`Place::with_commands_of`] on what this computer can do: `policy` is what a command of these tools would run under.
fn confines(root: &Path, tools: &Resolved, policy: Option<&Policy>, isolates_ipc: bool) -> bool {
    let is_sandboxed = policy.is_some_and(|policy| {
        policy.network == NetworkTier::Off && policy.network_gap.is_none() && policy.home.is_some()
    });

    is_sandboxed
        && isolates_ipc
        && tools.confinement.isolate_ipc
        && tools.confinement.protect_files.is_some()
        && !tools.shell.allow_unsandboxed
        && tools.shell.network == NetworkTier::Off
        && tools.roots == [root]
}

#[cfg(test)]
mod tests;
