//! The ordinary files of a worktree that stand for one that is kept out: a kept-out name is a link to it, a hook is, an agent's instructions bring it in with
//! `@path`, or git reads it as an ignore file or as attributes. Whoever changes it there has changed the other.
//!
//! Found once, when a [`super::Place`] is made. Whatever cannot be followed to its end makes the answer `None`, and then every change waits: a link that leads
//! nowhere, a folder that cannot be read, more than a bound allows.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use super::ignored::read_capped;
use super::kept::{is_filled_folder, is_kept_out};
use super::GitSettings;
use crate::{sandbox, winpath};

/// How often an import may lead to the next. Claude Code follows four, and followed five before.
const MAX_HOPS: usize = 5;

/// What is looked at before the answer is "not known".
#[derive(Clone, Copy, Debug)]
pub(super) struct Limits {
    /// Files and folders of the worktree, and of the folders of hooks.
    pub entries: usize,
    /// `@path` in the instructions.
    pub imports: usize,
    /// Files of instructions, and what they bring in.
    pub texts: usize,
}

pub(super) const LIMITS: Limits = Limits {
    entries: 200_000,
    imports: 20_000,
    texts: 20_000,
};

/// Instructions to look through: the file, the folder its imports start from, and the hops that led here.
struct Text {
    file: PathBuf,
    base: PathBuf,
    hops: usize,
}

struct Search<'a> {
    left: Limits,
    /// Folders of the worktree that a link counted here leads to: all that is in one counts too.
    linked: Vec<PathBuf>,
    root: &'a Path,
    targets: Vec<PathBuf>,
    texts: Vec<Text>,
}

/// The files and folders to keep out besides the names of `kept.rs`, by their real paths.
pub(super) fn find(root: &Path, git: &GitSettings, limits: Limits) -> Option<Vec<PathBuf>> {
    let mut search = Search {
        left: limits,
        linked: Vec::new(),
        root,
        targets: git
            .ignore_files
            .iter()
            .chain(&git.attribute_files)
            .map(|file| real_place(file))
            .collect::<Option<_>>()?,
        texts: Vec::new(),
    };

    search.walk(root, false)?;

    for folder in &git.hook_folders {
        match fs::metadata(folder) {
            Ok(meta) if meta.is_dir() => search.walk(folder, true)?,
            // Not a folder: git runs nothing from it.
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return None,
        }
    }

    let mut walked = HashSet::new();

    while let Some(folder) = search.linked.pop() {
        if walked.insert(folder.clone()) {
            search.walk(&folder, true)?;
        }
    }

    search.follow_imports()?;

    Some(search.targets)
}

