//! The agents' known folders, and their log files read line by line.
//!
//! Read-only, and confined like every other read of this crate (`fs.rs`): below a known folder no link is followed, a pipe
//! cannot block an open, and only a regular file is read. No lock is taken, and on Windows a file being read can still be
//! renamed or deleted by the agent.

use std::cmp::Reverse;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Take};
use std::path::{Path, PathBuf};

use memchr::memmem;

use super::clock::{DAY, SECOND};
use super::merge::Agent;
use super::opencode::places;
use super::pi;
use super::{Limits, Stop, Stopped};
use crate::config_dir::{self, Platform};

/// How deep a log lies below its folder at most (Codex: year, month, day; Claude Code: project, session, `subagents`, a workflow; Pi: project, and three
/// more for each sub-agent of a sub-agent).
const MAX_DEPTH: usize = 32;
/// Read from the disk at a time.
const CHUNK: usize = 256 << 10;

/// The folders the agents write their logs in.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Folders {
    /// Claude Code's `projects` folders.
    pub claude: Vec<PathBuf>,
    /// Codex' `sessions` and `archived_sessions`.
    pub codex: Vec<PathBuf>,
    /// Pi's `sessions`, and the folder a person set for them.
    pub pi: Vec<PathBuf>,
    /// OpenCode's own folder. Only its databases and the two folders of its old JSON files are looked at.
    pub opencode: Vec<PathBuf>,
    /// The database a person set for it.
    pub opencode_databases: Vec<PathBuf>,
}

impl Folders {
    /// Where the agents keep their logs for the environment `get` answers for: `CLAUDE_CONFIG_DIR` (several, with commas) and
    /// `CODEX_HOME`, `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR`, `XDG_DATA_HOME` and `OPENCODE_DB`, else their folders below the person's home. A path
    /// that is not absolute is left out.
    pub fn of(platform: Platform, get: impl Fn(&str) -> Option<OsString>) -> Folders {
        let home = config_dir::home(platform, &get);
        let below_home = |parts: &[&str]| {
            home.iter()
                .map(|home| {
                    parts
                        .iter()
                        .fold(home.clone(), |path, part| path.join(part))
                })
                .collect::<Vec<_>>()
        };
        let set = |name: &str| get(name).filter(|value| !value.is_empty());
        let claude = match set("CLAUDE_CONFIG_DIR") {
            Some(several) => several
                .to_string_lossy()
                .split(',')
                .map(|one| PathBuf::from(one.trim()))
                .filter(|path| path.is_absolute())
                .collect(),
            None => [below_home(&[".claude"]), below_home(&[".config", "claude"])].concat(),
        };
        let codex = match set("CODEX_HOME") {
            Some(one) => Some(PathBuf::from(one))
                .filter(|path| path.is_absolute())
                .into_iter()
                .collect(),
            None => below_home(&[".codex"]),
        };

        // Pi takes `~` for the home folder in both. The second is the folder of the sessions itself, and what is there from before it was set stays in the first.
        let expanded = |path: OsString| {
            let path = PathBuf::from(path);

            match path.strip_prefix("~") {
                Ok(rest) => home.as_ref().map(|home| home.join(rest)),
                Err(_) => Some(path).filter(|path| path.is_absolute()),
            }
        };
        let agent = match set("PI_CODING_AGENT_DIR") {
            Some(one) => expanded(one),
            None => below_home(&[".pi", "agent"]).pop(),
        };
        let own_sessions = set("PI_CODING_AGENT_SESSION_DIR")
            .and_then(expanded)
            // Not the home folder or one around it, however it is spelled: that would be a search of everything the person has.
            .filter(|path| {
                home.as_ref().is_none_or(|home| {
                    !home.starts_with(path) && !real(home).starts_with(real(path))
                })
            });

        // On every system, also on macOS and Windows.
        let opencode = match set("XDG_DATA_HOME") {
            Some(one) => Some(PathBuf::from(one)).filter(|path| path.is_absolute()),
            None => below_home(&[".local", "share"]).pop(),
        }
        .map(|path| path.join("opencode"));
        // A name lies in that folder. A database in memory is no file.
        let opencode_databases = set("OPENCODE_DB")
            .filter(|name| name != ":memory:")
            .and_then(|name| match &opencode {
                Some(folder) => Some(folder.join(name)),
                None => Some(PathBuf::from(name)).filter(|path| path.is_absolute()),
            })
            .into_iter()
            .collect();

        Folders {
            claude: claude.iter().map(|path| path.join("projects")).collect(),
            codex: codex
                .iter()
                .flat_map(|path| [path.join("sessions"), path.join("archived_sessions")])
                .collect(),
            pi: agent
                .map(|path| path.join("sessions"))
                .into_iter()
                .chain(own_sessions)
                .collect(),
            opencode: opencode.into_iter().collect(),
            opencode_databases,
        }
    }

