//! What OpenCode keeps: a database of its sessions, and before it a JSON file for each message.
//!
//! The form is that of OpenCode's own source (github.com/anomalyco/opencode), version 2.7.0: `core/src/session/sql.ts` and `core/src/event/sql.ts` (the tables),
//! `schema/src/session-message.ts` (what a message holds), `core/src/session/usage.ts` (what the counts hold), `core/src/session/projector.ts` (what a fork
//! copies), `core/src/session/stats.ts` (what it counts itself) and `core/src/database/v1-migration.bun.ts` (what became of older sessions). For those, versions 1.1.29 to 1.19.6:
//! `opencode/src/session/session.ts#getUsage`, `opencode/src/storage/`.

mod database;
mod snapshot;

use std::collections::hash_map::Entry as Slot;
use std::collections::{HashMap, HashSet};

use serde::Deserialize;

use self::snapshot::Failed;
use super::clock::Stamp;
use super::merge::{id, Agent, Answer, Id, Speed, Tokens};
use super::prices::Name;
use super::walk::{Lines, LogFile};
use super::{Context, Stopped};

/// The provider that runs Claude Code. Its answers are in Claude Code's own logs, whole; OpenCode keeps of the prompts only the last one of a turn.
const CLAUDE_CODE: &str = "claude-agent";

/// Where an answer was found. The same id may be in several, and the later one here says most.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Kept {
    Event,
    Compaction,
    SessionMessage,
    Message,
    File,
}

struct Session {
    /// The session whose sub-agent it is.
    parent: Option<Id>,
    /// The one a person made it from, whose messages it began with.
    forked_from: Option<Id>,
    made: i64,
}

struct Entry {
    /// Digest of its own id.
    own: Id,
    session: Id,
    /// Its time, model and counts as they are written: a copy has all of them, under another id.
    copied: Id,
    completed: Option<i64>,
    kept: Kept,
    model: Name,
    time: i64,
    tokens: Tokens,
}

/// What was read, of all databases and files.
#[derive(Default)]
pub(super) struct Found {
    sessions: HashMap<Id, Session>,
    answers: Vec<Entry>,
    /// Answers that could not be read.
    unread: u64,
}

impl Found {
    pub(super) fn add(&mut self, other: Found) {
        for (own, session) in other.sessions {
            self.sessions.entry(own).or_insert(session);
        }

        self.answers.extend(other.answers);
        self.unread += other.unread;
    }

    pub(super) fn unread(&self) -> u64 {
        self.unread
    }
}

/// A count as OpenCode writes it: a JSON number that may have a fraction, and below zero in old rows, which it takes for none itself.
#[derive(Clone, Copy, Deserialize)]
struct Count(f64);

impl Count {
    fn whole(self) -> u64 {
        self.0.max(0.0).round() as u64
    }
}

/// What a message says, in the order the queries ask for it.
#[derive(Deserialize)]
struct Fields(
    /// The provider.
    Option<String>,
    /// The model.
    Option<String>,
    /// When it was complete.
    Option<i64>,
    /// How it ended. Without it the answer was cut off, or goes on.
    Option<String>,
    /// Input without the cache.
    Option<Count>,
    /// Output.
    Option<Count>,
    /// Reasoning.
    Option<Count>,
    /// Read from the cache.
    Option<Count>,
    /// Written to it.
    Option<Count>,
    /// All of them, as the provider counted; version 1.2 and later, and lost when a session was carried over to version 2.
    Option<Count>,
);

impl Fields {
    /// `Ok(None)`: it used nothing, or is not OpenCode's to count.
    fn answer(
        self,
        own: Id,
        session: Id,
        time: i64,
        kept: Kept,
        context: &Context,
    ) -> Result<Option<Entry>, ()> {
        let Fields(
            provider,
            model,
            completed,
            finish,
            input,
            output,
            reasoning,
            read,
            written,
            total,
        ) = self;

        if provider.as_deref() == Some(CLAUDE_CODE) {
            return Ok(None);
        }

        let (Some(input), Some(output)) = (input, output) else {
            // One that ended has its counts, zeros if nothing else: without them this is a form that is not known here.
            return if finish.is_some() { Err(()) } else { Ok(None) };
        };
        let [input, output, reasoning, read, written] = [
            input,
            output,
            reasoning.unwrap_or(Count(0.0)),
            read.unwrap_or(Count(0.0)),
            written.unwrap_or(Count(0.0)),
        ]
        .map(Count::whole);
        let copied = id(&[
            &time.to_le_bytes(),
            provider.as_deref().unwrap_or_default().as_bytes(),
            model.as_deref().unwrap_or_default().as_bytes(),
            [input, output, reasoning, read, written]
                .map(u64::to_le_bytes)
                .as_flattened(),
        ]);
        let without_reasoning = [input, output, read, written]
            .into_iter()
            .fold(0, u64::saturating_add);
        // Until version 1.4 the output held the reasoning, since then it stands beside it. The total of the row tells which; before there was one, it held it.
        let is_held = match total {
            Some(total) => total.whole() <= without_reasoning,
            None => kept == Kept::File,
        };
        let tokens = Tokens {
            input,
            cache_read: read,
            cache_write_5m: written,
            cache_write_1h: 0,
            output: if is_held {
                output.max(reasoning)
            } else {
                output.saturating_add(reasoning)
            },
            thinking: reasoning,
        };

        if tokens.total() == 0 {
            return Ok(None);
        }

        let time = context
            .clock
            .instant(Some(&Stamp::Number(time)))
            .ok_or(())?;

        if !tokens.possible() {
            return Err(());
        }

        Ok(Some(Entry {
            own,
            session,
            copied,
            completed,
            kept,
            model: context.prices.name(model.as_deref()),
            time,
            tokens,
        }))
    }
}