impl Search<'_> {
    /// Looks at the links and the instructions below `folder`: at each where `counts_all`, as in a folder of hooks, and elsewhere at those with a kept-out name. Not
    /// looked into: git's own folder, and those a tool fills, whose links are the tool's.
    fn walk(&mut self, folder: &Path, counts_all: bool) -> Option<()> {
        let mut folders = vec![folder.to_owned()];

        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(&folder).ok()? {
                let entry = entry.ok()?;
                let kind = entry.file_type().ok()?;
                let path = entry.path();
                let is_kept = counts_all
                    || path
                        .strip_prefix(self.root)
                        .is_ok_and(|inside| is_kept_out(&inside.to_string_lossy()));

                self.left.entries = self.left.entries.checked_sub(1)?;

                if kind.is_symlink() {
                    if is_kept {
                        let real = fs::canonicalize(&path).ok()?;

                        if is_instructions(&path) || is_instructions(&real) {
                            // An agent may count an import from either place.
                            self.push_text(&real, &folder, 0);
                            self.push_text(&real, real.parent()?, 0);
                        }

                        if real.starts_with(self.root) && real.is_dir() {
                            self.linked.push(real.clone());
                        }

                        self.targets.push(real);
                    }
                } else if kind.is_dir() {
                    let name = entry.file_name();
                    let name = name.to_string_lossy();

                    if name != ".git" && !is_filled_folder(&name) {
                        folders.push(path);
                    }
                } else if is_kept && is_instructions(&path) {
                    self.push_text(&path, &folder, 0);
                }
            }
        }

        Some(())
    }

    fn push_text(&mut self, file: &Path, base: &Path, hops: usize) {
        self.texts.push(Text {
            file: file.to_owned(),
            base: base.to_owned(),
            hops,
        });
    }

    /// Keeps out what the instructions bring in, and looks through that in turn, the nearest first.
    fn follow_imports(&mut self) -> Option<()> {
        let mut seen = HashSet::new();
        let mut next = 0;

        while next < self.texts.len() {
            let Text { file, base, hops } = &self.texts[next];
            let (file, base, hops) = (file.clone(), base.clone(), *hops);

            next += 1;

            if hops == MAX_HOPS || !seen.insert((file.clone(), base.clone())) {
                continue;
            }

            self.left.texts = self.left.texts.checked_sub(1)?;

            // A link with such a name may lead to a folder, or to anything else that is no text.
            if !fs::metadata(&file).ok()?.is_file() {
                continue;
            }

            let text = read_capped(fs::File::open(&file).ok()?)?;

            for written in imports(&String::from_utf8_lossy(&text)) {
                self.left.imports = self.left.imports.checked_sub(1)?;

                let path = place_of(&base, &written);

                match fs::metadata(&path) {
                    Ok(meta) if meta.is_file() => {
                        let real = fs::canonicalize(&path).ok()?;

                        self.push_text(&real, path.parent()?, hops + 1);
                        self.push_text(&real, real.parent()?, hops + 1);
                        self.targets.push(real);
                    }
                    Ok(_) => {}
                    // No rule would let a file of such a name be made.
                    Err(_) if winpath::refuse(&written).is_err() => {}
                    Err(error) if error.kind() == ErrorKind::NotADirectory => {}
                    // It would come alive with the file.
                    Err(_) => self.targets.push(real_place(&path)?),
                }
            }
        }

        Some(())
    }
}

fn is_instructions(path: &Path) -> bool {
    path.extension()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("md") || kind.eq_ignore_ascii_case("mdc"))
}

/// Every `@path` of a text, a space in it kept by a backslash. More than an agent takes: one in a code block counts, and one in front of punctuation in each way it
/// can be meant.
fn imports(text: &str) -> HashSet<String> {
    let mut found = HashSet::new();

    for (at, _) in text.match_indices('@') {
        if text[..at].ends_with(char::is_alphanumeric) {
            continue;
        }

        let mut path = String::new();
        let mut rest = text[at + 1..].chars().peekable();

        while let Some(letter) = rest.next() {
            if letter == '\\' && rest.next_if_eq(&' ').is_some() {
                path.push(' ');
            } else if letter == '\\' || letter.is_whitespace() {
                break;
            } else {
                path.push(letter);
            }
        }

        for path in [&*path, path.split('#').next().unwrap_or_default()] {
            let plain = path.trim_end_matches(|letter: char| {
                letter.is_ascii_punctuation() && !matches!(letter, '/' | '~' | '_' | '-')
            });

            found.extend([path, plain].map(str::to_owned));
        }
    }

    found.remove("");
    found
}

/// The place an import names from `base`, its steps up taken in the text as an agent takes them.
fn place_of(base: &Path, written: &str) -> PathBuf {
    let path = match (written.strip_prefix("~/"), sandbox::home()) {
        (Some(inside), Some(home)) => home.join(inside),
        _ => base.join(written),
    };
    let mut place = PathBuf::new();

    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                place.pop();
            }
            part => place.push(part),
        }
    }

    place
}

/// Where a path that may not be there yet would be: its nearest part that is there by its real path, and the rest as written. `None` when that cannot be said.
pub(super) fn real_place(path: &Path) -> Option<PathBuf> {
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

#[cfg(test)]
mod tests;
