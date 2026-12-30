//! What Claude Code, Codex, Pi and OpenCode used on this computer, counted from the logs they keep themselves.
//!
//! [`read`] opens the log files (for OpenCode a database) in the agents' own folders, read-only, and gives rows of numbers by day, agent, model and
//! origin. **Nothing else leaves this module**: no text, path, file name, folder, session id or message id, also not in an
//! error (a file or a line that could not be read is counted, never named). A model is named only by the price list
//! ([`Usage::rows`]).
//!
//! The counting rules are in `src/token_usage/AGENTS.md`, the reasons in `docs/agents/agent-usage.md`.

mod claude;
mod clock;
mod codex;
mod merge;
mod opencode;
mod pi;
mod prices;
mod quiet;
mod source;
#[cfg(test)]
mod tests;
mod walk;
mod window;
pub(crate) mod wire;

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub use merge::{Agent, Origin, Row, Tokens};
pub use prices::Prices;
pub use quiet::give_way;
pub use source::Source;
pub use walk::Folders;
pub use window::{read_window, Window, WindowRequest};

use clock::Clock;
use merge::{Answer, Id};
use walk::{ChangedAt, LogFile, Opened, Unread};

/// Two readers keep a disk busy and leave the rest of the computer alone.
const THREADS: usize = 2;

/// One day of the person's calendar: from `from` (included) to `to` (not included), in milliseconds since 1970. The caller
/// cuts the days, because it knows the time zone and when its clocks change.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Day {
    pub from: i64,
    pub to: i64,
    /// Its name in the rows, `2026-12-30`.
    pub key: String,
}

/// What to read, and how the answers are told apart and priced.
pub struct Request<'a> {
    pub folders: &'a Folders,
    /// The days to give rows for, oldest first. An answer outside them is in no row.
    pub days: &'a [Day],
    /// The agents' own ids of the sessions Neore started. The sub-agents of those are found from the logs.
    pub neore_sessions: &'a HashSet<String>,
    /// Also decides which models are named: with an empty list every row is of `other` or `unknown`.
    pub prices: &'a Prices,
    pub limits: Limits,
    /// Set it from any thread to end the reading.
    pub cancel: &'a AtomicBool,
}

/// How much is read at most. What is over a limit is counted as unread; only the time ends the reading.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub files: usize,
    pub file_bytes: u64,
    pub line_bytes: usize,
    pub time: Duration,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits {
            files: 50_000,
            file_bytes: 4 << 30,
            line_bytes: 8 << 20,
            time: Duration::from_secs(300),
        }
    }
}

/// What was counted, and what was not.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Usage {
    /// Sorted by day, agent, model and origin. The model is the price list's own id. A name the list does not know may be an
    /// address, a file or a customer's own model, so it stays here and the row is of `other`; `unknown` where the log names none.
    pub rows: Vec<Row>,
    /// Files and folders that could not be read, or only in part. With any of them the rows are a floor.
    pub unread_files: u64,
    /// The databases among them. One holds most of what there is, so with any of them the rows are no floor to tell of: they would replace right numbers.
    pub unread_databases: u64,
    /// The compressed ones among them: Codex packs old sessions (`.jsonl.zst`) and this reader cannot unpack them.
    pub compressed_files: u64,
    /// Lines that hold usage and could not be read.
    pub unread_lines: u64,
    /// Codex sessions made from another one whose log is gone. What they repeat of it cannot be told from their own requests,
    /// so it is counted, and the rows may be too high by it. Only sessions with such a request on the days asked for.
    pub forks_without_parent: u64,
}

/// Why there is no answer. A part of a reading is not given: it would replace right numbers with lower ones.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stopped {
    Cancelled,
    OutOfTime,
    /// An agent went on writing to its database, so that it was never seen whole.
    Busy,
}

/// Counts what the agents' logs hold for `request.days`. It blocks, so call it from a thread of its own.
pub fn read(request: &Request) -> Result<Usage, Stopped> {
    read_at(request, now(), &walk::changed_at)
}

/// In milliseconds since 1970.
fn now() -> i64 {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis());

    i64::try_from(now).unwrap_or(i64::MAX)
}

/// [`read`] with what it asks the system for: the time now, and when a file last changed.
fn read_at(request: &Request, now: i64, changed_at: ChangedAt) -> Result<Usage, Stopped> {
    let Counted { answers, usage, .. } = count(request, now, changed_at)?;

    Ok(Usage {
        rows: merge::rows(answers.into_iter(), request.days, request.prices),
        ..usage
    })
}

/// What the logs hold for some days, before it is added up.
#[derive(Default)]
struct Counted {
    /// Every answer once, also some from outside the days.
    answers: Vec<Answer>,
    /// When the five hours of Codex' plan that go on now end, by its own logs.
    codex_window_end: Option<i64>,
    /// Without its rows.
    usage: Usage,
}

