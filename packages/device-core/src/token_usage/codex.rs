//! Codex' logs: one file per session, with a `token_count` event after each request that names the last request's usage and the
//! running total of the session.

use std::collections::hash_map::Entry as Slot;
use std::collections::{HashMap, HashSet};
use std::ops::Range;

use memchr::memmem::Finder;
use serde::Deserialize;

use super::clock::{Stamp, SECOND};
use super::merge::{id, Agent, Answer, Id, Speed, Tokens};
use super::prices::Name;
use super::walk::{Broken, Lines, LogFile, Unread};
use super::window::WINDOW;
use super::{Context, Stopped};

/// The lines that matter hold one of these.
const WANTED: [&str; 6] = [
    r#""session_meta""#,
    r#""turn_context""#,
    r#""token_count""#,
    r#""thread_settings_applied""#,
    r#""token_usage_record""#,
    r#""compacted""#,
];

#[derive(Deserialize)]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    timestamp: Option<Stamp>,
    payload: Option<Payload>,
}

/// The fields of every kind of line that matters; the kinds share no name with another meaning.
#[derive(Deserialize)]
struct Payload {
    #[serde(rename = "type")]
    kind: Option<String>,
    /// `session_meta`
    id: Option<String>,
    forked_from_id: Option<String>,
    source: Option<Source>,
    /// `turn_context`
    model: Option<String>,
    /// `token_count`
    info: Option<Info>,
    #[serde(default, deserialize_with = "if_known")]
    rate_limits: Option<RateLimits>,
    /// `thread_settings_applied`
    thread_settings: Option<Settings>,
    /// `thread_settings_applied` and `token_usage_record`: the session the line was written for.
    thread_id: Option<String>,
    /// `token_usage_record`
    response_id: Option<String>,
    usage: Option<Counts>,
    thread_token_usage: Option<Counts>,
    /// `compacted`
    compaction_response_id: Option<String>,
}

/// `"cli"`, or what started a session that no person did.
#[derive(Deserialize)]
#[serde(untagged)]
enum Source {
    Started {
        subagent: Subagent,
    },
    #[allow(dead_code)]
    Other(serde::de::IgnoredAny),
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Subagent {
    Spawned {
        thread_spawn: Spawn,
    },
    #[allow(dead_code)]
    Other(serde::de::IgnoredAny),
}

#[derive(Deserialize)]
struct Spawn {
    parent_thread_id: Option<String>,
}

#[derive(Deserialize)]
struct Settings {
    /// Absent: the speed stays. `null`: the standard one.
    #[serde(default, deserialize_with = "present")]
    service_tier: Option<Option<String>>,
}

fn present<'de, D: serde::Deserializer<'de>>(value: D) -> Result<Option<Option<String>>, D::Error> {
    Option::deserialize(value).map(Some)
}

/// What is left of the plan, as the provider told Codex beside an answer.
#[derive(Deserialize)]
struct RateLimits {
    /// Absent in older logs. Another one than Codex' own is of a single model.
    limit_id: Option<String>,
    primary: Option<RateLimit>,
    secondary: Option<RateLimit>,
}

#[derive(Deserialize)]
struct RateLimit {
    window_minutes: Option<i64>,
    resets_at: Option<Stamp>,
}

/// `None` for a value of another form: it only says when a window ends, and must not cost the usage beside it.
fn if_known<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    value: D,
) -> Result<Option<T>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Form<T> {
        Known(T),
        #[allow(dead_code)]
        Other(serde::de::IgnoredAny),
    }

    Ok(match Form::deserialize(value)? {
        Form::Known(known) => Some(known),
        Form::Other(_) => None,
    })
}

