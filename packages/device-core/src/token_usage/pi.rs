//! Pi's logs: one file per session, a tree of entries with ids. Those that asked a model carry a `usage` of their own.
//!
//! The form is that of Pi's own source, version 1.12.0 (github.com/earendil-works/pi): `coding-agent/src/core/session-manager.ts` (header, entries,
//! forks), `coding-agent/src/core/usage-totals.ts` (which entries count), `ai/src/types.ts#Usage` (what the counts hold).

use std::cmp::Ordering;
use std::collections::hash_map::Entry as Slot;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use memchr::memmem::Finder;
use serde::Deserialize;

use super::clock::Stamp;
use super::merge::{id, Agent, Answer, Id, Speed, Tokens};
use super::prices::Name;
use super::walk::{Broken, Lines, LogFile, Unread};
use super::{Context, Stopped};

/// Copies of what sub-agents did, kept for debugging. Their sessions lie beside it.
pub(super) const DEBUG_COPIES: &str = "subagent-artifacts";

/// The lines that matter hold one of these.
const WANTED: [&str; 2] = [r#""usage""#, r#""session""#];

/// The fields of every kind of line that matters; the kinds share no name with another meaning.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    id: Option<String>,
    timestamp: Option<Stamp>,
    /// `session`: the path of the session it was made from. Only its last name is looked at; it is never opened.
    parent_session: Option<String>,
    message: Option<Message>,
    /// `usage`, a request beside the conversation: what it was for.
    #[serde(rename = "kind")]
    purpose: Option<String>,
    /// For a sub-agent: its name and the id of its run.
    note: Option<String>,
    model: Option<String>,
    /// `usage`, `compaction` and `branch_summary`
    usage: Option<Counts>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    role: Option<String>,
    tool_name: Option<String>,
    model: Option<String>,
    /// The model that answered, where the provider named it.
    response_model: Option<String>,
    usage: Option<Counts>,
}

/// The input is without the cached tokens. `cache_write1h` is a part of `cache_write`, and `reasoning` one of `output`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    #[serde(rename = "cacheWrite1h")]
    cache_write_1h: Option<u64>,
    reasoning: Option<u64>,
}

impl Counts {
    fn tokens(&self) -> Tokens {
        let output = self.output.unwrap_or(0);
        let written = self.cache_write.unwrap_or(0);
        let hour = self.cache_write_1h.unwrap_or(0).min(written);

        Tokens {
            input: self.input.unwrap_or(0),
            cache_read: self.cache_read.unwrap_or(0),
            cache_write_5m: written - hour,
            cache_write_1h: hour,
            output,
            thinking: self.reasoning.unwrap_or(0).min(output),
        }
    }
}

struct Entry {
    /// Its id, time, model and counts: a copy has all of them.
    key: Id,
    /// Digest of the entry's own id, or of its counts without one.
    own: Id,
    model: Name,
    /// It repeats what a sub-agent used, whose session may be there as well.
    of_sub_agent: bool,
    /// Digest of the id of that sub-agent's run, where the entry has it.
    run: Option<Id>,
    time: i64,
    tokens: Tokens,
}

/// What the lines of one file say.
pub(super) struct Session {
    path: PathBuf,
    /// Digests of the ids in the names of the folders it lies in: a sub-agent's session lies in a folder named after its parent's file.
    parents: Vec<Id>,
    /// Digests of the whole names: one of a sub-agent's is the id of its run, wherever the person keeps those sessions.
    folders: Vec<Id>,
    /// Digest of the session's id; `None` until the header was read. A file without one is no session.
    id: Option<Id>,
    /// When the session was made. What is older was copied into it.
    made: i64,
    /// Digest of the id in the name of the file it was made from.
    parent: Option<Id>,
    entries: Vec<Entry>,
}

