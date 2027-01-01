//! What git's own words say of a worktree, made into [`GitSettings`]. The desktop runs git there, as it does for all its git work, and hands over what git printed;
//! what that means is judged here.
//!
//! The answer is `None` where a line cannot be read for certain, and a caller without settings makes no [`super::Place`]. Two kinds of setting are read apart. The
//! repository's own are held to a list of what is known to start nothing, since anybody who can write there chose them. The person's own are held to a list of what
//! starts a program (`git/keys.rs`), and then to whether a file of the worktree could decide what that program does (`git/command.rs`).

use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub(super) use self::command::is_below;
use self::keys::{is_plain, matches, runs, Runs};
use super::GitSettings;

mod command;
mod keys;

/// What git printed in the worktree, before the agent started or right before a prompt.
#[derive(Clone, Copy, Debug)]
pub struct GitOutput<'a> {
    /// `git config --list --show-scope --show-origin -z`.
    pub config: &'a str,
    /// `git rev-parse --path-format=absolute --show-toplevel --git-common-dir`: a line each.
    pub folders: &'a str,
    /// `git ls-files -v -s -z`, at the top.
    pub index: &'a str,
}

/// Where the person's own files are: git looks for its default ignore file there.
#[derive(Clone, Debug)]
pub struct HomeFolders {
    pub home: PathBuf,
    /// `XDG_CONFIG_HOME`, where it is set.
    pub xdg_config: Option<PathBuf>,
}

/// Who chose a setting.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Owner {
    Person,
    Repository,
}

struct Setting<'a> {
    /// The folder of the file it is written in: a relative `include.path` starts there.
    beside: PathBuf,
    /// Its section and its last part in small letters, as git writes them.
    key: &'a str,
    owner: Owner,
    /// `None` for a key without a value, which git reads as true.
    value: Option<&'a str>,
}

/// What git-lfs itself writes for its filter. Any other program there is somebody's own.
const LFS_FILTER: &[(&str, &str)] = &[
    ("filter.lfs.clean", "git-lfs clean -- %f"),
    ("filter.lfs.process", "git-lfs filter-process"),
    ("filter.lfs.smudge", "git-lfs smudge -- %f"),
];

impl GitSettings {
    /// The settings of the worktree at `root` (canonical). `None` where git did not say what is asked, of another folder than this one, or in words nobody
    /// here knows.
    pub fn read(root: &Path, git: &GitOutput<'_>, home: &HomeFolders) -> Option<GitSettings> {
        let mut folders = git.folders.lines();
        let (top, common, None) = (folders.next()?, folders.next()?, folders.next()) else {
            return None;
        };
        let common = PathBuf::from(common);

        // A folder below the top would have ignore files above it that nobody looks at.
        if std::fs::canonicalize(top).ok()? != root || !common.is_absolute() {
            return None;
        }

        let index = index(git.index)?;
        let settings = settings(git.config, root, &common)?;
        let mut found = GitSettings {
            attribute_files: vec![
                common.join("info/attributes"),
                home.home.join(".config/git/attributes"),
            ],
            hides_changes: settings.iter().any(hides_large_files),
            hook_folders: vec![common.join("hooks")],
            ignore_files: vec![
                common.join("info/exclude"),
                home.home.join(".config/git/ignore"),
            ],
            // Whichever of them git goes by.
            only_shown: settings
                .iter()
                .any(hides_new_files)
                .then(|| index.paths.clone()),
            runs_programs: false,
            spelled: settings
                .iter()
                .any(takes_letters_alike)
                .then_some(index.paths),
            unshown: index.unshown,
        };

        if let Some(xdg) = &home.xdg_config {
            found.attribute_files.push(xdg.join("git/attributes"));
            found.ignore_files.push(xdg.join("git/ignore"));
        }

        for setting in &settings {
            found.take(setting, root, &home.home)?;
        }

        Some(found)
    }

