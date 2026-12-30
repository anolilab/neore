//! What git's own words say of a worktree, made into [`GitSettings`]. The desktop runs git there, as it does for all its git work, and hands over what git printed;
//! what that means is judged here.
//!
//! The answer is `None` where a line cannot be read for certain, and a caller without settings makes no [`super::Place`]. Two kinds of setting are read apart. The
//! repository's own are held to a list of what is known to start nothing, since anybody who can write there chose them. The person's own are held to a list of what
//! starts a program, and then to where that program is.

use std::path::{Component, Path, PathBuf};

use super::GitSettings;
use crate::protect;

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

/// Programs that run a file they are given by a bare name.
const INTERPRETERS: &[&str] = &[
    "bash",
    "bun",
    "cmd",
    "cscript",
    "dash",
    "deno",
    "env",
    "fish",
    "ksh",
    "node",
    "perl",
    "php",
    "powershell",
    "pwsh",
    "python",
    "python3",
    "ruby",
    "sh",
    "wscript",
    "zsh",
];

/// Sections of which a repository may hold any setting: none of them starts a program or names a file that does.
const PLAIN_SECTIONS: &[&str] = &[
    "advice",
    // Run only when somebody asks for it by its name.
    "alias",
    "branch",
    "color",
    "column",
    "commit",
    "extensions",
    "feature",
    "fetch",
    "gc",
    "gui",
    "i18n",
    "index",
    "init",
    "log",
    "maintenance",
    "pack",
    "pull",
    "push",
    "rebase",
    "rerere",
    "status",
    "tag",
    "url",
    "user",
];

/// The other settings a repository may hold, `*` for a name in the middle.
const PLAIN_KEYS: &[&str] = &[
    "core.abbrev",
    "core.attributesfile",
    "core.autocrlf",
    "core.bare",
    "core.checkstat",
    "core.commentchar",
    "core.compression",
    "core.eol",
    "core.excludesfile",
    "core.filemode",
    "core.fsmonitor",
    "core.hookspath",
    "core.ignorecase",
    "core.logallrefupdates",
    "core.longpaths",
    "core.multipackindex",
    "core.precomposeunicode",
    "core.preloadindex",
    "core.quotepath",
    "core.repositoryformatversion",
    "core.safecrlf",
    "core.sharedrepository",
    "core.sparsecheckout",
    "core.sparsecheckoutcone",
    "core.splitindex",
    "core.symlinks",
    "core.trustctime",
    "core.untrackedcache",
    "core.worktree",
    "credential.*.username",
    "credential.username",
    "diff.algorithm",
    "diff.colormoved",
    "diff.mnemonicprefix",
    "diff.renames",
    "filter.lfs.required",
    "include.path",
    "includeif.*.path",
    "lfs.*.access",
    "lfs.*.locksverify",
    "lfs.repositoryformatversion",
    "merge.conflictstyle",
    "merge.ff",
    "merge.renamelimit",
    "remote.*.fetch",
    "remote.*.gh-resolved",
    "remote.*.mirror",
    "remote.*.partialclonefilter",
    "remote.*.promisor",
    "remote.*.prune",
    "remote.*.push",
    "remote.*.pushurl",
    "remote.*.skipdefaultupdate",
    "remote.*.tagopt",
    "remote.*.url",
    "submodule.*.active",
    "submodule.*.branch",
    "submodule.*.ignore",
    "submodule.*.url",
    "submodule.active",
    "submodule.recurse",
];

/// The settings that name a program git starts by itself, in the course of an ordinary command.
const PROGRAM_KEYS: &[&str] = &[
    "core.alternaterefscommand",
    "core.askpass",
    "core.editor",
    "core.gitproxy",
    "core.pager",
    "core.sshcommand",
    "credential.*.helper",
    "credential.helper",
    "diff.*.command",
    "diff.*.textconv",
    "diff.external",
    "filter.*.clean",
    "filter.*.process",
    "filter.*.smudge",
    "gpg.*.program",
    "gpg.program",
    "gpg.ssh.defaultkeycommand",
    "interactive.difffilter",
    "lfs.customtransfer.*.path",
    "merge.*.driver",
    "pager.*",
    "remote.*.receivepack",
    "remote.*.uploadpack",
    "remote.*.vcs",
    "sequence.editor",
    "submodule.*.update",
    "tar.*.command",
    "trailer.*.cmd",
    "trailer.*.command",
    "uploadpack.packobjectshook",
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

        let mut found = GitSettings {
            hook_folders: vec![common.join("hooks")],
            ignore_files: vec![
                common.join("info/exclude"),
                home.home.join(".config/git/ignore"),
            ],
            runs_programs: false,
            unshown: unshown(git.index)?,
        };

        if let Some(xdg) = &home.xdg_config {
            found.ignore_files.push(xdg.join("git/ignore"));
        }

        for setting in settings(git.config, root, &common)? {
            found.take(&setting, root, &home.home)?;
        }

        Some(found)
    }

    /// What either reading found: git may have been told something new since the first, and what it was told then may only have been put away.
    #[must_use]
    pub fn join(mut self, later: GitSettings) -> GitSettings {
        self.hook_folders.extend(later.hook_folders);
        self.ignore_files.extend(later.ignore_files);
        self.runs_programs |= later.runs_programs;
        self.unshown.extend(later.unshown);

        for list in [&mut self.hook_folders, &mut self.ignore_files] {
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
            "core.excludesfile" => {
                if let Some(value) = value.filter(|value| !value.is_empty()) {
                    // From where git happens to run: nobody can say which file.
                    self.ignore_files
                        .push(path_of(value, Path::new(""), home).filter(|p| p.is_absolute())?);
                }
            }
            "core.fsmonitor" => self.runs_programs |= !is_switch(*value),
            _ if matches(key, "include.path") || matches(key, "includeif.*.path") => {
                self.runs_programs |=
                    is_below(&path_of(value.unwrap_or_default(), beside, home)?, root);
            }
            _ if key.starts_with("hook.") => {
                self.runs_programs |= key.ends_with(".command");
            }
            _ => {
                self.runs_programs |= match owner {
                    Owner::Repository => !is_plain(key, *value),
                    Owner::Person => {
                        PROGRAM_KEYS.iter().any(|known| matches(key, known))
                            && !stays_away(value.unwrap_or_default(), root)
                            && !is_lfs_filter(key, *value)
                            && !(key.starts_with("pager.") && is_switch(*value))
                    }
                };
            }
        }

        Some(())
    }
}