/// How a database was read.
pub(super) enum Read {
    Done(Found),
    /// Nothing in it is from the days asked for.
    Old,
    Unreadable,
}

/// The answers of `days` in a database. [`Stopped::Busy`]: OpenCode wrote to it too often to see it whole.
pub(super) fn read_database(
    file: &LogFile,
    days: (i64, i64),
    context: &Context,
) -> Result<Read, Stopped> {
    match database::read(file, days, context) {
        Ok(Some(found)) => Ok(Read::Done(found)),
        Ok(None) => Ok(Read::Old),
        Err(Failed::Unreadable) => Ok(Read::Unreadable),
        Err(Failed::Changed) => Err(Stopped::Busy),
        Err(Failed::Stopped(stopped)) => Err(stopped),
    }
}

/// The folder of the sessions among the JSON files: `storage/session/<project>/<session>.json`.
const SESSIONS: &str = "session";

pub(super) fn is_of_session(file: &LogFile) -> bool {
    file.folders().nth(1) == Some(SESSIONS)
}

/// A JSON file of the versions before 1.2: a session, or a message in `storage/message/<session>/<message>.json`. The ids are the names, as OpenCode takes them.
/// `false`: it could not be read.
pub(super) fn read_file(
    file: &LogFile,
    lines: &mut Lines,
    context: &Context,
    found: &mut Found,
) -> Result<bool, Stopped> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SessionFile {
        #[serde(rename = "parentID")]
        parent: Option<String>,
        time: Option<Times>,
    }

    #[derive(Deserialize)]
    struct MessageFile {
        role: Option<String>,
        #[serde(rename = "providerID")]
        provider: Option<String>,
        #[serde(rename = "modelID")]
        model: Option<String>,
        finish: Option<String>,
        time: Option<Times>,
        tokens: Option<Counts>,
    }

    #[derive(Deserialize)]
    struct Times {
        created: Option<i64>,
        completed: Option<i64>,
    }

    #[derive(Deserialize)]
    struct Counts {
        input: Option<Count>,
        output: Option<Count>,
        reasoning: Option<Count>,
        cache: Option<Cached>,
    }

    #[derive(Deserialize)]
    struct Cached {
        read: Option<Count>,
        write: Option<Count>,
    }

    let Some(text) = lines.whole(context.stop)? else {
        return Ok(false);
    };
    let Some(own) = file
        .path
        .file_stem()
        .and_then(|name| name.to_str())
        .map(|name| id(&[name.as_bytes()]))
    else {
        return Ok(false);
    };

    if is_of_session(file) {
        let Ok(session) = serde_json::from_slice::<SessionFile>(text) else {
            return Ok(false);
        };

        found.sessions.entry(own).or_insert(Session {
            parent: session.parent.map(|parent| id(&[parent.as_bytes()])),
            forked_from: None,
            made: session
                .time
                .and_then(|time| time.created)
                .unwrap_or(i64::MIN),
        });

        return Ok(true);
    }

    let (Ok(message), Some(session)) = (
        serde_json::from_slice::<MessageFile>(text),
        file.folders().last(),
    ) else {
        return Ok(false);
    };

    if message.role.as_deref() != Some("assistant") {
        return Ok(true);
    }

    let Some(created) = message.time.as_ref().and_then(|time| time.created) else {
        return Ok(false);
    };
    let counts = message.tokens.unwrap_or(Counts {
        input: None,
        output: None,
        reasoning: None,
        cache: None,
    });
    let cache = counts.cache.unwrap_or(Cached {
        read: None,
        write: None,
    });
    let fields = Fields(
        message.provider,
        message.model,
        message.time.and_then(|time| time.completed),
        message.finish,
        counts.input,
        counts.output,
        counts.reasoning,
        cache.read,
        cache.write,
        None,
    );

    match fields.answer(own, id(&[session.as_bytes()]), created, Kept::File, context) {
        Ok(answer) => found.answers.extend(answer),
        Err(()) => return Ok(false),
    }

    Ok(true)
}