    /// What either reading found: git may have been told something new since the first, and what it was told then may only have been put away.
    #[must_use]
    pub fn join(mut self, later: GitSettings) -> GitSettings {
        self.attribute_files.extend(later.attribute_files);
        self.hides_changes |= later.hides_changes;
        self.hook_folders.extend(later.hook_folders);
        self.ignore_files.extend(later.ignore_files);
        self.runs_programs |= later.runs_programs;
        self.unshown.extend(later.unshown);
        self.only_shown = match (self.only_shown, later.only_shown) {
            (Some(before), Some(now)) => Some(before.intersection(&now).cloned().collect()),
            (before, now) => before.or(now),
        };
        self.spelled = match (self.spelled, later.spelled) {
            (Some(before), Some(now)) => Some(before.union(&now).cloned().collect()),
            (before, now) => before.or(now),
        };

        for list in [
            &mut self.attribute_files,
            &mut self.hook_folders,
            &mut self.ignore_files,
        ] {
            list.sort();
            list.dedup();
        }

        self.unshown.sort();
        self.unshown.dedup();

        self
    }

    /// `None`: a path is written in a way that is not read here.
    fn take(&mut self, setting: &Setting<'_>, root: &Path, home: &Path) -> Option<()> {
        let Setting {
            beside,
            key,
            owner,
            value,
        } = setting;

        match *key {
            // An empty one switches hooks off.
            "core.hookspath" => {
                if let Some(value) = value.filter(|value| !value.is_empty()) {
                    self.hook_folders.push(path_of(value, root, home)?);
                }
            }
            "core.attributesfile" => self.attribute_files.extend(file_of(*value, home)?),
            "core.excludesfile" => self.ignore_files.extend(file_of(*value, home)?),
            "core.fsmonitor" => self.runs_programs |= !is_switch(*value),
            _ if matches(key, "include.path") || matches(key, "includeif.*.path") => {
                self.runs_programs |=
                    is_below(&path_of(value.unwrap_or_default(), beside, home)?, root);
            }
            _ if key.starts_with("hook.") => {
                self.runs_programs |= key.ends_with(".command");
            }
            _ => {
                let value = value.unwrap_or_default();

                self.runs_programs |= !is_lfs_filter(key, value)
                    && match owner {
                        Owner::Repository => !is_plain(key) && !JUDGED_APART.contains(key),
                        Owner::Person => starts_what_it_should_not(key, value, root, home),
                    };
            }
        }

        Some(())
    }
}

/// Whether a command that git would run for the person does what no file of the worktree decides.
pub(super) fn is_command_away(command: &str, root: &Path, home: &Path) -> bool {
    command::stays_away(command, Runs::Command, root, home)
}

/// Of the person's own settings.
fn starts_what_it_should_not(key: &str, value: &str, root: &Path, home: &Path) -> bool {
    // An address can name a program (`ext::`), which git refuses unless it is told otherwise.
    if matches!(key, "protocol.allow" | "protocol.ext.allow") {
        return value != "never";
    }

    // `pager.log = false` is no program.
    if key.starts_with("pager.") && is_switch(Some(value)) {
        return false;
    }

    runs(key).is_some_and(|runs| !command::stays_away(value, runs, root, home))
}

const LARGE_FILES: &str = "core.bigfilethreshold";
const SHOWS_NEW_FILES: &str = "status.showuntrackedfiles";
/// What says how much of a change is shown, wherever it is set: judged by its value.
const JUDGED_APART: &[&str] = &[LARGE_FILES, SHOWS_NEW_FILES];

/// Whether a file git shows no text of counts as large sooner than git itself has it (512 MiB).
fn hides_large_files(setting: &Setting<'_>) -> bool {
    setting.key == LARGE_FILES
        && setting
            .value
            .and_then(bytes_of)
            .is_none_or(|bytes| bytes < 512 << 20)
}

/// A size as git writes it: `512m`.
fn bytes_of(value: &str) -> Option<u64> {
    let value = value.trim().to_ascii_lowercase();
    let (figures, shift) = match value.strip_suffix(['k', 'm', 'g']) {
        Some(figures) if value.ends_with('k') => (figures, 10),
        Some(figures) if value.ends_with('m') => (figures, 20),
        Some(figures) => (figures, 30),
        None => (value.as_str(), 0),
    };

    figures.parse::<u64>().ok()?.checked_mul(1 << shift)
}

/// Whether git takes two names that differ in the case of their letters for one. A value nobody here knows counts as that.
fn takes_letters_alike(setting: &Setting<'_>) -> bool {
    setting.key == "core.ignorecase"
        && setting.value.is_none_or(|value| {
            !["", "0", "false", "no", "off"]
                .iter()
                .any(|off| value.eq_ignore_ascii_case(off))
        })
}