/// Every setting git listed, each with who chose it: three parts, of which the last is the key, a line end and the value.
fn settings<'a>(config: &'a str, root: &Path, common: &Path) -> Option<Vec<Setting<'a>>> {
    let Some(config) = config.strip_suffix('\0') else {
        return config.is_empty().then(Vec::new);
    };
    let parts: Vec<&str> = config.split('\0').collect();

    if parts.len() % 3 != 0 {
        return None;
    }

    parts
        .chunks_exact(3)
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

/// The entries git shows no change of. Each is a tag, the mode, the object, the stage, a tab and the path.
fn unshown(index: &str) -> Option<Vec<String>> {
    let Some(index) = index.strip_suffix('\0') else {
        return index.is_empty().then(Vec::new);
    };
    let mut found = Vec::new();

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
            found.push(path.to_owned());
        }
    }

    Some(found)
}

/// Whether `key` is `known`, where a `*` stands for one name with whatever dots it has.
fn matches(key: &str, known: &str) -> bool {
    match known.split_once('*') {
        None => key == known,
        Some((before, after)) => {
            key.len() > before.len() + after.len()
                && key.starts_with(before)
                && key.ends_with(after)
        }
    }
}

fn is_plain(key: &str, value: Option<&str>) -> bool {
    let section = key.split('.').next().unwrap_or_default();

    is_lfs_filter(key, value)
        || PLAIN_SECTIONS.contains(&section)
        || PLAIN_KEYS.iter().any(|known| matches(key, known))
}

fn is_lfs_filter(key: &str, value: Option<&str>) -> bool {
    LFS_FILTER
        .iter()
        .any(|(known, own)| key == *known && value == Some(*own))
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

fn is_below(path: &Path, folder: &Path) -> bool {
    // A step up is not followed: it may lead anywhere.
    path.components().any(|part| part == Component::ParentDir)
        || protect::is_below_in_any_case(path, folder)
        || std::fs::canonicalize(path)
            .is_ok_and(|real| protect::is_below_in_any_case(&real, folder))
}

/// Whether a command of the person's names nothing the worktree could hold: each word is a program's bare name, an option, or a full path to somewhere else.
fn stays_away(command: &str, root: &Path) -> bool {
    let Some(words) = words(command.strip_prefix('!').unwrap_or(command)) else {
        return false;
    };
    let is_away = |word: &String| {
        let is_bare = word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_=+%|:,@".contains(c));
        let path = Path::new(word);

        is_bare || word.starts_with("~/") || (path.is_absolute() && !is_below(path, root))
    };
    let program = words.first().map(|word| {
        let name = word.rsplit(['/', '\\']).next().unwrap_or_default();

        name.strip_suffix(".exe")
            .unwrap_or(name)
            .to_ascii_lowercase()
    });
    let is_run_by_name = program.is_some_and(|name| INTERPRETERS.contains(&name.as_str()))
        && words.iter().skip(1).any(|word| !word.starts_with('/'));

    words.iter().all(is_away) && !is_run_by_name
}

/// The words of a command as a shell splits them, or `None` where it would do more than that.
fn words(command: &str) -> Option<Vec<String>> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut quote = None;

    for c in command.chars() {
        match (quote, c) {
            (Some(open), _) if c == open => quote = None,
            (Some('"'), '$' | '`')
            | (None, '$' | '`' | ';' | '&' | '<' | '>' | '(' | '*' | '?') => {
                return None;
            }
            (Some(_), _) => word.get_or_insert_default().push(c),
            (None, '"' | '\'') => {
                quote = Some(c);
                word.get_or_insert_default();
            }
            (None, _) if c.is_whitespace() => words.extend(word.take()),
            (None, _) => word.get_or_insert_default().push(c),
        }
    }

    words.extend(word);

    quote.is_none().then_some(words)
}

#[cfg(test)]
mod tests;