pub(super) fn read(
    file: &LogFile,
    lines: &mut Lines,
    context: &Context,
) -> Result<(Session, Unread), Stopped> {
    let mut session = Session {
        path: file.path.clone(),
        parents: file.folders().filter_map(session_in).collect(),
        folders: file.folders().map(|name| id(&[name.as_bytes()])).collect(),
        id: None,
        made: i64::MIN,
        parent: None,
        entries: Vec::new(),
    };
    let unread = lines.each(&WANTED.map(Finder::new), context.stop, |bytes| {
        session.take(bytes, context)
    })?;

    Ok((session, unread))
}

/// Digest of the session's id in the name Pi gives a file, `<time>_<id>`.
fn session_in(name: &str) -> Option<Id> {
    let (_, session) = name.split_once('_')?;

    Some(id(&[session.as_bytes()]))
}

impl Session {
    fn take(&mut self, bytes: &[u8], context: &Context) -> Result<(), Broken> {
        let line: Line = match serde_json::from_slice(bytes) {
            Ok(line) => line,
            Err(_) if not_usage(bytes) => return Ok(()),
            Err(_) => return Err(Broken),
        };
        let time = context.clock.instant(line.timestamp.as_ref());
        let (model, usage, of_sub_agent) = match (line.kind.as_deref(), line.message) {
            (Some("session"), _) => {
                if let (None, Some(own)) = (self.id, line.id) {
                    self.id = Some(id(&[own.as_bytes()]));
                    self.made = time.unwrap_or(i64::MIN);
                    self.parent = line.parent_session.as_deref().and_then(|path| {
                        let name = path.rsplit(['/', '\\']).next()?;

                        session_in(name.strip_suffix(".jsonl")?)
                    });
                }

                return Ok(());
            }
            (Some("message"), Some(message)) => match message.role.as_deref() {
                Some("assistant") => (
                    message
                        .response_model
                        .filter(|model| !model.is_empty())
                        .or(message.model),
                    message.usage,
                    false,
                ),
                Some("toolResult") => (
                    None,
                    message.usage,
                    message
                        .tool_name
                        .is_some_and(|tool| tool.starts_with("subagent")),
                ),
                _ => return Ok(()),
            },
            (Some("usage"), _) => (
                line.model,
                line.usage,
                line.purpose.as_deref() == Some("subagent"),
            ),
            (Some("compaction" | "branch_summary"), _) => (None, line.usage, false),
            _ => return Ok(()),
        };
        let Some(tokens) = usage
            .map(|usage| usage.tokens())
            .filter(|tokens| tokens.total() > 0)
        else {
            return Ok(());
        };
        let time = time.ok_or(Broken)?;

        if self.id.is_none() || !tokens.possible() {
            return Err(Broken);
        }

        let run = line
            .note
            .as_deref()
            .filter(|_| of_sub_agent)
            .and_then(|note| note.rsplit_once(' '))
            .map(|(_, run)| id(&[run.as_bytes()]));
        let counts = tokens.bytes();
        let entry = line.id.unwrap_or_default();
        let own = if entry.is_empty() {
            id(&[counts.as_flattened()])
        } else {
            id(&[entry.as_bytes()])
        };

        self.entries.push(Entry {
            key: id(&[
                &own,
                &time.to_le_bytes(),
                counts.as_flattened(),
                model.as_deref().unwrap_or_default().as_bytes(),
            ]),
            own,
            model: context.prices.name(model.as_deref()),
            of_sub_agent,
            run,
            time,
            tokens,
        });

        Ok(())
    }

    /// Whether the session is Neore's: Neore started it, or it is of a sub-agent of one that is. `runs` are the runs of those known so far.
    fn is_neores(&self, own: Id, started: &HashSet<Id>, runs: &HashSet<Id>) -> bool {
        started.contains(&own)
            || self.parents.iter().any(|id| started.contains(id))
            || self.folders.iter().any(|id| runs.contains(id))
    }

    /// The session an entry of this one was copied from, by the name of the file; `None` for one made here.
    fn copied_from(&self, entry: &Entry) -> Option<Id> {
        self.parent.filter(|_| entry.time < self.made)
    }
}