fn count(request: &Request, now: i64, changed_at: ChangedAt) -> Result<Counted, Stopped> {
    let Some((first, last)) = request.days.first().zip(request.days.last()) else {
        return Ok(Counted::default());
    };
    let stop = Stop {
        cancel: request.cancel,
        until: Instant::now().checked_add(request.limits.time),
    };
    let context = Context {
        changed_at,
        clock: Clock::new(now, last.to),
        limits: request.limits,
        neore: request
            .neore_sessions
            .iter()
            .map(|id| merge::id(&[id.as_bytes()]))
            .collect(),
        prices: request.prices,
        stop: &stop,
    };
    let found = walk::find(request.folders, request.limits.files, &stop)?;
    let mut seen = context.scan(&found.files, first.from)?;

    // A session made from another one repeats it, and is Neore's with it when an agent made it. The other one may be older than the
    // days asked for, and so may the one that one was made from.
    loop {
        let parents = codex::missing_parents(&seen.codex, &mut seen.skipped);

        if parents.is_empty() {
            break;
        }

        seen.add(context.scan(&parents, i64::MIN)?);
    }

    for database in &found.databases {
        context.database(database, (first.from, last.to), &mut seen)?;
    }

    let (codex, forks_without_parent) =
        codex::settle(&seen.codex, first.from..last.to, &context.neore);
    let codex_window_end = codex::window_end(&seen.codex, now);
    let mut answers = seen.claude.settle();

    answers.extend(codex);
    answers.extend(pi::settle(&seen.pi, &context.neore));

    let unread_lines = seen.unread_lines + seen.opencode.unread();
    let unread_databases = found.unread_databases + seen.unread_databases;

    answers.extend(seen.opencode.settle(&context.neore));

    Ok(Counted {
        answers,
        codex_window_end,
        usage: Usage {
            rows: Vec::new(),
            unread_files: found.unread + seen.unread_files + unread_databases,
            unread_databases,
            compressed_files: seen.compressed_files,
            unread_lines,
            forks_without_parent,
        },
    })
}

/// Whether the reading goes on.
struct Stop<'a> {
    cancel: &'a AtomicBool,
    /// `None`: later than the clock can say.
    until: Option<Instant>,
}

impl Stop<'_> {
    fn check(&self) -> Result<(), Stopped> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(Stopped::Cancelled);
        }

        match self.until {
            Some(until) if Instant::now() >= until => Err(Stopped::OutOfTime),
            _ => Ok(()),
        }
    }
}

/// What every file is read with.
struct Context<'a> {
    changed_at: ChangedAt<'a>,
    clock: Clock,
    limits: Limits,
    neore: HashSet<Id>,
    prices: &'a Prices,
    stop: &'a Stop<'a>,
}

/// What a thread has read so far.
#[derive(Default)]
struct Seen {
    claude: claude::Claude,
    codex: Vec<codex::Session>,
    pi: Vec<pi::Session>,
    opencode: opencode::Found,
    /// Older than the days asked for.
    skipped: Vec<LogFile>,
    /// Without the databases.
    unread_files: u64,
    unread_databases: u64,
    compressed_files: u64,
    unread_lines: u64,
}

impl Seen {
    fn add(&mut self, other: Seen) {
        self.claude.add(other.claude);
        self.codex.extend(other.codex);
        self.pi.extend(other.pi);
        self.opencode.add(other.opencode);
        self.skipped.extend(other.skipped);
        self.unread_files += other.unread_files;
        self.unread_databases += other.unread_databases;
        self.compressed_files += other.compressed_files;
        self.unread_lines += other.unread_lines;
    }
}

impl Context<'_> {
    /// Reads those of `files` that can hold a line from `oldest` or later, each by one of [`THREADS`] threads.
    fn scan(&self, files: &[LogFile], oldest: i64) -> Result<Seen, Stopped> {
        let next = AtomicUsize::new(0);
        let work = || {
            let mut seen = Seen::default();

            while let Some(file) = files.get(next.fetch_add(1, Ordering::Relaxed)) {
                self.file(file, oldest, &mut seen)?;
            }

            Ok(seen)
        };

        std::thread::scope(|scope| {
            let threads: Vec<_> = (1..THREADS.min(files.len()))
                .map(|_| {
                    scope.spawn(|| {
                        give_way();
                        work()
                    })
                })
                .collect();
            let mut seen = work()?;

            for thread in threads {
                match thread.join() {
                    Ok(other) => seen.add(other?),
                    Err(panic) => std::panic::resume_unwind(panic),
                }
            }

            Ok(seen)
        })
    }

    fn file(&self, file: &LogFile, oldest: i64, seen: &mut Seen) -> Result<(), Stopped> {
        self.stop.check()?;

        // A session names the one it is a sub-agent of, which may go on while its own file stays as it was.
        let oldest = if file.agent == Agent::OpenCode && opencode::is_of_session(file) {
            i64::MIN
        } else {
            oldest
        };
        let mut lines = match walk::open(file, oldest, &self.limits, self.changed_at) {
            Opened::Lines(lines) => lines,
            Opened::Old => {
                seen.skipped.push(file.clone());

                return Ok(());
            }
            Opened::Unread => {
                seen.unread_files += 1;
                seen.compressed_files += u64::from(file.compressed);

                return Ok(());
            }
        };
        let Unread { lines, rest } = match file.agent {
            Agent::ClaudeCode => seen.claude.read(&mut lines, self)?,
            Agent::Codex => {
                let (session, unread) = codex::read(&mut lines, self)?;

                seen.codex.push(session);
                unread
            }
            Agent::Pi => {
                let (session, unread) = pi::read(file, &mut lines, self)?;

                seen.pi.push(session);
                unread
            }
            Agent::OpenCode => Unread {
                lines: 0,
                rest: !opencode::read_file(file, &mut lines, self, &mut seen.opencode)?,
            },
        };

        seen.unread_lines += lines;
        seen.unread_files += u64::from(rest);

        Ok(())
    }
    fn database(&self, file: &LogFile, days: (i64, i64), seen: &mut Seen) -> Result<(), Stopped> {
        match opencode::read_database(file, days, self)? {
            opencode::Read::Done(found) => seen.opencode.add(found),
            opencode::Read::Old => {}
            opencode::Read::Unreadable => seen.unread_databases += 1,
        }

        Ok(())
    }
}
