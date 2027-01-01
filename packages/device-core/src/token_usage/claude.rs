//! Claude Code's logs: one line per content block, each with the usage of the whole answer so far.

use std::collections::hash_map::Entry as Slot;
use std::collections::HashMap;

use memchr::memmem::Finder;
use serde::Deserialize;

use super::clock::Stamp;
use super::merge::{id, Agent, Answer, Id, Speed, Tokens};
use super::prices::Name;
use super::walk::{Broken, Lines, Unread};
use super::{Context, Stopped};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    timestamp: Option<Stamp>,
    session_id: Option<String>,
    request_id: Option<String>,
    /// On a line copied into another session: the session the request was made in.
    request_session_id: Option<String>,
    forked_from: Option<ForkedFrom>,
    is_sidechain: Option<bool>,
    is_api_error_message: Option<bool>,
    message: Option<Message>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForkedFrom {
    session_id: Option<String>,
}

#[derive(Deserialize)]
struct Message {
    id: Option<String>,
    model: Option<String>,
    usage: Option<Counts>,
}

/// The usage of an answer, or of one of its `iterations`, which name their kind and model.
#[derive(Deserialize)]
struct Counts {
    #[serde(rename = "type")]
    kind: Option<String>,
    model: Option<String>,
    input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_creation: Option<Split>,
    output_tokens: Option<u64>,
    output_tokens_details: Option<Details>,
    speed: Option<String>,
    iterations: Option<Vec<Counts>>,
}

#[derive(Clone, Copy, Default, Deserialize)]
struct Split {
    ephemeral_5m_input_tokens: Option<u64>,
    ephemeral_1h_input_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct Details {
    thinking_tokens: Option<u64>,
}

impl Split {
    fn hour(self) -> u64 {
        self.ephemeral_1h_input_tokens.unwrap_or(0)
    }

    fn total(self) -> u64 {
        self.ephemeral_5m_input_tokens
            .unwrap_or(0)
            .saturating_add(self.hour())
    }
}

impl Counts {
    fn iterations(&self, kind: &'static str) -> impl Iterator<Item = &Counts> {
        self.iterations
            .iter()
            .flatten()
            .filter(move |one| one.kind.as_deref() == Some(kind))
    }

    fn tokens(&self) -> Tokens {
        let split = self.cache_creation.unwrap_or_default();
        let written = self.cache_creation_input_tokens.unwrap_or(split.total());
        // With an advisor the split is that of the first `message` iteration only. Together the iterations cover the count.
        let (parts, hour) = self
            .iterations("message")
            .filter_map(|one| one.cache_creation)
            .fold((0u64, 0u64), |(all, hour), one| {
                (
                    all.saturating_add(one.total()),
                    hour.saturating_add(one.hour()),
                )
            });
        let hour = if parts == written { hour } else { split.hour() }.min(written);
        let output = self.output_tokens.unwrap_or(0);

        Tokens {
            input: self.input_tokens.unwrap_or(0),
            cache_read: self.cache_read_input_tokens.unwrap_or(0),
            cache_write_5m: written - hour,
            cache_write_1h: hour,
            output,
            thinking: self
                .output_tokens_details
                .as_ref()
                .and_then(|details| details.thinking_tokens)
                .unwrap_or(0)
                .min(output),
        }
    }

    fn speed(&self) -> Speed {
        match self.speed.as_deref() {
            Some("fast") => Speed::Fast,
            _ => Speed::Standard,
        }
    }
}

/// What a line says an answer used.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Used {
    /// First, so that of two lines the one with more tokens is the greater.
    total: u64,
    tokens: Tokens,
    speed: Speed,
    model: Name,
    /// Another model that was asked on the way, and what it used.
    advisors: Vec<(Name, Speed, Tokens)>,
}

/// One answer, from all its lines.
struct Entry {
    /// The answer's id on every computer.
    id: Id,
    /// Digest of the message id; `None` without one.
    message: Option<Id>,
    /// Digests of the message id with each session the answer was seen in.
    sessions: Vec<Id>,
    /// The id is the provider's own, so no other answer of the session has it.
    provider: bool,
    /// Some line has the id of the request.
    request: bool,
    /// Some line is of the conversation itself, not of a sub-agent.
    main: bool,
    neore: bool,
    /// Of its first line, so that an answer does not move to another day while it is written.
    time: i64,
    used: Used,
}

