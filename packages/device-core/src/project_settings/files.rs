//! The files of a project that count ([`super`]), one by one with a hash of what is in them: whether a project is still what the person accepted (`acp_project.rs`).
//!
//! A project is trusted once, and its files may change with every pull. For a prompt the person types that is their own doing. Work that begins while nobody looks (an
//! API key's, so far) is held to more: the files are compared before its agent starts, since hooks and servers run at a start, and again right before each prompt,
//! since agents read some of these files again while they run. Measured with Claude Code 2.1.355 in the mode in which it asks: an agent file, a skill, a hook and an allow
//! rule that were written into the folder of a running session all took effect in it, and each let something run that nobody was asked about. A server added to
//! `.mcp.json` did not.
//!
//! So each file that counts must hold what it held when the person last trusted the project. Here more counts than at a start: a file that takes something away (the
//! person's own hooks, a rule that forbids something) lets as much run as one that allows it ([`super::LOOSENING`], [`super::Weight::Restricts`]). So Claude Code's settings must also still be there
//! ([`GUARDS`]). Any other file that is gone does not matter. What cannot be read whole, or is more than is looked at, is not known to be what it was.
//!
//! Hashes are kept for each place ([`TrustedFiles`]): a file that differs between the project and a worktree was accepted there and nowhere else.
//!
//! Looked at beside what a start looks at: the skills and commands in folders below, which Claude Code loads once it works on a file there. Not in `.git`, nor in
//! `node_modules`, whose skills it leaves out where git ignores the folder, nor in what a `.claude` folder holds besides, nor behind a link to a folder: the files there are looked at
//! where they are. A skill the agent itself picks is asked about before it is loaded (measured).
//!
//! Not covered: a script one of these files names, and a file that changes after the look, while the agent works.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Instant;

use sha2::{Digest, Sha256};

use super::{look_around, look_at_texts, look_in, shown_name, Finds};

/// How many files and folders below the project are passed by, and how many files of one can be trusted: past either the look is not whole.
const MAX_ENTRIES: usize = 1_000_000;
const MAX_TRUSTED: usize = 500;
/// The folder agents keep their texts in, and what of it Claude Code also reads in a folder below.
const BELOW: &str = ".claude";
const BELOW_TEXTS: &[&str] = &["commands", "skills"];
const PASSED_OVER: &[&str] = &[".git", "node_modules"];

/// The settings that forbid things and hold the hooks that guard an agent: one that is gone is a change.
const GUARDS: &[&str] = &[LOCAL_SETTINGS, ".claude/settings.json"];
/// Git ignores it, so a worktree does not get it. Claude Code then reads the one of the main folder.
const LOCAL_SETTINGS: &str = ".claude/settings.local.json";

/// Files by their name in a place, with a hash of what is in them.
pub type Hashes = BTreeMap<String, String>;

/// What the person trusted, by place: [`PROJECT`], the id of a worktree, or the path of a main folder outside the approved one. Of a worktree only what differs from the
/// project is kept; [`GONE`] for a file it does not have.
pub type TrustedFiles = BTreeMap<String, Hashes>;

/// The approved folder itself.
pub const PROJECT: &str = "";
const GONE: &str = "";

pub(super) fn hash_of(bytes: &[u8]) -> String {
    crate::hmac::to_hex(&Sha256::digest(bytes))
}

/// A project beside what the person accepted of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Standing {
    /// A file is new, or not what it was.
    Changed,
    /// Nothing in it tells an agent to run something, or allows it in advance.
    None,
    /// All of it is what was accepted.
    Same,
    /// Not all of it could be looked at, or not in time. What was looked at is as it was.
    Unknown,
    /// Something in it does, and the person never trusted the project.
    Untrusted,
}

impl Standing {
    pub fn word(self) -> &'static str {
        match self {
            Standing::Changed => "changed",
            Standing::None => "none",
            Standing::Same => "same",
            Standing::Unknown => "unknown",
            Standing::Untrusted => "untrusted",
        }
    }
}

/// A file that was found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    /// `None` for one that could not be read whole.
    pub hash: Option<String>,
    /// It only forbids something, or has it asked about: no reason to ask about a project by itself.
    pub only_restricts: bool,
}

/// What one place holds now.
pub struct Look {
    /// Each file that counts, by its name in the place.
    pub files: BTreeMap<String, Found>,
    /// All of it could be looked at.
    pub is_whole: bool,
    /// What a question names, as [`super::found`] does.
    pub places: Vec<String>,
}

/// Whether a place is a folder outside the project and its worktrees: nothing of the project's says anything about it.
fn is_elsewhere(place: &str) -> bool {
    Path::new(place).is_absolute()
}

/// How a file differs from what was trusted, and its name.
pub type Difference = (String, &'static str);

/// What was trusted of one place.
#[derive(Clone, Copy)]
pub struct Accepted<'a> {
    own: Option<&'a Hashes>,
    project: Option<&'a Hashes>,
    /// Whether the place gets what git ignores.
    has_local: bool,
}

impl<'a> Accepted<'a> {
    pub fn of(trusted: Option<&'a TrustedFiles>, place: &str) -> Self {
        let own = trusted.and_then(|trusted| trusted.get(place));

        Accepted {
            own,
            project: trusted
                .filter(|_| !is_elsewhere(place))
                .and_then(|trusted| trusted.get(PROJECT)),
            // A worktree made since: whether it has the file was never looked at.
            has_local: own.is_some(),
        }
    }

