//! Whether a path a request names is an ordinary file of the session's worktree, and whether a command could reach past it.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use super::ignored::is_ignored;
use super::kept::is_kept_out;
use super::targets::{find, real_place, LIMITS};
use super::Why;
use crate::agent_policy::Resolved;
use crate::folder_view::{check_relative, is_short_name};
use crate::fs::{open_regular, Refusal};
use crate::sandbox::{self, NetworkTier, Policy};
use crate::unseen::{self, TextKind};
use crate::{actions, protect, winpath};

/// What git's configuration and index say of the worktree, before the agent starts and again before each prompt (`git.rs`). A caller that cannot read them makes no
/// [`Place`].
#[derive(Clone, Debug, Default)]
pub struct GitSettings {
    /// The files that tell git how to treat a path beside every `.gitattributes`, absolute, there or not: `info/attributes`, `core.attributesFile` of each scope, and git's
    /// own default for it. A line there can hide a change (`* -diff`), or hand it to a program.
    pub attribute_files: Vec<PathBuf>,
    /// Git shows no text of files that are not large (`core.bigFileThreshold`), so nobody would see what a change is.
    pub hides_changes: bool,
    /// Every folder git runs hooks from, absolute, there or not: `core.hooksPath` of each scope, and the repository's own `hooks`.
    pub hook_folders: Vec<PathBuf>,
    /// The ignore files git reads beside every `.gitignore`, absolute, there or not: `info/exclude` of the repository's common git folder, and
    /// `core.excludesFile` or else git's own default for it (`$XDG_CONFIG_HOME/git/ignore`, `~/.config/git/ignore`).
    pub ignore_files: Vec<PathBuf>,
    /// The files git knows, where it is told to say nothing of the others (`status.showUntrackedFiles`): only a change of one of these is seen.
    pub only_shown: Option<HashSet<String>>,
    /// A file of the worktree may decide what git, or a program it starts by itself, does; so every change waits. That is
    ///
    /// - a `hook.<name>.command` (git 2.54 and later) of any scope, and an `include.path` of any scope that leads into the worktree;
    /// - of the repository's own scopes (`local`, `worktree`) any setting that is not known to start nothing (`git/keys.rs`);
    /// - of the person's own scopes a program git starts by itself, unless it is known to leave the worktree alone (`git/command.rs`). There is one on every Mac
    ///   (`credential.helper`), so they cannot all count.
    ///
    /// Not the filter git-lfs itself writes, and not an alias, which git runs only when it is asked for by its name.
    pub runs_programs: bool,
    /// The files git knows, where it takes `A` and `a` for one letter (`core.ignoreCase`): it does not show a new file beside one that differs from it in that alone, which
    /// a disk that tells them apart can hold.
    pub spelled: Option<HashSet<String>>,
    /// What the index holds and git shows no change of, as it writes the paths: a submodule (mode `160000`), set up or not, and each file marked `skip-worktree` or
    /// `assume-unchanged`. All are in one `git ls-files -v -s -z` of the worktree's root: the mode, and a tag that is `S` or a small letter.
    pub unshown: Vec<String>,
}

/// The worktree a session works in, by its real path, as it is when a turn begins.
#[derive(Clone, Debug)]
pub struct Place {
    confines_commands: bool,
    git: GitSettings,
    /// The files that stand for a kept-out one (`targets.rs`). `None` when they are not known for certain.
    kept_targets: Option<Vec<PathBuf>>,
    root: PathBuf,
}

impl Place {
    /// `root` is the session's folder: canonical, or nothing in it is ever allowed. Walks it once, so a caller makes one for a turn and not for a request.
    pub fn new(root: PathBuf, git: GitSettings) -> Place {
        let kept_targets = find(&root, &git, LIMITS);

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

    pub(crate) fn root(&self) -> &Path {
        &self.root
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

        if self.git.runs_programs {
            return Err(Why::GitPrograms);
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

        let is_unknown_to_git = |known: &HashSet<String>| !known.contains(&relative);

        if self.git.hides_changes
            || self.is_other_spelling(&relative)
            || self.is_unshown(&relative)
            || self.git.only_shown.as_ref().is_some_and(is_unknown_to_git)
        {
            return Err(Why::Unseen);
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

    /// Whether the index says that git shows no change of the file. Beyond ASCII a name has more than one form, so there one such entry stands for all.
    fn is_unshown(&self, relative: &str) -> bool {
        self.git.unshown.iter().any(|entry| {
            protect::is_below_in_any_case(Path::new(relative), Path::new(entry))
                || !(entry.is_ascii() || relative.is_ascii())
        })
    }

    /// Whether git knows the file, or a folder on the way, by the same letters in another case. By ASCII, as git compares them.
    fn is_other_spelling(&self, relative: &str) -> bool {
        let is_other = |known: &String| {
            relative
                .split('/')
                .zip(known.split('/'))
                .find(|(name, known)| name != known)
                .is_some_and(|(name, known)| name.eq_ignore_ascii_case(known))
        };

        self.git
            .spelled
            .as_ref()
            .is_some_and(|spelled| !spelled.contains(relative) && spelled.iter().any(is_other))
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