    /// These folders and those of `other`. One that is named twice is read once.
    pub fn and(mut self, other: Folders) -> Folders {
        self.claude.extend(other.claude);
        self.codex.extend(other.codex);
        self.pi.extend(other.pi);
        self.opencode.extend(other.opencode);
        self.opencode_databases.extend(other.opencode_databases);
        self
    }

    /// The folders of `agents` alone: those of the others are not looked at.
    pub fn only(mut self, agents: &[Agent]) -> Folders {
        for (agent, folders) in [
            (Agent::ClaudeCode, &mut self.claude),
            (Agent::Codex, &mut self.codex),
            (Agent::Pi, &mut self.pi),
            (Agent::OpenCode, &mut self.opencode),
            (Agent::OpenCode, &mut self.opencode_databases),
        ] {
            if !agents.contains(&agent) {
                folders.clear();
            }
        }

        self
    }
}

/// Where `path` leads, or itself while nothing is there.
fn real(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned())
}

/// A log file to read. No `Debug`: a path must not get into a log line.
#[derive(Clone)]
pub(super) struct LogFile {
    pub(super) agent: Agent,
    /// Packed with zstd, which this crate has no decoder for.
    pub(super) compressed: bool,
    pub(super) path: PathBuf,
    /// The real path of the known folder it lies in.
    pub(super) root: PathBuf,
    pub(super) size: u64,
}

impl LogFile {
    /// Opens it, or a file beside it, as [`open`] does.
    pub(super) fn open_beside(&self, path: &Path) -> io::Result<File> {
        crate::fs::open_shared(std::slice::from_ref(&self.root), path)
    }

    /// The names of the folders it lies in, below the known one.
    pub(super) fn folders(&self) -> impl Iterator<Item = &str> {
        self.path
            .strip_prefix(&self.root)
            .ok()
            .and_then(Path::parent)
            .into_iter()
            .flatten()
            .filter_map(|name| name.to_str())
    }
}

/// What the folders hold.
#[derive(Default)]
pub(super) struct Found {
    /// Largest first, so that the threads end at about the same time.
    pub(super) files: Vec<LogFile>,
    pub(super) databases: Vec<LogFile>,
    /// Databases that are there and are not opened.
    pub(super) unread_databases: u64,
    /// Folders that could not be listed whole, files over the limit, and names that may be logs and were not looked into.
    pub(super) unread: u64,
}

/// The log files of `folders`, at most `limit`.
pub(super) fn find(folders: &Folders, limit: usize, stop: &Stop) -> Result<Found, Stopped> {
    let mut found = Found::default();
    let mut roots: Vec<PathBuf> = Vec::new();
    let known = [
        (Agent::ClaudeCode, &folders.claude),
        (Agent::Codex, &folders.codex),
        (Agent::Pi, &folders.pi),
    ];

    for (agent, folder) in known
        .into_iter()
        .flat_map(|(agent, folders)| folders.iter().map(move |folder| (agent, folder)))
    {
        let Some(root) = found.root(folder) else {
            continue;
        };

        if roots.contains(&root) {
            continue;
        }

        let search = Search {
            agent,
            ending: ".jsonl",
            root: &root,
            stop,
        };

        search.walk(&root, 0, &mut found)?;
        roots.push(root);
    }

    places::find(folders, &mut found, stop)?;
    found.files.sort_by_key(|file| Reverse(file.size));

    let over = found.files.len().saturating_sub(limit);

    found.files.truncate(limit);
    found.unread += over as u64;

    Ok(found)
}

impl Found {
    /// The real path of a known folder, if it is there. It may be a link itself (a home folder kept in a repository of settings). Nothing below it may.
    pub(super) fn root(&mut self, folder: &Path) -> Option<PathBuf> {
        std::fs::canonicalize(folder)
            .inspect_err(|error| {
                self.unread += u64::from(error.kind() != io::ErrorKind::NotFound);
            })
            .ok()
    }

    /// What lies in `folder`, below the real path `root`. What of it could not be listed is counted.
    pub(super) fn list(&mut self, root: &Path, folder: &Path) -> Vec<(String, &'static str, u64)> {
        /// Far more than any agent puts in one folder.
        const MAX_ENTRIES: usize = 200_000;

        let listed = crate::fs::dir_entries(&[root.to_owned()], folder, MAX_ENTRIES);

        self.unread += u64::from(!matches!(listed, Ok((_, false))));
        listed.map_or(Vec::new(), |(entries, _)| entries)
    }
}