/// The runs of the sub-agents that sessions of Neore started, at any depth: one's session may start the next.
fn neores_runs(sessions: &[(Id, &Session)], started: &HashSet<Id>) -> HashSet<Id> {
    let mut runs = HashSet::new();

    loop {
        let before = runs.len();

        for (own, session) in sessions {
            let is_neores = session.is_neores(*own, started, &runs);

            runs.extend(session.entries.iter().filter_map(|entry| {
                entry.run.filter(|_| {
                    session
                        .copied_from(entry)
                        .map_or(is_neores, |maker| started.contains(&maker))
                })
            }));
        }

        if runs.len() == before {
            return runs;
        }
    }
}

/// Whether a line that could not be read is of a kind that holds no usage.
fn not_usage(bytes: &[u8]) -> bool {
    #[derive(Deserialize)]
    struct Kinds {
        #[serde(rename = "type")]
        kind: Option<String>,
        message: Option<Role>,
    }

    #[derive(Deserialize)]
    struct Role {
        role: Option<String>,
    }

    let Ok(Kinds { kind, message }) = serde_json::from_slice(bytes) else {
        return false;
    };

    match kind.as_deref() {
        Some("session" | "usage" | "compaction" | "branch_summary") => false,
        Some("message") => !matches!(
            message.and_then(|message| message.role).as_deref(),
            Some("assistant" | "toolResult")
        ),
        _ => true,
    }
}

/// Every request once. A fork begins with the entries of the session it was made from, unchanged, and a file may be there twice. The entry is that of
/// the session made first, as far as the files are there.
pub(super) fn settle(sessions: &[Session], started: &HashSet<Id>) -> Vec<Answer> {
    // A file without a header is no session, so it does not show that a sub-agent kept one either.
    let sessions: Vec<(Id, &Session)> = sessions
        .iter()
        .filter_map(|session| Some((session.id?, session)))
        .collect();
    let folders: HashSet<&Path> = sessions
        .iter()
        .flat_map(|(_, session)| session.path.ancestors().skip(1))
        .collect();
    let kept_runs: HashSet<Id> = sessions
        .iter()
        .flat_map(|(_, session)| session.folders.iter().copied())
        .collect();
    let neores_runs = neores_runs(&sessions, started);
    let mut answers: HashMap<Id, (i64, Answer)> = HashMap::new();
    // What a sub-agent used and its own session says too. A fork without sub-agents may hold a copy of it.
    let mut repeated: HashSet<Id> = HashSet::new();

    for (own, session) in sessions {
        let has_sub_agents = folders.contains(session.path.with_extension("").as_path());
        let is_neores = session.is_neores(own, started, &neores_runs);

        for entry in &session.entries {
            let has_kept_run = entry.run.is_some_and(|run| kept_runs.contains(&run));

            if has_kept_run || (entry.of_sub_agent && has_sub_agents) {
                repeated.insert(entry.key);
            }

            let (maker, neore) = session
                .copied_from(entry)
                .map_or((own, is_neores), |maker| (maker, started.contains(&maker)));
            let answer = Answer {
                agent: Agent::Pi,
                // An entry's id is short enough to be tried out, a session's is not.
                id: id(&[&maker, &entry.own]),
                model: entry.model.clone(),
                neore,
                speed: Speed::Standard,
                time: entry.time,
                tokens: entry.tokens,
            };

            match answers.entry(entry.key) {
                Slot::Occupied(mut known) => {
                    let (made, kept) = known.get_mut();

                    match (session.made, answer.id).cmp(&(*made, kept.id)) {
                        Ordering::Less => *known.get_mut() = (session.made, answer),
                        Ordering::Equal => kept.neore |= answer.neore,
                        Ordering::Greater => {}
                    }
                }
                Slot::Vacant(free) => {
                    free.insert((session.made, answer));
                }
            }
        }
    }

    answers
        .into_iter()
        .filter(|(key, _)| !repeated.contains(key))
        .map(|(_, (_, answer))| answer)
        .collect()
}