/// Whether `git status` leaves files out that are not in the index yet. A value nobody here knows counts as that.
fn hides_new_files(setting: &Setting<'_>) -> bool {
    setting.key == SHOWS_NEW_FILES
        && setting.value.is_some_and(|value| {
            !["1", "all", "normal", "on", "true", "yes"]
                .iter()
                .any(|shown| value.eq_ignore_ascii_case(shown))
        })
}

/// Every setting git listed, each with who chose it: three parts, of which the last is the key, a line end and the value.
fn settings<'a>(config: &'a str, root: &Path, common: &Path) -> Option<Vec<Setting<'a>>> {
    let Some(config) = config.strip_suffix('\0') else {
        return config.is_empty().then(Vec::new);
    };
    let parts: Vec<&str> = config.split('\0').collect();

    let (parts, []) = parts.as_chunks::<3>() else {
        return None;
    };

    parts
        .iter()
        .map(|part| {
            let file = root.join(part[1].strip_prefix("file:")?);
            let owner = match part[0] {
                "local" | "worktree" => Owner::Repository,
                // `unknown` is what Apple's git says of the file it brings along.
                "global" | "system" | "unknown" => Owner::Person,
                _ => return None,
            };
            let is_inside = is_below(&file, root) || is_below(&file, common);
            let (key, value) = match part[2].split_once('\n') {
                Some((key, value)) => (key, Some(value)),
                None => (part[2], None),
            };

            Some(Setting {
                beside: file.parent()?.to_owned(),
                key,
                owner: if is_inside { Owner::Repository } else { owner },
                value,
            })
        })
        .collect()
}

struct Index {
    paths: HashSet<String>,
    /// The entries git shows no change of.
    unshown: Vec<String>,
}

/// Each entry is a tag, the mode, the object, the stage, a tab and the path.
fn index(index: &str) -> Option<Index> {
    let mut found = Index {
        paths: HashSet::new(),
        unshown: Vec::new(),
    };
    let Some(index) = index.strip_suffix('\0') else {
        return index.is_empty().then_some(found);
    };

    for entry in index.split('\0') {
        let (about, path) = entry.split_once('\t')?;
        let mut about = about.split(' ');
        let (tag, mode, Some(_), Some(_), None) = (
            about.next()?,
            about.next()?,
            about.next(),
            about.next(),
            about.next(),
        ) else {
            return None;
        };

        // A name git printed in bytes that are no text cannot be compared.
        if tag.len() != 1 || mode.len() != 6 || path.is_empty() || path.contains('\u{fffd}') {
            return None;
        }

        if mode == "160000" || tag == "S" || tag.starts_with(|tag: char| tag.is_ascii_lowercase()) {
            found.unshown.push(path.to_owned());
        }

        found.paths.insert(path.to_owned());
    }

    Some(found)
}

fn is_lfs_filter(key: &str, value: &str) -> bool {
    LFS_FILTER.contains(&(key, value))
}

/// Whether git reads the value as on or off.
fn is_switch(value: Option<&str>) -> bool {
    value.is_none_or(|value| {
        ["", "0", "1", "false", "no", "off", "on", "true", "yes"]
            .iter()
            .any(|word| value.eq_ignore_ascii_case(word))
    })
}

/// Where a path in a setting leads. Git knows more ways to write one (another person's home, its own prefix, a mark for one that may be missing).
fn path_of(value: &str, beside: &Path, home: &Path) -> Option<PathBuf> {
    if let Some(rest) = value.strip_prefix("~/") {
        return Some(home.join(rest));
    }

    let is_known = !value.is_empty() && !value.starts_with(['~', '%', ':']);

    is_known.then(|| beside.join(value))
}

/// The one file a setting names, none where it is empty. `None`: from where git happens to run, or in a way that is not read here, so nobody can say which.
fn file_of(value: Option<&str>, home: &Path) -> Option<Option<PathBuf>> {
    match value.filter(|value| !value.is_empty()) {
        None => Some(None),
        Some(value) => path_of(value, Path::new(""), home)
            .filter(|path| path.is_absolute())
            .map(Some),
    }
}

#[cfg(test)]
mod tests;