#[derive(Deserialize)]
struct Info {
    last_token_usage: Option<Counts>,
    total_token_usage: Option<Counts>,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
struct Counts {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    cached_input_tokens: u64,
    #[serde(default, alias = "cache_creation_input_tokens")]
    cache_write_input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    #[serde(default)]
    reasoning_output_tokens: u64,
}

impl Counts {
    fn since(self, before: Counts) -> Counts {
        Counts {
            input_tokens: self.input_tokens.saturating_sub(before.input_tokens),
            cached_input_tokens: self
                .cached_input_tokens
                .saturating_sub(before.cached_input_tokens),
            cache_write_input_tokens: self
                .cache_write_input_tokens
                .saturating_sub(before.cache_write_input_tokens),
            output_tokens: self.output_tokens.saturating_sub(before.output_tokens),
            reasoning_output_tokens: self
                .reasoning_output_tokens
                .saturating_sub(before.reasoning_output_tokens),
        }
    }

    /// The running total began again, so it is no longer the sum of what was before.
    fn is_below(self, before: Counts) -> bool {
        self.input_tokens < before.input_tokens || self.output_tokens < before.output_tokens
    }

    /// The input holds the cached tokens and those written to the cache; thinking is a part of the output.
    fn tokens(self) -> Tokens {
        let cache_read = self.cached_input_tokens.min(self.input_tokens);
        let rest = self.input_tokens - cache_read;
        let cache_write = self.cache_write_input_tokens.min(rest);

        Tokens {
            input: rest - cache_write,
            cache_read,
            cache_write_5m: cache_write,
            cache_write_1h: 0,
            output: self.output_tokens,
            thinking: self.reasoning_output_tokens.min(self.output_tokens),
        }
    }
}

/// One request of a session.
struct Event {
    /// Its own usage and the running total: a session made from this one repeats both.
    mark: Id,
    model: Name,
    /// Digest of the response's id, for a request that is only recorded by it: no `token_count` tells of it.
    response: Option<Id>,
    speed: Speed,
    time: i64,
    tokens: Tokens,
}

/// What the lines of one file say.
#[derive(Default)]
pub(super) struct Session {
    /// Digest of the session's own id.
    id: Option<Id>,
    /// The id of the session this one was made from.
    parent: Option<String>,
    /// The id of the session whose agent started this one, without a person.
    spawned_by: Option<String>,
    events: Vec<Event>,
    /// The first event after a line that names another session, and after one that names this session.
    foreign: Option<usize>,
    own: Option<usize>,
    /// The responses that were automatic compactions.
    compacted: HashSet<Id>,
    /// The last word on the plan's five hours: when it was written, and when they end.
    window: Option<(i64, i64)>,
}

/// What a file says as it goes on.
#[derive(Default)]
struct State {
    model: Name,
    speed: Speed,
    total: Option<Counts>,
    /// The usage of the last event, when it is a record, and the running total after it.
    record: Option<(Counts, Option<Counts>)>,
    named: bool,
}

pub(super) fn read(lines: &mut Lines, context: &Context) -> Result<(Session, Unread), Stopped> {
    let mut session = Session::default();
    let mut state = State::default();
    let unread = lines.each(&WANTED.map(Finder::new), context.stop, |bytes| {
        session.take(bytes, &mut state, context)
    })?;

    Ok((session, unread))
}

impl Session {
    fn take(&mut self, bytes: &[u8], state: &mut State, context: &Context) -> Result<(), Broken> {
        let line: Line = match serde_json::from_slice(bytes) {
            Ok(line) => line,
            Err(_) if not_usage(bytes) => return Ok(()),
            Err(_) => return Err(Broken),
        };
        let Some(payload) = line.payload else {
            return Ok(());
        };
        let time = context.clock.instant(line.timestamp.as_ref()).ok_or(Broken);

        match (line.kind.as_deref(), payload.kind.as_deref()) {
            // Only the first is the session's own: the history of a session it was made from has that one's too.
            (Some("session_meta"), _) if !state.named => {
                let spawned = match payload.source {
                    Some(Source::Started {
                        subagent: Subagent::Spawned { thread_spawn },
                    }) => thread_spawn.parent_thread_id,
                    _ => None,
                };

                state.named = true;
                self.id = payload.id.as_ref().map(|own| id(&[own.as_bytes()]));
                self.spawned_by = spawned.clone();
                self.parent = payload
                    .forked_from_id
                    .or(spawned)
                    .filter(|parent| !parent.is_empty() && payload.id.as_ref() != Some(parent));
            }
            (Some("turn_context"), _) => {
                if payload.model.is_some() {
                    state.model = context.prices.name(payload.model.as_deref());
                }
            }
            (Some("event_msg"), Some("thread_settings_applied")) => {
                self.is_foreign(payload.thread_id.as_deref());

                if let Some(tier) = payload.thread_settings.and_then(|set| set.service_tier) {
                    state.speed = match tier.as_deref() {
                        Some("priority" | "fast") => Speed::Fast,
                        Some("flex") => Speed::Flex,
                        Some("ultrafast") => Speed::Ultrafast,
                        _ => Speed::Standard,
                    };
                }
            }
            (Some("event_msg"), Some("token_count")) => {
                if let (Some(limits), Ok(time)) = (payload.rate_limits, &time) {
                    let end = limits.window_end(context);

                    self.window = end.map(|end| (*time, end)).or(self.window);
                }

                if let Some(info) = payload.info {
                    return self.count(&info, time, state);
                }
            }
            (Some("token_usage_record"), _) => {
                // A copied record keeps the name of the session that sent the request.
                let foreign = self.is_foreign(payload.thread_id.as_deref());

                state.record = None;

                if let (Some(response), Some(usage), false) =
                    (payload.response_id, payload.usage, foreign)
                {
                    let mut event = state.event(usage, None, time?)?;

                    event.response = Some(id(&[response.as_bytes()]));
                    state.record = Some((usage, payload.thread_token_usage));
                    self.events.push(event);
                }
            }
            (Some("compacted"), _) => {
                self.compacted.extend(
                    payload
                        .compaction_response_id
                        .map(|response| id(&[response.as_bytes()])),
                );
            }
            _ => {}
        }

        Ok(())
    }

