//! Paths inside a shared folder that a caller keeps a tool from writing: a git folder's `config`, `config.worktree`,
//! `commondir` and `hooks` (also a submodule's below `modules/` and a linked worktree's below `worktrees/<name>/`),
//! anything named `.git` (a pointer file redirects git to a folder whose own `hooks` and `config` carry other names,
//! so it can be neither created, changed, moved nor removed), the shell start-up files directly in a root, and
//! named files of the caller's ([`Protect::files`]).
//!
//! This is a policy about path names, nothing else. [`Protect::refuses`] is the predicate the file tools (`fs.rs`)
//! apply to a canonical path; the macOS profile (`sandbox.rs`) is assembled from the same lists
//! ([`PROTECTED_GIT_ENTRIES`], [`PROTECTED_RC_FILES`]), and a test judges both on one table of cases. Names are
//! matched without regard to case: macOS volumes usually ignore it, so `.GIT/CONFIG` is the same file there.
//!
//! **What it costs (macOS, measured):** `git init`, `git clone` into the folder, `git worktree add`, `git config`
//! and `git remote add` fail; `add`, `commit`, `checkout`, `branch`, `stash`, `reset`, `merge`, `rebase` and `gc`
//! work. Hard links and symlinks that lead to a protected path are refused too (the profile judges the path the
//! write lands on), and a protected file or folder cannot be replaced by a rename: the folders above a
//! [`Protect::files`] entry, and a `.git`'s `modules/<name>` and `worktrees/<name>` folders, are refused as well.
//! On Linux Landlock cannot carve an exception out of a writable folder, so only the file tools refuse.
//!
//! **Known limit, chosen on purpose:** a folder that is not named `.git` but holds `HEAD`, `objects`, `refs`,
//! `config` and `hooks` (a bare repository's layout, e.g. `sub/` or `bare.git/`) is used as the repository by a git
//! that runs inside it, and nothing here protects its `config` or `hooks`: a profile cannot look inside a folder, and
//! protecting every `config` or `hooks` in a shared folder would break ordinary projects. The cover is on the git
//! side: the first-party agent's own git runs with `safe.bareRepository=explicit`, so it never takes such a folder
//! for a repository. A person who runs git inside a folder a tool wrote is outside this policy.

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

/// What a caller keeps tools from writing, inside the roots.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Protect {
    /// More files to protect, absolute and canonical (the agent's own settings file). [`Protect::refuses`] compares
    /// them without regard to case; the profile compares the exact path (measured: the same file named in another
    /// letter case on a case-insensitive volume is refused too, the kernel resolving it first).
    pub files: Vec<PathBuf>,
    /// The canonical shared folders the policy applies to. For a shell command that is the planned folders, never
    /// the private temp folder a run also may write, where a package manager's `git clone` must keep working.
    pub roots: Vec<PathBuf>,
}

/// The shell start-up files protected when directly inside a root.
pub const PROTECTED_RC_FILES: &[&str] = &[
    ".bash_login",
    ".bash_logout",
    ".bash_profile",
    ".bashrc",
    ".cshrc",
    ".kshrc",
    ".profile",
    ".tcshrc",
    ".zlogin",
    ".zlogout",
    ".zprofile",
    ".zshenv",
    ".zshrc",
];

/// The entries of a git folder that run code or redirect git. `commondir` is one: pointing it at another folder
/// makes git read that folder's `config` and `hooks`.
pub const PROTECTED_GIT_ENTRIES: &[&str] = &["commondir", "config", "config.worktree", "hooks"];

fn is_name(component: &OsStr, name: &str) -> bool {
    component
        .to_str()
        .is_some_and(|component| component.eq_ignore_ascii_case(name))
}

fn is_git_entry(component: &OsStr) -> bool {
    PROTECTED_GIT_ENTRIES
        .iter()
        .any(|entry| is_name(component, entry))
}

/// Whether the names below a `.git` folder reach one of its entries: its own, a submodule's (`modules/<name>/…`, at
/// any depth) or a linked worktree's (`worktrees/<name>/<entry>`).
fn git_entry_below(rest: &[&OsStr]) -> bool {
    match rest {
        [first, ..] if is_git_entry(first) => true,
        [modules, below @ ..] if is_name(modules, "modules") => {
            below.iter().any(|name| is_git_entry(name))
        }
        [worktrees, _, entry, ..] if is_name(worktrees, "worktrees") => is_git_entry(entry),
        _ => false,
    }
}

impl Protect {
    /// Whether writing `path` (canonical) is refused. The git entries count at any depth below a root, so a nested
    /// repository's are covered; the shell start-up files only directly in a root. Every root is tried, so a root
    /// inside another is judged by both.
    pub fn refuses(&self, path: &Path) -> bool {
        if self.files.iter().any(|file| {
            file == path
                || file
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&path.to_string_lossy())
        }) {
            return true;
        }