/// The search of one known folder.
pub(super) struct Search<'a> {
    pub(super) agent: Agent,
    /// How the names of the logs end.
    pub(super) ending: &'static str,
    /// The real path of the known folder.
    pub(super) root: &'a Path,
    pub(super) stop: &'a Stop<'a>,
}

impl Search<'_> {
    /// Notes the logs in `folder`, which lies `depth` folders below the known one.
    pub(super) fn walk(
        &self,
        folder: &Path,
        depth: usize,
        found: &mut Found,
    ) -> Result<(), Stopped> {
        self.stop.check()?;

        let entries = found.list(self.root, folder);

        for (name, kind, size) in &entries {
            let path = folder.join(name);

            if self.agent == Agent::Pi && name == pi::DEBUG_COPIES {
                continue;
            }

            match *kind {
                "dir" if depth == MAX_DEPTH => found.unread += 1,
                "dir" => self.walk(&path, depth + 1, found)?,
                "file" => {
                    let plain = name.strip_suffix(".zst");

                    // The agent wrote both while it packed one: the plain one says the same.
                    if plain.is_some_and(|plain| {
                        entries
                            .iter()
                            .any(|(other, kind, _)| other == plain && *kind == "file")
                    }) {
                        continue;
                    }

                    if plain.unwrap_or(name).ends_with(self.ending) {
                        found.files.push(LogFile {
                            agent: self.agent,
                            compressed: plain.is_some(),
                            path,
                            root: self.root.to_owned(),
                            size: *size,
                        });
                    }
                }
                "symlink" if self.may_hide_logs(&path, name) => found.unread += 1,
                // It could not be looked at (no permission, a read error).
                "unknown" => found.unread += 1,
                _ => {}
            }
        }

        Ok(())
    }

    /// Whether a link, which is never followed, could lead to logs that are not read otherwise: to a folder, or by a log's name, and not
    /// into the known folder, whose files are all read.
    pub(super) fn may_hide_logs(&self, link: &Path, name: &str) -> bool {
        let named = name
            .strip_suffix(".zst")
            .unwrap_or(name)
            .ends_with(self.ending);

        match std::fs::canonicalize(link) {
            Ok(real) => (named || real.is_dir()) && !real.starts_with(self.root),
            Err(_) => named,
        }
    }
}

/// When a file last changed by the system's own record, in milliseconds since 1970; `None` where that is not known.
pub(super) type ChangedAt<'a> = &'a (dyn Fn(&LogFile, &File) -> Option<i64> + Sync);

pub(super) enum Opened {
    Lines(Lines),
    /// Nothing in it is from `oldest` or later.
    Old,
    Unread,
}

/// Whether the system may note a change of a file only when the program that writes to it closes it. Windows does.
pub(super) const IS_NOTED_LATE: bool = cfg!(windows);

/// Whether a file that last changed at `at` can hold nothing from `oldest` or later. A day is left for a clock that was set back, and a week where a change is noted late:
/// an agent may have had its log open for days, and written to it since.
pub(super) fn is_before(at: i64, oldest: i64, is_noted_late: bool) -> bool {
    let left = if is_noted_late { 7 * DAY } else { DAY };

    at < oldest.saturating_sub(left)
}

/// Opens a log file to read, unless nothing in it can be from `oldest` (milliseconds since 1970) or later.
pub(super) fn open(file: &LogFile, oldest: i64, limits: &Limits, changed_at: ChangedAt) -> Opened {
    let Ok(handle) = crate::fs::open_shared(std::slice::from_ref(&file.root), &file.path) else {
        return Opened::Unread;
    };
    let Ok(metadata) = handle.metadata() else {
        return Opened::Unread;
    };

    if !metadata.is_file() {
        return Opened::Unread;
    }

    // A line is written after the time it names. The time a file last *changed* is set by the system at every write, and also when
    // the file is copied, restored or given another date, so unlike the date a person sees it is never before its newest line, but for
    // what `is_before` leaves room for.
    if changed_at(file, &handle).is_some_and(|at| is_before(at, oldest, IS_NOTED_LATE)) {
        return Opened::Old;
    }

    if file.compressed || metadata.len() > limits.file_bytes {
        return Opened::Unread;
    }

    Opened::Lines(Lines {
        line: Vec::new(),
        max: limits.line_bytes,
        reader: BufReader::with_capacity(CHUNK, handle).take(limits.file_bytes),
    })
}

/// [`ChangedAt`] as the system says it: every change counts, also one of the name or of the date a person sees.
#[cfg(unix)]
pub(super) fn changed_at(_: &LogFile, file: &File) -> Option<i64> {
    use std::os::unix::fs::MetadataExt;

    file.metadata().ok()?.ctime().checked_mul(SECOND)
}