impl Entry {
    /// Adds another line of the same answer. In any order the result is the same.
    fn absorb(&mut self, other: Entry) {
        self.request |= other.request;
        self.main |= other.main;
        self.neore |= other.neore;
        self.time = self.time.min(other.time);

        for session in other.sessions {
            if !self.sessions.contains(&session) {
                self.sessions.push(session);
            }
        }

        if other.used > self.used {
            self.used = other.used;
        }
    }

    fn prompt(&self) -> [u64; 3] {
        let tokens = &self.used.tokens;

        [
            tokens.input,
            tokens.cache_read,
            tokens.cache_write_5m + tokens.cache_write_1h,
        ]
    }
}

/// The answers of all files read so far.
#[derive(Default)]
pub(super) struct Claude {
    /// Boxed, so that a map that grows or joins another moves a pointer and not the whole entry.
    entries: HashMap<Id, Box<Entry>>,
}

impl Claude {
    pub(super) fn read(&mut self, lines: &mut Lines, context: &Context) -> Result<Unread, Stopped> {
        let assistant = Finder::new(br#""assistant""#);

        lines.each(&[Finder::new(br#""usage""#)], context.stop, |bytes| {
            if assistant.find(bytes).is_some() {
                if let Some((key, entry)) = entry(bytes, context)? {
                    self.put(key, Box::new(entry));
                }
            }

            Ok(())
        })
    }

    fn put(&mut self, key: Id, entry: Box<Entry>) {
        match self.entries.entry(key) {
            Slot::Occupied(mut known) => {
                let known = known.get_mut();

                // Of a copy in another session, where the id names the session.
                known.id = known.id.min(entry.id);
                known.absorb(*entry);
            }
            Slot::Vacant(free) => {
                free.insert(entry);
            }
        }
    }

    pub(super) fn add(&mut self, other: Claude) {
        for (key, entry) in other.entries {
            self.put(key, entry);
        }
    }

    /// Every answer once, an advisor's as answers of their own.
    pub(super) fn settle(self) -> Vec<Answer> {
        let mut answers = Vec::new();

        for entry in without_copies(self.entries) {
            let Entry {
                id: own,
                neore,
                time,
                used,
                ..
            } = *entry;
            let answer = |id, (model, speed, tokens)| Answer {
                agent: Agent::ClaudeCode,
                id,
                model,
                neore,
                speed,
                time,
                tokens,
            };

            for (place, advisor) in used.advisors.into_iter().enumerate() {
                let id = id(&[&own, b"advisor", &(place as u64).to_le_bytes()]);

                answers.push(answer(id, advisor));
            }

            answers.push(answer(own, (used.model, used.speed, used.tokens)));
        }

        answers
    }
}

/// Joins what the keys alone could not: a line without the id of its request, and a sub-agent's copy of a line of the
/// conversation it was started from, which has the id of another request.
// The boxes come from the map and are only moved: a list of the entries themselves would be a second copy of all of them.
#[allow(clippy::vec_box)]
fn without_copies(entries: HashMap<Id, Box<Entry>>) -> Vec<Box<Entry>> {
    let mut entries: Vec<Box<Entry>> = entries.into_values().collect();

    // Those of one message together, and in one order whatever that of the files was: what others can be a copy of comes first.
    entries.sort_unstable_by_key(|entry| (entry.message, !entry.main, !entry.request, entry.id));

    let mut kept: Vec<Box<Entry>> = Vec::with_capacity(entries.len());
    let mut message = None;
    // Of this message only, by their place in `kept`: the answers of the conversation itself by session and prompt, the one
    // answer of a session (`None`: it has several), and those of a time and usage.
    let mut by_prompt: HashMap<(Id, [u64; 3]), usize> = HashMap::new();
    let mut only: HashMap<Id, Option<usize>> = HashMap::new();
    let mut at_time: HashMap<(i64, Tokens), usize> = HashMap::new();

    for mut entry in entries {
        if entry.message.is_none() {
            kept.push(entry);
            continue;
        }

        if message != entry.message {
            message = entry.message;
            by_prompt.clear();
            only.clear();
            at_time.clear();
        }

        // They came in the order of the files.
        entry.sessions.sort_unstable();

        let prompt = entry.prompt();
        let at = (entry.time, entry.used.tokens);
        // An id a gateway repeats says nothing by itself: only a sub-agent's line with the very prompt is a copy then.
        let named = entry.provider || (!entry.main && entry.used.tokens.prompt() > 0);
        let original = if entry.main && entry.request {
            None
        } else {
            let sessions = || entry.sessions.iter();

            sessions()
                .find_map(|session| by_prompt.get(&(*session, prompt)))
                .filter(|_| named)
                // The provider's own id, once in the session: the same answer, whatever else differs.
                .or_else(|| {
                    sessions()
                        .find_map(|session| only.get(session)?.as_ref())
                        .filter(|_| entry.provider)
                })
                // A copy in another session.
                .or_else(|| at_time.get(&at).filter(|_| !entry.request))
                .copied()
        };

        let index = original.unwrap_or(kept.len());

        if entry.main {
            for session in &entry.sessions {
                by_prompt.entry((*session, prompt)).or_insert(index);
                only.entry(*session)
                    .and_modify(|one| *one = one.filter(|one| *one == index))
                    .or_insert(Some(index));
            }
        }

        if original.is_some() {
            kept[index].absorb(*entry);
        } else {
            at_time.insert(at, index);
            kept.push(entry);
        }
    }

    kept
}

/// The answer a line belongs to and what it says of it; `None` for a line that is no answer.
fn entry(bytes: &[u8], context: &Context) -> Result<Option<(Id, Entry)>, Broken> {
    #[derive(Deserialize)]
    struct Kind {
        #[serde(rename = "type")]
        kind: Option<String>,
    }

    let line: Line = match serde_json::from_slice(bytes) {
        Ok(line) => line,
        // Another kind of line may use the same names for something else.
        Err(_) => {
            return match serde_json::from_slice(bytes) {
                Ok(Kind { kind }) if kind.as_deref() != Some("assistant") => Ok(None),
                _ => Err(Broken),
            }
        }
    };

    if line.kind.as_deref() != Some("assistant") || line.is_api_error_message == Some(true) {
        return Ok(None);
    }

    let Some(message) = line.message else {
        return Ok(None);
    };
    let Some(counts) = message.usage else {
        return Ok(None);
    };
    let tokens = counts.tokens();

    // Text the program wrote itself, and the copy a compaction leaves, which keeps its split and iterations over counts of zero.
    if message.model.as_deref() == Some("<synthetic>") || tokens.total() == 0 {
        return Ok(None);
    }

    let time = context
        .clock
        .instant(line.timestamp.as_ref())
        .ok_or(Broken)?;
    let advisors: Vec<_> = counts
        .iterations("advisor_message")
        .map(|one| {
            (
                context.prices.name(one.model.as_deref()),
                one.speed(),
                one.tokens(),
            )
        })
        .filter(|(.., tokens)| tokens.total() > 0)
        .collect();

    if !tokens.possible() || advisors.iter().any(|(.., tokens)| !tokens.possible()) {
        return Err(Broken);
    }

    let text = |value: Option<String>| value.filter(|text| !text.is_empty());
    let copied = line.forked_from.and_then(|from| text(from.session_id));
    let session = text(line.request_session_id)
        .or(copied)
        .or(text(line.session_id))
        .unwrap_or_default();
    let request = text(line.request_id);
    let message_id = text(message.id);
    let provider = message_id
        .as_ref()
        .is_some_and(|id| id.starts_with("msg_") || id.starts_with("resp_"));
    let named = message_id.as_deref().unwrap_or_default().as_bytes();
    let in_session = id(&[named, session.as_bytes()]);
    // The key joins the lines of one answer. The id names the answer wherever it was copied to, by the log's random ids alone.
    let (key, own) = match &request {
        Some(request) if message_id.is_some() => {
            let own = id(&[named, request.as_bytes()]);

            (own, own)
        }
        _ if provider => (id(&[&in_session, b"session"]), in_session),
        _ => {
            let at = time.to_le_bytes();

            (id(&[named, &at, tokens.bytes().as_flattened()]), in_session)
        }
    };

    Ok(Some((
        key,
        Entry {
            id: own,
            message: message_id.is_some().then(|| id(&[named])),
            sessions: vec![in_session],
            provider,
            request: request.is_some(),
            main: line.is_sidechain != Some(true),
            neore: context.neore.contains(&id(&[session.as_bytes()])),
            time,
            used: Used {
                total: tokens.total(),
                tokens,
                speed: counts.speed(),
                model: context.prices.name(message.model.as_deref()),
                advisors,
            },
        },
    )))
}
