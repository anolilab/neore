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

use std::path::{Path, PathBuf};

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

fn is_name(component: &str, name: &str) -> bool {
    component.eq_ignore_ascii_case(name)
}

fn is_git_entry(component: &str) -> bool {
    PROTECTED_GIT_ENTRIES
        .iter()
        .any(|entry| is_name(component, entry))
}

/// Whether the names below a `.git` folder reach one of its entries: its own, a submodule's (`modules/<name>/…`, at
/// any depth) or a linked worktree's (`worktrees/<name>/<entry>`).
fn git_entry_below(rest: &[&str]) -> bool {
    match rest {
        [first, ..] if is_git_entry(first) => true,
        [modules, below @ ..] if is_name(modules, "modules") => {
            below.iter().any(|name| is_git_entry(name))
        }
        [worktrees, _, entry, ..] if is_name(worktrees, "worktrees") => is_git_entry(entry),
        _ => false,
    }
}

/// Whether paths are compared as Windows and macOS volumes do: without regard to letter case (a folder spelled `SUB`
/// is the folder `sub`), and, on Windows only, with `\` a separator as `/` is. A deny list is judged this way, so a
/// spelling of a protected place cannot get past it. (An allow list is not: it compares the canonical paths exactly,
/// which only ever refuses more.)
fn folds() -> (bool, bool) {
    (cfg!(any(windows, target_os = "macos")), cfg!(windows))
}

/// The names of `path`, one per component, in the form [`Protect`] compares: `.` and `..` dropped, a verbatim prefix
/// (`\\?\`) dropped, the letter case folded with Unicode's lowercase when `fold`, both slashes a separator when
/// `backslash`. A pure function of the text, so the same logic is tested on every platform.
fn names_of(path: &Path, fold: bool, backslash: bool) -> Vec<String> {
    let text = path.to_string_lossy();
    let text = if backslash {
        text.replace('\\', "/")
    } else {
        text.into_owned()
    };
    let text = text.strip_prefix("//?/").unwrap_or(&text);
    let text = if fold {
        crate::secret_names::folded(text)
    } else {
        text.to_owned()
    };

    text.split('/')
        .filter(|name| !matches!(*name, "" | "." | ".."))
        .map(str::to_owned)
        .collect()
}

/// Whether `path` is `root` or below it, by [`names_of`]: the deny-list form of `Path::starts_with` (which compares
/// names exactly, so `C:\r\SUB` is not below `C:\r\sub`).
pub fn is_below(path: &Path, root: &Path) -> bool {
    let (fold, backslash) = folds();

    names_of(path, fold, backslash).starts_with(&names_of(root, fold, backslash))
}

/// [`is_below`] without regard to case on every system: for a list where a folder too many costs a question and one too few costs more.
pub(crate) fn is_below_in_any_case(path: &Path, root: &Path) -> bool {
    let (_, backslash) = folds();

    names_of(path, true, backslash).starts_with(&names_of(root, true, backslash))
}

/// What two spellings of one path share: its names as [`Protect`] compares them, joined with `/`. A map keyed by it treats
/// `A.txt` and `a.txt` as one file where the volume does.
pub fn name_key(path: &Path) -> String {
    let (fold, backslash) = folds();

    names_of(path, fold, backslash).join("/")
}

impl Protect {
    /// Whether writing `path` (canonical) is refused. The git entries count at any depth below a root, so a nested
    /// repository's are covered; the shell start-up files only directly in a root. Every root is tried, so a root
    /// inside another is judged by both.
    pub fn refuses(&self, path: &Path) -> bool {
        let (fold, backslash) = folds();

        self.refuses_as(path, fold, backslash)
    }