impl Found {
    /// Whether a session is Neore's: Neore started it, or it is of a sub-agent of one that is, at any depth.
    fn is_neores(&self, session: Id, started: &HashSet<Id>) -> bool {
        self.up(session, |session| session.parent)
            .any(|session| started.contains(&session))
    }

    /// The session an answer in a forked one was given in, as far up as the forks are there: what is older than a fork was copied into it.
    fn maker(&self, entry: &Entry) -> Id {
        self.up(entry.session, |session| {
            session.forked_from.filter(|_| entry.time < session.made)
        })
        .last()
        .unwrap_or(entry.session)
    }

    /// `session` and the ones `next` leads to.
    fn up<'a>(
        &'a self,
        session: Id,
        next: impl Fn(&Session) -> Option<Id> + 'a,
    ) -> impl Iterator<Item = Id> + 'a {
        /// A circle would have no end, and no person has so many in a line.
        const MOST: usize = 1_000;

        std::iter::successors(Some(session), move |session| {
            next(self.sessions.get(session)?)
        })
        .take(MOST)
    }

    fn is_fork(&self, session: Id) -> bool {
        self.sessions
            .get(&session)
            .is_some_and(|session| session.forked_from.is_some())
    }

    /// Every answer once: a session may be in a file, in the old tables and in the new ones, and a fork begins with copies.
    pub(super) fn settle(mut self, started: &HashSet<Id>) -> Vec<Answer> {
        let mut by_id: HashMap<Id, Entry> = HashMap::new();

        for entry in std::mem::take(&mut self.answers) {
            match by_id.entry(entry.own) {
                Slot::Occupied(mut known) => {
                    let rank = |entry: &Entry| (entry.kept, entry.tokens.total());

                    if rank(&entry) > rank(known.get()) {
                        known.insert(entry);
                    }
                }
                Slot::Vacant(free) => {
                    free.insert(entry);
                }
            }
        }

        let mut alike: HashMap<Id, Vec<Entry>> = HashMap::new();

        for entry in by_id.into_values() {
            alike.entry(entry.copied).or_default().push(entry);
        }

        alike
            .into_values()
            .flat_map(|entries| self.originals(entries, started))
            .collect()
    }

    /// The answers behind entries of the same time, model and counts. Two in one session are two answers, and in another session they are copies.
    fn originals(&self, entries: Vec<Entry>, started: &HashSet<Id>) -> Vec<Answer> {
        // Version 2 says which session is a fork, and that is proof enough.
        let (forked, own): (Vec<_>, Vec<_>) = entries
            .into_iter()
            .partition(|entry| self.is_fork(entry.session));

        if own.is_empty() {
            return self.originals_of_forks(forked, started);
        }

        // Version 1 does not say it. There only an answer that also ended at the same millisecond is a copy.
        let mut by_end: HashMap<Option<i64>, Vec<Entry>> = HashMap::new();

        for entry in own {
            by_end.entry(entry.completed).or_default().push(entry);
        }

        by_end
            .into_iter()
            .flat_map(|(completed, mut entries)| {
                let made = |entry: &Entry| {
                    let made = self.sessions.get(&entry.session);

                    (made.map_or(i64::MAX, |session| session.made), entry.session)
                };

                if let Some((_, first)) = entries.iter().map(made).min() {
                    entries.retain(|entry| completed.is_none() || entry.session == first);
                }

                entries
            })
            .map(|entry| {
                let neore = self.is_neores(entry.session, started);
                let own = entry.own;

                answer(entry, own, neore)
            })
            .collect()
    }

    /// The session they were first given in is gone, or is a fork itself. They are still one session's.
    fn originals_of_forks(&self, entries: Vec<Entry>, started: &HashSet<Id>) -> Vec<Answer> {
        let neore = entries
            .iter()
            .any(|entry| self.is_neores(self.maker(entry), started));
        let Some((_, kept)) = entries
            .iter()
            .map(|entry| (self.maker(entry) != entry.session, entry.session))
            .min()
        else {
            return Vec::new();
        };

        entries
            .into_iter()
            .filter(|entry| entry.session == kept)
            .map(|entry| {
                let maker = self.maker(&entry);
                // A copy's own id is another in each fork. No time goes into it: see `Answer::id`.
                let own = if maker == entry.session {
                    entry.own
                } else {
                    id(&[&maker, entry.tokens.bytes().as_flattened()])
                };

                answer(entry, own, neore)
            })
            .collect()
    }
}

fn answer(entry: Entry, id: Id, neore: bool) -> Answer {
    Answer {
        agent: Agent::OpenCode,
        id,
        model: entry.model,
        neore,
        speed: Speed::Standard,
        time: entry.time,
        tokens: entry.tokens,
    }
}