#[cfg(windows)]
pub(super) fn changed_at(_: &LogFile, file: &File) -> Option<i64> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO,
    };

    /// Between 1601, where Windows begins, and 1970.
    const EPOCH_SECONDS: i64 = 11_644_473_600;

    // SAFETY: an all-zero value is a valid out-parameter.
    let mut info: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
    // SAFETY: the handle is open and `info` is a `FILE_BASIC_INFO` of the size passed.
    let read = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileBasicInfo,
            std::ptr::from_mut(&mut info).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        )
    };

    // A volume that keeps no such time (FAT) says zero. Otherwise it is in units of 100 nanoseconds.
    (read != 0 && info.ChangeTime > 0).then(|| info.ChangeTime / 10_000 - EPOCH_SECONDS * SECOND)
}

/// The lines of a file, one at a time in one buffer.
pub(super) struct Lines {
    line: Vec<u8>,
    max: usize,
    reader: Take<BufReader<File>>,
}

enum Next<'a> {
    Line {
        bytes: &'a [u8],
        /// The agent may still be writing the last line of a file, which has no line break yet.
        ended: bool,
    },
    /// A line over the limit that holds the text asked for.
    TooLong,
    End,
    /// The rest of the file could not be read, or is over the limit.
    Failed,
}

/// A line that holds usage and cannot be read.
pub(super) struct Broken;

/// What of a file was not read.
#[derive(Default)]
pub(super) struct Unread {
    /// Lines that hold usage.
    pub(super) lines: u64,
    /// Whether the reading ended before the file did.
    pub(super) rest: bool,
}

impl Lines {
    /// The whole file, if it is within the limit of a line: for one that is a single record.
    pub(super) fn whole(&mut self, stop: &Stop) -> Result<Option<&[u8]>, Stopped> {
        stop.check()?;
        self.line.clear();

        let read = (&mut self.reader)
            .take(self.max as u64 + 1)
            .read_to_end(&mut self.line);

        Ok((read.is_ok() && self.line.len() <= self.max).then_some(&self.line))
    }

    /// Gives `take` every line that holds one of `wanted`.
    pub(super) fn each(
        &mut self,
        wanted: &[memmem::Finder],
        stop: &Stop,
        mut take: impl FnMut(&[u8]) -> Result<(), Broken>,
    ) -> Result<Unread, Stopped> {
        let mut unread = Unread::default();

        loop {
            match self.next(wanted, stop)? {
                Next::Line { bytes, ended } => {
                    if take(bytes).is_err() {
                        unread.lines += u64::from(ended);
                    }
                }
                Next::TooLong => unread.lines += 1,
                Next::End => return Ok(unread),
                Next::Failed => {
                    unread.rest = true;

                    return Ok(unread);
                }
            }
        }
    }

    /// The next line that holds one of `wanted`. The others are not looked at any further.
    fn next(&mut self, wanted: &[memmem::Finder], stop: &Stop) -> Result<Next<'_>, Stopped> {
        let holds = |bytes: &[u8]| wanted.iter().any(|text| text.find(bytes).is_some());

        loop {
            stop.check()?;
            self.line.clear();

            match self.fill() {
                Err(_) => return Ok(Next::Failed),
                Ok(0) if self.is_cut() => return Ok(Next::Failed),
                Ok(0) => return Ok(Next::End),
                Ok(_) => {}
            }

            let ended = self.line.ends_with(b"\n");

            if ended || self.line.len() <= self.max {
                if holds(&self.line) {
                    return Ok(Next::Line {
                        bytes: &self.line,
                        ended,
                    });
                }

                continue;
            }

            // Too long: look through it piece by piece and keep none of it.
            let mut held = holds(&self.line);

            while !self.line.ends_with(b"\n") {
                /// The end of a piece, which may hold the first half of a wanted text.
                const OVERLAP: usize = 64;

                stop.check()?;
                self.line.drain(..self.line.len().saturating_sub(OVERLAP));

                match self.fill() {
                    Err(_) => return Ok(Next::Failed),
                    Ok(0) => break,
                    Ok(_) => held = held || holds(&self.line),
                }
            }

            self.line.shrink_to(CHUNK);

            if held {
                return Ok(Next::TooLong);
            }
        }
    }

    /// Whether the file goes on after the limit, which it was not over when it was opened: the agent went on writing.
    fn is_cut(&mut self) -> bool {
        self.reader.limit() == 0
            && self
                .reader
                .get_mut()
                .fill_buf()
                .map_or(true, |more| !more.is_empty())
    }

    /// Adds to the line up to its break, or up to the limit.
    fn fill(&mut self) -> io::Result<usize> {
        (&mut self.reader)
            .take(self.max as u64 + 1)
            .read_until(b'\n', &mut self.line)
    }
}