        self.roots
            .iter()
            .filter_map(|root| path.strip_prefix(root).ok())
            .any(|relative| {
                let names: Vec<&OsStr> = relative
                    .components()
                    .filter_map(|component| match component {
                        Component::Normal(name) => Some(name),
                        _ => None,
                    })
                    .collect();

                names.last().is_some_and(|name| is_name(name, ".git"))
                    || (names.len() == 1
                        && PROTECTED_RC_FILES.iter().any(|rc| is_name(names[0], rc)))
                    || (0..names.len()).any(|index| {
                        is_name(names[index], ".git") && git_entry_below(&names[index + 1..])
                    })
            })
    }

    /// The folders between a root and each of [`Protect::files`], which the profile refuses to rename or remove:
    /// otherwise a file could be replaced by moving its folder away and putting another in its place.
    #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
    pub(crate) fn guarded_folders(&self) -> Vec<PathBuf> {
        let mut folders: Vec<PathBuf> = Vec::new();

        for file in &self.files {
            for folder in file.ancestors().skip(1) {
                let below_a_root = self
                    .roots
                    .iter()
                    .any(|root| folder != root && folder.starts_with(root));

                if below_a_root && !folders.iter().any(|known| known == folder) {
                    folders.push(folder.to_path_buf());
                }
            }
        }

        folders
    }
}

/// One table of cases, judged by [`Protect::refuses`] here and by a real macOS sandbox in `shell.rs`, so the two are
/// held to the same answers. Paths are relative to the first root; the second root is its `sub` folder, and the
/// protected file is `.agent/settings.json`.
#[cfg(test)]
pub(crate) const CASES: &[(&str, bool)] = &[
    (".git/hooks/pre-commit", true),
    (".git/hooks/new-hook", true),
    (".git/config", true),
    (".git/config.worktree", true),
    (".git/commondir", true),
    ("sub/.git/config", true),
    ("sub/.git/hooks/post-merge", true),
    ("sub/.git/commondir", true),
    (".git/modules/lib/config", true),
    (".git/modules/lib/hooks/pre-commit", true),
    (".git/modules/lib/commondir", true),
    (".git/worktrees/wt/config.worktree", true),
    (".git/worktrees/wt/commondir", true),
    ("wt/.git", true),
    (".zshrc", true),
    (".bashrc", true),
    // A root inside another: judged by the inner root as well.
    ("sub/.zshrc", true),
    (".agent/settings.json", true),
    (".git/HEAD", false),
    (".git/index", false),
    (".git/refs/heads/main", false),
    (".git/worktrees/wt/HEAD", false),
    (".git/modules/lib/HEAD", false),
    (".gitignore", false),
    (".github/workflows/ci.yml", false),
    ("plain.txt", false),
    ("src/.zshrc", false),
    ("src/main.rs", false),
    ("hooks/pre-commit", false),
    ("config", false),
    (".agent/other.json", false),
    ("sub/new.txt", false),
    // The known limit: a folder laid out like a bare repository is not a `.git`.
    ("bare.git/hooks/pre-commit", false),
    ("lookalike/config", false),
    ("lookalike/hooks/pre-commit", false),
    ("lookalike/commondir", false),
];

#[cfg(test)]
mod tests {
    use super::*;

    fn protect() -> Protect {
        Protect {
            files: vec![PathBuf::from("/r/.agent/settings.json")],
            roots: vec![PathBuf::from("/r"), PathBuf::from("/r/sub")],
        }
    }

    #[test]
    fn the_predicate_answers_the_shared_table() {
        let protect = protect();

        for (relative, refused) in CASES {
            let path = Path::new("/r").join(relative);

            assert_eq!(protect.refuses(&path), *refused, "{relative}");
        }
    }

    #[test]
    fn a_path_in_another_letter_case_or_outside_every_root_is_judged_too() {
        let protect = protect();

        for path in [
            "/r/.GIT/CONFIG",
            "/r/.Git/Hooks/pre-push",
            "/r/.GIT/COMMONDIR",
            "/r/.PROFILE",
            "/r/.AGENT/Settings.json",
        ] {
            assert!(protect.refuses(Path::new(path)), "{path}");
        }

        // Not this predicate's business.
        assert!(!protect.refuses(Path::new("/elsewhere/.git/hooks/x")));
        assert!(!Protect::default().refuses(Path::new("/r/.git/config")));
    }

    #[test]
    fn a_root_inside_another_is_judged_by_both() {
        let protect = protect();

        // Directly in the inner root the file is a start-up file; seen from the outer root it is `sub/.zshrc`.
        assert!(protect.refuses(Path::new("/r/sub/.zshrc")));

        let outer_only = Protect {
            roots: vec![PathBuf::from("/r")],
            ..Protect::default()
        };

        assert!(!outer_only.refuses(Path::new("/r/sub/.zshrc")));
    }

    #[test]
    fn the_folders_above_a_protected_file_are_guarded_up_to_the_root() {
        let protect = Protect {
            files: vec![
                PathBuf::from("/r/.agent/deep/settings.json"),
                PathBuf::from("/r/top.json"),
                PathBuf::from("/elsewhere/x/y.json"),
            ],
            roots: vec![PathBuf::from("/r")],
        };

        assert_eq!(
            protect.guarded_folders(),
            vec![PathBuf::from("/r/.agent/deep"), PathBuf::from("/r/.agent")]
        );
    }
}