    fn hashes(&self, name: &str) -> impl Iterator<Item = &'a str> {
        [self.own, self.project]
            .into_iter()
            .flatten()
            .filter_map(|hashes| hashes.get(name))
            .map(String::as_str)
            .collect::<Vec<_>>()
            .into_iter()
    }
}

impl Look {
    /// The files that are not as they were trusted, by name.
    pub fn differences(&self, accepted: Accepted<'_>) -> Vec<Difference> {
        let mut found: Vec<Difference> = self
            .files
            .iter()
            .filter_map(|(name, found)| {
                // One that could not be read is no difference: the look is not whole.
                let hash = found.hash.as_deref()?;
                let mut known = accepted
                    .hashes(name)
                    .filter(|hash| *hash != GONE)
                    .peekable();

                if known.peek().is_none() {
                    (!found.only_restricts).then(|| (name.clone(), "new"))
                } else {
                    (!known.any(|known| known == hash)).then(|| (name.clone(), "changed"))
                }
            })
            .collect();

        for guard in GUARDS {
            // The place's own word comes first: a worktree can have been without it when it was trusted.
            let was_there = accepted
                .hashes(guard)
                .next()
                .is_some_and(|hash| hash != GONE);

            if was_there
                && !self.files.contains_key(*guard)
                && (accepted.has_local || *guard != LOCAL_SETTINGS)
            {
                found.push(((*guard).to_owned(), "gone"));
            }
        }

        found
    }

    /// Whether anything in it is a reason to ask the person.
    pub fn has_reason(&self) -> bool {
        self.files.values().any(|found| !found.only_restricts)
    }
}

/// Looks at every file that counts in a project, around it and below. What is not done by `until` is not looked at, and the look says so.
pub fn look(folder: &Path, until: Instant) -> Look {
    look_with(until, |finds| {
        look_around(folder, finds);

        look_below(folder, until, finds)
    })
}

/// Looks at the settings of one folder alone: what an agent in a worktree reads of the main folder too.
pub fn look_at_settings(folder: &Path, until: Instant) -> Look {
    look_with(until, |finds| {
        look_in(folder, "", finds);

        true
    })
}

fn look_with(until: Instant, looks: impl FnOnce(&mut Finds) -> bool) -> Look {
    let mut finds = Finds {
        files: Some(BTreeMap::new()),
        until: Some(until),
        ..Finds::default()
    };
    let is_done = looks(&mut finds) && !finds.is_cut;
    let files = finds.files.unwrap_or_default();

    Look {
        is_whole: is_done && files.values().all(|found| found.hash.is_some()),
        files,
        places: finds.places,
    }
}

/// Adds the skills and commands of the folders below. Answers whether all of them were looked at.
fn look_below(project: &Path, until: Instant, finds: &mut Finds) -> bool {
    let mut left = vec![(project.to_owned(), String::new())];
    let mut seen = 0;

    while let Some((folder, prefix)) = left.pop() {
        if Instant::now() >= until {
            return false;
        }

        let Ok(entries) = fs::read_dir(&folder) else {
            return false;
        };

        for entry in entries {
            seen += 1;

            let Some(entry) = entry.ok().filter(|_| seen <= MAX_ENTRIES) else {
                return false;
            };
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            let path = entry.path();

            if name.eq_ignore_ascii_case(BELOW) {
                // The project's own is part of what every start looks at.
                if !prefix.is_empty() {
                    for texts in BELOW_TEXTS {
                        look_at_texts(&path.join(texts), &format!("{prefix}{name}/{texts}"), finds);
                    }
                }
            } else if !PASSED_OVER.contains(&name.as_ref())
                && entry.file_type().is_ok_and(|kind| kind.is_dir())
            {
                if file_name.to_str().is_none() {
                    return false;
                }

                left.push((path, format!("{prefix}{name}/")));
            }
        }
    }

    true
}

/// A file's name for a question: each part is the project's own choice.
pub(crate) fn shown_path(name: &str) -> String {
    name.split('/')
        .map(shown_name)
        .collect::<Vec<_>>()
        .join("/")
}

/// What a yes trusts: the looks at the project's places, [`PROJECT`] first. `None` where one is not whole or there are too many files.
pub fn trusted_of(looks: &[(String, Look)]) -> Option<TrustedFiles> {
    let mut trusted = TrustedFiles::new();

    for (place, look) in looks {
        if !look.is_whole {
            return None;
        }

        let project = trusted.get(PROJECT).filter(|_| !is_elsewhere(place));
        let is_of_project = |name: &str, hash: &str| {
            project
                .and_then(|project| project.get(name))
                .map(String::as_str)
                == Some(hash)
        };
        let mut hashes: Hashes = look
            .files
            .iter()
            .filter_map(|(name, found)| Some((name.clone(), found.hash.clone()?)))
            .filter(|(name, hash)| !is_of_project(name, hash))
            .collect();

        for guard in GUARDS {
            if project.is_some_and(|project| project.contains_key(*guard))
                && !look.files.contains_key(*guard)
            {
                hashes.insert((*guard).to_owned(), GONE.to_owned());
            }
        }

        trusted.insert(place.clone(), hashes);
    }

    (trusted.values().map(BTreeMap::len).sum::<usize>() <= MAX_TRUSTED).then_some(trusted)
}

#[cfg(test)]
mod tests;