    fn refuses_as(&self, path: &Path, fold: bool, backslash: bool) -> bool {
        let names = names_of(path, fold, backslash);

        if self.files.iter().any(|file| {
            file == path || names_of(file, true, backslash) == names_of(path, true, backslash)
        }) {
            return true;
        }

        self.roots
            .iter()
            .map(|root| names_of(root, fold, backslash))
            .filter_map(|root| names.strip_prefix(root.as_slice()))
            .any(|relative| {
                let names: Vec<&str> = relative.iter().map(String::as_str).collect();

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
    fn what_is_protected_is_kept_from_a_change_nobody_was_asked_about() {
        for (relative, refused) in CASES {
            assert!(
                !refused || crate::request_rules::is_kept_out(relative),
                "{relative}"
            );
        }
    }

    /// The shared table in a Windows spelling, judged by the same code on every platform: `C:\r` roots, backslashes or
    /// slashes, the verbatim prefix, and every part in another letter case.
    #[test]
    fn windows_spellings_are_judged_by_their_names_on_every_platform() {
        for base in [r"C:\r", r"\\?\C:\r", "c:/R"] {
            let protect = Protect {
                files: vec![PathBuf::from(r"C:\r\.agent\settings.json")],
                roots: vec![PathBuf::from(base), PathBuf::from(format!("{base}/sub"))],
            };

            for (relative, refused) in CASES {
                for spelled in [
                    format!("{base}\\{}", relative.replace('/', "\\")),
                    format!("{base}/{relative}"),
                    format!("{base}/{}", relative.to_uppercase()),
                ] {
                    assert_eq!(
                        protect.refuses_as(Path::new(&spelled), true, true),
                        *refused,
                        "{spelled}"
                    );
                }
            }

            // A root spelled in another case than the path below it: the start-up file directly in `sub` is still one.
            assert!(
                protect.refuses_as(Path::new(&format!("{base}\\SUB\\.ZSHRC")), true, true),
                "{base}"
            );
        }

        // The control: compared exactly (no folding), `SUB` is not the root `sub`, which is the miss folding closes.
        let exact = Protect {
            files: Vec::new(),
            roots: vec![PathBuf::from(r"C:\r"), PathBuf::from(r"C:\r\sub")],
        };

        assert!(!exact.refuses_as(Path::new(r"C:\r\SUB\.ZSHRC"), false, true));
        assert!(exact.refuses_as(Path::new(r"C:\r\SUB\.ZSHRC"), true, true));
        // On a platform whose volumes tell the cases apart, nothing is folded and a backslash is a name's own character.
        assert!(!exact.refuses_as(Path::new("C:/r/SUB/.zshrc"), false, false));
        assert!(!exact.refuses_as(Path::new(r"C:\r\.zshrc"), false, false));
    }

    /// A spelling that a plain lower-casing misses and a case-insensitive volume folds: `ſ` (U+017F) is `s`.
    #[test]
    fn a_spelling_only_the_full_fold_catches_is_refused_where_names_fold() {
        let protect = Protect {
            files: vec![PathBuf::from(r"C:\r\.agent\settings.json")],
            roots: vec![PathBuf::from(r"C:\r")],
        };

        for spelled in [r"C:\r\.agent\ſettings.json", r"C:\r\.zſhrc"] {
            assert_ne!(spelled.to_lowercase(), spelled.replace('ſ', "s"));
            assert!(
                protect.refuses_as(Path::new(spelled), true, true),
                "{spelled}"
            );
        }

        // The control: where names are compared exactly, the start-up file's spelling is another name.
        assert!(!protect.refuses_as(Path::new(r"C:\r\.zſhrc"), false, true));
    }

    #[test]
    fn is_below_compares_names_and_not_text() {
        let (fold, _) = folds();

        assert!(is_below(Path::new("/r/sub/x"), Path::new("/r")));
        assert!(is_below(Path::new("/r"), Path::new("/r")));
        assert!(
            !is_below(Path::new("/rr/x"), Path::new("/r")),
            "a longer name is not below"
        );
        assert_eq!(is_below(Path::new("/R/x"), Path::new("/r")), fold);
    }

    #[test]
    fn name_key_is_shared_by_the_spellings_of_one_file_only() {
        let (fold, _) = folds();

        assert_eq!(
            name_key(Path::new("/w/./b.txt")),
            name_key(Path::new("/w/b.txt"))
        );
        assert_eq!(
            name_key(Path::new("/w/A.txt")) == name_key(Path::new("/w/a.txt")),
            fold
        );
        assert_ne!(
            name_key(Path::new("/w/a.txt")),
            name_key(Path::new("/w/b.txt"))
        );
    }

    /// The shared table, spelled as Windows paths: a drive root, backslashes, and the verbatim form `canonicalize` gives.
    #[cfg(windows)]
    #[test]
    fn the_shared_table_holds_for_drive_paths_in_every_spelling() {
        for base in [r"C:\r", r"\\?\C:\r"] {
            let protect = Protect {
                files: vec![PathBuf::from(format!(r"{base}\.agent\settings.json"))],
                roots: vec![PathBuf::from(base), PathBuf::from(format!(r"{base}\sub"))],
            };

            for (relative, refused) in CASES {
                for spelled in [relative.to_string(), relative.replace('/', "\\")] {
                    let path = Path::new(base).join(&spelled);

                    assert_eq!(protect.refuses(&path), *refused, "{base} + {spelled}");
                }
            }

            // Letter case does not matter on Windows, in any part: the settings file, git's folder and its entries.
            for path in [
                format!(r"{base}\.GIT\CONFIG"),
                format!(r"{base}\.Git\Hooks\pre-push"),
                format!(r"{base}\.AGENT\SETTINGS.JSON"),
                format!(r"{base}\SUB\.ZSHRC"),
            ] {
                assert!(protect.refuses(Path::new(&path)), "{path}");
            }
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