    fn count(
        &mut self,
        info: &Info,
        time: Result<i64, Broken>,
        state: &mut State,
    ) -> Result<(), Broken> {
        let before = state.total;
        let total = info.total_token_usage;

        // Told again, for example with a new rate limit.
        if total.is_some() && total == before {
            return Ok(());
        }

        let usage = info.last_token_usage.or_else(|| {
            let total = total?;

            Some(match before {
                Some(before) if !total.is_below(before) => total.since(before),
                _ => total,
            })
        });

        // The next request is counted from this total, also when this one has no time. A broken total is no start for it.
        if usage.is_none_or(|usage| usage.tokens().possible()) {
            state.total = total.or(before);
        }

        let Some(usage) = usage.filter(|usage| *usage != Counts::default()) else {
            return Ok(());
        };
        let event = state.event(usage, total, time?)?;

        // It reports the request recorded just before it, which is then no request of its own.
        if state.record.take().is_some_and(|(recorded, after)| {
            recorded == usage || (after.is_some() && after == total)
        }) {
            self.events.pop();
        }

        self.events.push(event);

        Ok(())
    }

    /// Whether a line names another session as the one it was written for: its history was copied here.
    fn is_foreign(&mut self, thread: Option<&str>) -> bool {
        let Some((thread, own)) = thread.filter(|id| !id.is_empty()).zip(self.id) else {
            return false;
        };
        let foreign = id(&[thread.as_bytes()]) != own;
        let first = if foreign {
            &mut self.foreign
        } else {
            &mut self.own
        };

        first.get_or_insert(self.events.len());
        foreign
    }

    /// How many events may be copies: none after the first line that names this session.
    fn unsure(&self) -> usize {
        self.own.unwrap_or(self.events.len())
    }

    /// Which events are copies of another session's: those a line before and one after them prove to be, and those that repeat
    /// `parent`.
    fn copies(&self, parent: Option<&Session>) -> Vec<bool> {
        let proven = self.foreign.unwrap_or(usize::MAX)..self.own.unwrap_or(0);
        let repeated = parent.map_or(0, |parent| {
            run_of(&parent.events, &self.events[..self.unsure()])
        });
        let recorded = |event: &Event| {
            event.response.is_some()
                && parent.is_some_and(|parent| {
                    parent
                        .events
                        .iter()
                        .any(|other| other.response == event.response)
                })
        };

        self.events
            .iter()
            .enumerate()
            .map(|(at, event)| at < repeated || proven.contains(&at) || recorded(event))
            .collect()
    }

