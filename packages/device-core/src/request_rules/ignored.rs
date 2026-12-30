//! Whether git ignores a path of the worktree: a change there shows in no diff, so nobody would see what an agent left for the next build.
//!
//! Git is not run. It would obey a configuration that names programs, and the answer has to hold without one. What counts is read afresh for every request: each
//! `.gitignore` from the worktree's folder down to the file's, and the files outside the worktree that git reads beside them
//! ([`super::GitSettings::ignore_files`]). A rule that may answer a request can change none of them: a `.gitignore` is kept out by its name, and so is any other
//! that lies in the worktree (`place.rs`).
//!
//! The matcher is the search tools' ([`crate::gitignore`]), which knows the common part of the syntax. So the answer is the careful one: a rule that brings a path
//! back (`!keep`) is never believed, which leaves no question of which rule comes last, and a line it may read otherwise than git makes the answer
//! [`Unsure`]. A path that only a careful reading lists waits without need; none is missed.

use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use crate::fs::{open_regular, Refusal};
use crate::gitignore::{Rules, Work};

/// The most of one file that is read; a longer one is not judged by its head.
const MAX_FILE_BYTES: u64 = 256 * 1024;
const TIME: Duration = Duration::from_secs(1);

/// The rules could not be read for certain.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Unsure;

/// Whether git ignores the file `names` leads to from `root` (canonical), or a folder on the way.
pub(super) fn is_ignored(
    root: &Path,
    names: &[&str],
    ignore_files: &[PathBuf],
) -> Result<bool, Unsure> {
    let cancel = AtomicBool::new(false);
    let mut work = Work::new(&cancel, Instant::now() + TIME);
    // Every folder on the way, and the file: git does not look into a folder it ignores.
    let way: Vec<PathBuf> = names
        .iter()
        .scan(root.to_owned(), |path, name| {
            path.push(name);

            Some(path.clone())
        })
        .collect();

    for file in ignore_files {
        if let Some(text) = read_outside(file)? {
            if lists(root, &text, &way, &mut work)? {
                return Ok(true);
            }
        }
    }

    for depth in 0..names.len() {
        let folder = if depth == 0 { root } else { &way[depth - 1] };

        if let Some(text) = read_inside(root, &folder.join(".gitignore"))? {
            if lists(folder, &text, &way[depth..], &mut work)? {
                return Ok(true);
            }
        }
    }

    Ok(false)
}

/// Whether a rule of `text`, the ignore file of `base`, names a path of `way`, the last of which is the file.
fn lists(base: &Path, text: &str, way: &[PathBuf], work: &mut Work<'_>) -> Result<bool, Unsure> {
    let is_ascii = way
        .last()
        .is_some_and(|file| file.to_string_lossy().is_ascii());
    let mut listing = Vec::new();

    for line in text.trim_start_matches('\u{feff}').lines() {
        let rule = line.trim_end_matches(['\r', ' ']);

        // A comment, a blank line, or a rule that brings a path back.
        if rule.is_empty() || rule.starts_with(['#', '!']) {
            continue;
        }

        if !is_certain(rule, is_ascii) {
            return Err(Unsure);
        }

        listing.push(rule);
    }

    let listing = listing.join("\n");

    // Both ways to compare: whether git folds letter case is a setting, and a folded `[!A-Z]` is another class.
    for fold in [false, true] {
        let rules = Rules::from_gitignore(base, &listing, fold);

        if rules.refused > 0 {
            return Err(Unsure);
        }

        for (index, path) in way.iter().enumerate() {
            work.next_entry();

            let is_listed = rules.verdict(path, index + 1 < way.len(), work) == Some(true);

            if work.hit {
                return Err(Unsure);
            }

            if is_listed {
                return Ok(true);
            }
        }
    }

    Ok(false)
}

/// Whether the matcher reads a rule as git does. Not: a NUL, three stars in a row, a space kept by a backslash; in brackets a named class, a backslash, or a range that
/// runs backwards in either letter case; and for a path beyond ASCII, which git matches byte by byte and in one of two forms of an accent, a rule beyond ASCII or one
/// for a single character.
fn is_certain(rule: &str, is_path_ascii: bool) -> bool {
    let has_class = rule.contains('[');
    let has_odd_class = has_class
        && (rule.contains('\\')
            || ["[:", "[.", "[="].iter().any(|class| rule.contains(class))
            || runs_backwards(rule)
            || runs_backwards(&rule.to_lowercase()));

    !rule.ends_with('\\')
        && !rule.contains('\0')
        && !rule.contains("***")
        && !has_odd_class
        && (is_path_ascii || (rule.is_ascii() && !has_class && !rule.contains('?')))
}

/// Whether the rule has an `x-y` with `y` before `x`, in brackets or not.
fn runs_backwards(rule: &str) -> bool {
    let letters: Vec<char> = rule.chars().collect();

    letters
        .windows(3)
        .any(|range| range[1] == '-' && range[0] > range[2])
}

/// A `.gitignore` of the worktree. Git does not follow one that is a link, so what it says is nobody's word.
fn read_inside(root: &Path, file: &Path) -> Result<Option<String>, Unsure> {
    match open_regular(&[root.to_owned()], file, &|_| false) {
        Ok(file) => text_of(file).map(Some),
        Err(Refusal::Open(error)) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(Unsure),
    }
}

/// An ignore file of the repository's or the person's own, which may well be a link.
fn read_outside(file: &Path) -> Result<Option<String>, Unsure> {
    if !file.is_absolute() {
        return Err(Unsure);
    }

    match fs::metadata(file) {
        Ok(meta) if meta.is_file() => {}
        // A link that leads nowhere is not "no file".
        Err(error)
            if error.kind() == ErrorKind::NotFound && fs::symlink_metadata(file).is_err() =>
        {
            return Ok(None)
        }
        _ => return Err(Unsure),
    }

    text_of(fs::File::open(file).map_err(|_| Unsure)?).map(Some)
}

fn text_of(file: fs::File) -> Result<String, Unsure> {
    read_capped(file)
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .ok_or(Unsure)
}

/// The whole file, or `None` when it cannot be read or is longer than any of its kind should be.
pub(super) fn read_capped(file: fs::File) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();

    file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes).ok()?;

    (bytes.len() as u64 <= MAX_FILE_BYTES).then_some(bytes)
}

#[cfg(test)]
mod tests;