    /// Whether an event is a request to count: a record is one only of an automatic compaction.
    fn counts(&self, event: &Event) -> bool {
        event
            .response
            .is_none_or(|response| self.compacted.contains(&response))
    }
}

impl RateLimits {
    fn window_end(&self, context: &Context) -> Option<i64> {
        const MINUTES: i64 = WINDOW / (60 * SECOND);

        if self.limit_id.as_deref().is_some_and(|id| id != "codex") {
            return None;
        }

        [&self.primary, &self.secondary]
            .into_iter()
            .flatten()
            .find(|limit| limit.window_minutes == Some(MINUTES))
            .and_then(|limit| context.clock.instant(limit.resets_at.as_ref()))
    }
}

/// When the plan's five hours that go on at `now` end, by what was written last. A copied line has the time of the copy, but one that
/// names an end still to come is about the same five hours.
pub(super) fn window_end(sessions: &[Session], now: i64) -> Option<i64> {
    sessions
        .iter()
        .filter_map(|session| session.window)
        .filter(|(_, end)| *end > now)
        .max()
        .map(|(_, end)| end)
}

impl State {
    fn event(&self, usage: Counts, total: Option<Counts>, time: i64) -> Result<Event, Broken> {
        let tokens = usage.tokens();
        let total = total.map(|total| total.tokens().bytes());

        if !tokens.possible() {
            return Err(Broken);
        }

        Ok(Event {
            mark: id(&[
                tokens.bytes().as_flattened(),
                total.as_ref().map_or(&[], |total| total.as_flattened()),
            ]),
            model: self.model.clone(),
            response: None,
            speed: self.speed,
            time,
            tokens,
        })
    }
}

/// Whether a line that could not be read is of a kind that holds no usage.
fn not_usage(bytes: &[u8]) -> bool {
    #[derive(Deserialize)]
    struct Kinds {
        #[serde(rename = "type")]
        kind: Option<String>,
        payload: Option<Kind>,
    }

    #[derive(Deserialize)]
    struct Kind {
        #[serde(rename = "type")]
        kind: Option<String>,
    }

    let Ok(Kinds { kind, payload }) = serde_json::from_slice(bytes) else {
        return false;
    };

    match kind.as_deref() {
        // Without its session, turn or compaction line the rest of a file is told wrong.
        Some("session_meta" | "turn_context" | "compacted" | "token_usage_record") => false,
        Some("event_msg") => !matches!(
            payload.and_then(|payload| payload.kind).as_deref(),
            Some("token_count" | "thread_settings_applied")
        ),
        _ => true,
    }
}

/// Takes the files out of `skipped` that hold a session one of `sessions` was made from. Codex names a file after its session.
pub(super) fn missing_parents(sessions: &[Session], skipped: &mut Vec<LogFile>) -> Vec<LogFile> {
    let known: HashSet<Id> = sessions.iter().filter_map(|session| session.id).collect();
    let wanted: HashSet<&str> = sessions
        .iter()
        .flat_map(|session| [&session.parent, &session.spawned_by])
        .filter_map(|parent| parent.as_deref())
        .filter(|parent| !known.contains(&id(&[parent.as_bytes()])))
        .collect();

    if wanted.is_empty() {
        return Vec::new();
    }

    skipped
        .extract_if(.., |file| {
            let name = file.path.file_stem().and_then(|name| name.to_str());

            file.agent == Agent::Codex
                && name.is_some_and(|name| wanted.iter().any(|parent| name.ends_with(parent)))
        })
        .collect()
}

/// The sessions Neore started, and those their agents started, at any depth. One a person made from them is the person's.
fn neores_own(sessions: &[Session], started: &HashSet<Id>) -> HashSet<Id> {
    let mut own = started.clone();

    loop {
        let before = own.len();

        for session in sessions {
            if let (Some(this), Some(by)) = (session.id, &session.spawned_by) {
                if own.contains(&id(&[by.as_bytes()])) {
                    own.insert(this);
                }
            }
        }

        if own.len() == before {
            return own;
        }
    }
}

/// Every request once, and how many sessions have a request on `days` that may be a copy from a session that is not there.
pub(super) fn settle(
    sessions: &[Session],
    days: Range<i64>,
    started: &HashSet<Id>,
) -> (Vec<Answer>, u64) {
    let neore = neores_own(sessions, started);
    let mut longest: HashMap<Id, &Session> = HashMap::new();
    let mut answers: HashMap<Id, Answer> = HashMap::new();
    let mut forks_without_parent = 0;

    for session in sessions {
        if let Some(own) = session.id {
            let kept = longest.entry(own).or_insert(session);

            if session.events.len() > kept.events.len() {
                *kept = session;
            }
        }
    }

    for session in sessions {
        let made_from = session
            .parent
            .as_ref()
            .map(|parent| id(&[parent.as_bytes()]));
        let parent = made_from.and_then(|parent| longest.get(&parent).copied());
        let copies = session.copies(parent);
        let own = session.id.unwrap_or_default();
        let mut may_repeat = false;
        // Which of the events with one mark it is, so that two requests of the same size are two.
        let mut places: HashMap<Id, u64> = HashMap::new();

        for (at, (event, copy)) in session.events.iter().zip(copies).enumerate() {
            let place = places.entry(event.mark).or_default();

            *place += 1;

            if copy || !session.counts(event) {
                continue;
            }

            may_repeat |= at < session.unsure() && days.contains(&event.time);

            // The time finds a copy whose session is not known to be one. It stays out of the id.
            let place = place.to_le_bytes();
            let (key, id) = match event.response {
                Some(response) => (response, response),
                None => (
                    id(&[&event.time.to_le_bytes(), &event.mark, &place]),
                    id(&[&own, &event.mark, &place]),
                ),
            };
            let answer = Answer {
                agent: Agent::Codex,
                id,
                model: event.model.clone(),
                neore: neore.contains(&own),
                speed: event.speed,
                time: event.time,
                tokens: event.tokens,
            };

            match answers.entry(key) {
                // Another copy of the file, or a session made from this one: one of them, whatever the order of the files.
                Slot::Occupied(mut known) => {
                    let known = known.get_mut();
                    let neore = known.neore || answer.neore;
                    let time = known.time.min(answer.time);

                    if answer.id < known.id {
                        *known = answer;
                    }

                    known.neore = neore;
                    known.time = time;
                }
                Slot::Vacant(free) => {
                    free.insert(answer);
                }
            }
        }

        forks_without_parent += u64::from(made_from.is_some() && parent.is_none() && may_repeat);
    }

    (answers.into_values().collect(), forks_without_parent)
}

/// How many of the first `events` repeat `parent`, from any place in it: a session can be made from the middle of another,
/// and one made after a compaction repeats only what came after that. Records are passed over: a sub-agent's copy has none.
fn run_of(parent: &[Event], events: &[Event]) -> usize {
    let told = |event: &&Event| event.response.is_none();
    let parent: Vec<Id> = parent.iter().filter(told).map(|event| event.mark).collect();
    let marks = || {
        events
            .iter()
            .enumerate()
            .filter(|(_, event)| told(event))
            .map(|(at, event)| (at, event.mark))
    };
    let Some((_, first)) = marks().next() else {
        return 0;
    };

    parent
        .iter()
        .enumerate()
        .filter(|(_, mark)| **mark == first)
        .filter_map(|(start, _)| {
            parent[start..]
                .iter()
                .zip(marks())
                .take_while(|(mark, (_, other))| *mark == other)
                .last()
        })
        .map(|(_, (at, _))| at + 1)
        .max()
        .unwrap_or(0)
}
