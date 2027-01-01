//! What coding agents used on this computer, for its owner's usage page (`token_usage/`): the person's switch, the one reading at a
//! time, and the signature of a post to `/hosts/agent-usage`.
//!
//! - Off unless the person switched it on in the local window. While it is off nothing is read and no row is signed: both are asked here,
//!   of the saved settings, whatever the caller believes.
//! - Under the switch each [`Source`] has a tick of its own. Claude Code and Codex come with the switch; any other is off until the person ticks it, and only
//!   what is ticked is read or signed.
//! - Taking a tick off ends the reading of that agent and owes the deletion of its rows alone.
//! - Switching it off, an unpair and another pairing end a reading at once and leave a deletion **owed**: the one key that can still sign it
//!   is kept until the backend confirms ([`DeviceState::agent_usage_settled`]). It is written in the same save as the switch, so none can be
//!   without the other after a crash. It is given up only when nobody can confirm it any more ([`DeviceState::agent_usage_unsettled`]).

use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::{now_ms, usable_pairing, DeviceState};
use crate::config_dir::Platform;
use crate::envelope::{self, Domain};
use crate::store::{OwedErasure, Settings};
use crate::token_usage::{
    self, wire, Agent, Folders, Limits, Prices, Source, Stopped, WindowRequest,
};

/// The first reading looks through months of logs at a low priority.
const LONGEST_READING: Duration = Duration::from_secs(20 * 60);
/// The reading of a window goes back two days at most, for each of the two agents.
const LONGEST_WINDOW: Duration = Duration::from_secs(30);
/// How long each waits for the other to end. The report outlasts any window, and somebody waits in front of the page.
const REPORT_WAITS: Duration = Duration::from_secs(120);
const WINDOW_WAITS: Duration = Duration::from_secs(5);
const MOST_DAYS: usize = 100;
const DAY: Duration = Duration::from_secs(24 * 60 * 60);
/// A deletion is given up when the backend has said for this long, in every answer, that it does not know the computer. An account that was erased leaves
/// no notice of the removal, so nothing else would end it.
const UNKNOWN_FOR: Duration = Duration::from_secs(30 * DAY.as_secs());
/// And at the latest this long after the switch went off: the backend has deleted the rows by itself then (`USAGE_DAILY_RETENTION_DAYS`).
const ROWS_LAST: Duration = Duration::from_secs(400 * DAY.as_secs());

/// One reading at a time: the days for the report, or the window for the page.
#[derive(Default)]
pub(super) struct Reading {
    turn: Mutex<Turn>,
    ended: Condvar,
    /// How many have come to wait.
    #[cfg(test)]
    waited: std::sync::atomic::AtomicUsize,
}

#[derive(Default)]
struct Turn {
    /// How often a reading was cancelled, which also ends the wait for a turn.
    cancels: u64,
    /// Whose logs the reading under way reads, and its cancel flag.
    running: Option<(Source, Arc<AtomicBool>)>,
}

impl Reading {
    /// Waits for its turn, `patience` at most.
    fn begin(&self, source: Source, patience: Duration) -> Result<Arc<AtomicBool>, String> {
        let turn = self.turn.lock().unwrap();
        let cancels = turn.cancels;

        // Counted under the lock, which only the wait lets go.
        #[cfg(test)]
        if turn.running.is_some() {
            self.waited.fetch_add(1, Ordering::Relaxed);
        }

        let (mut turn, _) = self
            .ended
            .wait_timeout_while(turn, patience, |turn| {
                turn.running.is_some() && turn.cancels == cancels
            })
            .unwrap();

        if turn.cancels != cancels {
            return Err("cancelled".into());
        }

        if turn.running.is_some() {
            return Err("busy".into());
        }

        let (_, flag) = turn.running.insert((source, Arc::default()));

        Ok(Arc::clone(flag))
    }

    /// Ends the reading under way if it is not of one of `sources`. Who waits for a turn goes on waiting.
    fn end_unless(&self, sources: &BTreeMap<Source, u64>) {
        if let Some((source, flag)) = &self.turn.lock().unwrap().running {
            if !sources.contains_key(source) {
                flag.store(true, Ordering::Relaxed);
            }
        }
    }

    fn cancel(&self) {
        let mut turn = self.turn.lock().unwrap();

        turn.cancels += 1;

        if let Some((_, flag)) = &turn.running {
            flag.store(true, Ordering::Relaxed);
        }

        self.ended.notify_all();
    }
}

/// Ends the reading's entry also when it panics.
struct Running<'a>(&'a Reading);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0
            .turn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .running = None;
        self.0.ended.notify_all();
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsageStatus {
    pub device_id: Option<String>,
    /// When it was switched on, in milliseconds since 1970; also what tells one switching on from another. `None` while it is off.
    pub since: Option<u64>,
    /// What is ticked under it, each with when it was, which tells one ticking from another. Empty while it is off.
    pub sources: BTreeMap<Source, u64>,
    pub owed: Vec<Owed>,
}

/// Rows the backend still has to delete.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Owed {
    /// This computer, under this pairing or an earlier one.
    pub device_id: String,
    /// `None`: all of them.
    pub source: Option<Source>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadRequest {
    days: Vec<RequestedDay>,
    /// The agents' own ids of the sessions Neore started.
    neore_sessions: HashSet<String>,
    /// The body of the gateway's `GET /v1/agent-prices`.
    prices: String,
    /// Whose logs.
    source: Source,
}

#[derive(Deserialize)]
struct RequestedDay {
    from: i64,
    key: String,
    to: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadAnswer {
    /// An agent's database could not be read. Without it the days would look empty, and replace what was told of them before, so none is given.
    is_database_unread: bool,
    days: Vec<wire::WireDay>,
    unread_files: u64,
    unread_lines: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WindowsRequest {
    /// Absent: the agent's logs are not read.
    claude: Option<AskedWindow>,
    codex: Option<AskedWindow>,
    prices: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AskedWindow {
    /// When the window ends, as the agent said.
    resets_at: Option<i64>,
}

/// `None` where nobody can say which window goes on.
#[derive(Serialize)]
struct WindowsAnswer {
    claude: Option<UsedInWindow>,
    codex: Option<UsedInWindow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UsedInWindow {
    from: i64,
    models: Vec<wire::WireModel>,
    to: i64,
    unread_files: u64,
    unread_lines: u64,
}

/// Changes the switch. On names the pairing the person was asked under, and is refused without one.
pub(super) fn switch(settings: &mut Settings, on: bool, names_pairing: bool) -> Result<(), String> {
    if !on {
        end(settings);

        return Ok(());
    }

    if settings.pairing.is_none() {
        return Err("this computer is not paired".into());
    }

    if !names_pairing {
        return Err(
            "showing what coding agents used is turned on from the device window, which names the pairing it read"
                .into(),
        );
    }

    if settings.agent_usage_since.is_none() {
        let now = now_ms();

        settings.agent_usage_since = Some(now);
        settings.agent_usage_sources = Some(asked_by_the_switch(now));
    }

    Ok(())
}

/// What the switch turns on by itself.
fn asked_by_the_switch(since: u64) -> BTreeMap<String, u64> {
    BTreeMap::from([(Source::ClaudeAndCodex.name().to_owned(), since)])
}

/// The ticks as they are saved. A file from before there were any has what its switch asked for.
fn saved_ticks(settings: &Settings) -> BTreeMap<String, u64> {
    let Some(since) = settings.agent_usage_since else {
        return BTreeMap::new();
    };

    settings
        .agent_usage_sources
        .clone()
        .unwrap_or_else(|| asked_by_the_switch(since))
}

/// Whose logs may be read and told of, each with when the person ticked it. Nothing while the switch is off.
pub(super) fn ticked(settings: &Settings) -> BTreeMap<Source, u64> {
    saved_ticks(settings)
        .into_iter()
        .filter_map(|(name, since)| Some((Source::named(&name)?, since)))
        .collect()
}

/// Changes the tick of one source. On is refused while the switch is off, and names the pairing as the switch does. Off owes the deletion of its rows, and the last one off that of
/// everything, as the switch does: the computer then reports nothing. The switch itself stays on.
pub(super) fn tick(
    settings: &mut Settings,
    source: Source,
    on: bool,
    names_pairing: bool,
) -> Result<(), String> {
    let mut ticks = saved_ticks(settings);

    if on {
        if settings.agent_usage_since.is_none() {
            return Err("showing what coding agents used is off".into());
        }

        if !names_pairing {
            return Err(
                "an agent is added from the device window, which names the pairing it read".into(),
            );
        }

        ticks.entry(source.name().to_owned()).or_insert_with(now_ms);
    } else if ticks.remove(source.name()).is_some() {
        owe(settings, (!ticks.is_empty()).then_some(source));
    } else {
        return Ok(());
    }

    settings.agent_usage_sources = Some(ticks);

    Ok(())
}

/// Switches it off, and owes the deletion under the pairing that sent the rows. Call it while that pairing is still in `settings`.
pub(super) fn end(settings: &mut Settings) {
    settings.agent_usage_sources = None;

    if settings.agent_usage_since.take().is_some() {
        owe(settings, None);
    }
}

/// Whether `owed` is the deletion of `source`, or of everything for `None`.
fn is_of(owed: &OwedErasure, device_id: &str, source: Option<Source>) -> bool {
    owed.device_id == device_id && owed.source.as_deref() == source.map(Source::name)
}

/// Whether `owed` keeps rows of `source` from being told: its own deletion, or that of everything, would take them.
fn covers(owed: &OwedErasure, device_id: &str, source: Option<Source>) -> bool {
    is_of(owed, device_id, None) || is_of(owed, device_id, source)
}

/// The backend has to delete what the pairing in force sent: the rows of `source`, or all of them.
fn owe(settings: &mut Settings, source: Option<Source>) {
    let Some(pairing) = settings.pairing.clone() else {
        return;
    };

    // On and off again before the first deletion was confirmed: no row was signed meanwhile, so it is the same one.
    if settings
        .agent_usage_owed
        .iter()
        .any(|owed| covers(owed, &pairing.device_id, source))
    {
        return;
    }

    // The deletion of everything holds that of each source.
    if source.is_none() {
        settings
            .agent_usage_owed
            .retain(|owed| owed.device_id != pairing.device_id);
    }

    settings.agent_usage_owed.push(OwedErasure {
        device_id: pairing.device_id,
        secret: pairing.secret,
        since: now_ms(),
        source: source.map(|source| source.name().to_owned()),
        unknown_since: None,
    });
}

/// The same computer paired again has another secret, and what it owes is signed with that one.
pub(super) fn repaired(settings: &mut Settings) {
    if let Some(pairing) = &settings.pairing {
        for owed in &mut settings.agent_usage_owed {
            if owed.device_id == pairing.device_id {
                owed.secret.clone_from(&pairing.secret);
                owed.unknown_since = None;
            }
        }
    }
}

impl DeviceState {
    pub fn agent_usage_status(&self) -> AgentUsageStatus {
        let settings = self.settings();

        AgentUsageStatus {
            sources: ticked(&settings),
            device_id: settings.pairing.map(|pairing| pairing.device_id),
            since: settings.agent_usage_since,
            owed: settings
                .agent_usage_owed
                .into_iter()
                .filter_map(|owed| {
                    let source = match owed.source {
                        // One a newer version wrote waits for that version: nothing here could word it.
                        Some(name) => Some(Source::named(&name)?),
                        None => None,
                    };

                    Some(Owed {
                        device_id: owed.device_id,
                        source,
                    })
                })
                .collect(),
        }
    }

    /// Ends the reading under way, if any.
    pub fn agent_usage_cancel(&self) {
        self.agent_usage_reading.cancel();
    }

    /// After a change of the settings: a reading does not go on once the switch or its tick is off.
    pub(super) fn agent_usage_changed(&self) {
        let settings = self.settings();

        if settings.agent_usage_since.is_none() {
            self.agent_usage_cancel();
        } else {
            self.agent_usage_reading.end_unless(&ticked(&settings));
        }
    }

    /// The backend holds nothing of `device_id` any more: it confirmed the deletion of `source` (`None`: of everything), or (`removed`) the computer was
    /// removed from the account and all its rows went with it. A removed computer reports nothing further, so its switch goes off too, with nothing owed.
    pub fn agent_usage_settled(
        &self,
        device_id: &str,
        source: Option<Source>,
        removed: bool,
    ) -> Result<(), String> {
        self.change_settings(|settings| {
            settings.agent_usage_owed.retain(|owed| {
                !(is_of(owed, device_id, source) || (removed && owed.device_id == device_id))
            });

            if removed
                && settings
                    .pairing
                    .as_ref()
                    .is_some_and(|pairing| pairing.device_id == device_id)
            {
                settings.agent_usage_since = None;
                settings.agent_usage_sources = None;
            }

            Ok(())
        })?;
        self.agent_usage_changed();

        Ok(())
    }

    /// The deletion of what `device_id` sent of `source` was asked for and is still owed. `unknown` is whether the backend answered as for a computer it does not
    /// know (a bare 401), `None` when there was no answer. True when it is given up now, and its key with it: see [`UNKNOWN_FOR`] and [`ROWS_LAST`].
    pub fn agent_usage_unsettled(
        &self,
        device_id: &str,
        source: Option<Source>,
        unknown: Option<bool>,
    ) -> Result<bool, String> {
        self.agent_usage_unsettled_at(device_id, source, unknown, now_ms())
    }

    fn agent_usage_unsettled_at(
        &self,
        device_id: &str,
        source: Option<Source>,
        unknown: Option<bool>,
        now: u64,
    ) -> Result<bool, String> {
        let is_this = |owed: &OwedErasure| is_of(owed, device_id, source);
        let Some(mut owed) = self.settings().agent_usage_owed.into_iter().find(is_this) else {
            return Ok(false);
        };
        let lasted = |since, limit| Duration::from_millis(now.saturating_sub(since)) >= limit;
        let noted = owed.unknown_since;

        match unknown {
            Some(true) => owed.unknown_since = noted.or(Some(now)),
            Some(false) => owed.unknown_since = None,
            None => {}
        }

        let given_up = lasted(owed.since, ROWS_LAST)
            || (unknown == Some(true) && noted.is_some_and(|since| lasted(since, UNKNOWN_FOR)));

        // Most answers change nothing, and a save writes the keychain too.
        if !given_up && owed.unknown_since == noted {
            return Ok(false);
        }

        self.change_settings(|settings| {
            settings.agent_usage_owed.retain_mut(|kept| {
                if !is_this(kept) {
                    return true;
                }

                kept.unknown_since = owed.unknown_since;
                !given_up
            });

            Ok(())
        })?;

        Ok(given_up)
    }

    /// Signs one post to the backend's usage route (hex HMAC under the `agent_usage` domain), and nothing else ([`wire::judge`]). Rows only of
    /// what is ticked and while no deletion of them is owed, since one that comes later would take them; a deletion only while that very one is owed.
    pub fn sign_agent_usage(&self, payload: &str) -> Result<String, String> {
        let settings = self.settings();
        let wire::Asked {
            op,
            device_id,
            source,
        } = wire::judge(payload)
            .ok_or("the request is not one about what coding agents used on this computer")?;
        let owed = settings
            .agent_usage_owed
            .iter()
            .find(|owed| covers(owed, &device_id, source));
        let is_ticked = source.is_some_and(|source| ticked(&settings).contains_key(&source));
        let secret = match (op, owed) {
            (wire::Op::Clear, Some(owed)) if is_of(owed, &device_id, source) => owed.secret.clone(),
            (wire::Op::Days, None) if is_ticked => {
                let pairing = usable_pairing(&settings)?;

                if pairing.device_id != device_id {
                    return Err("the request is for another computer".into());
                }

                pairing.secret
            }
            _ => return Err("the switch for what coding agents used does not allow it".into()),
        };

        if secret.is_empty() {
            return Err("the pairing secret is unavailable: the keychain could not be read".into());
        }

        Ok(envelope::sign(&secret, Domain::AgentUsage, payload))
    }

    /// Reads the agents' logs for the days of `request` (JSON) and gives the rows as the backend takes them (JSON). It blocks, for minutes the first
    /// time: call it from a thread of its own. The error is one of a few fixed words, never a path or a line.
    pub fn agent_usage_read(&self, request: &str) -> Result<String, String> {
        self.agent_usage_read_in(request, |settings| {
            agent_folders(settings, |name| std::env::var_os(name))
        })
    }

    /// [`Self::agent_usage_read`] in the folders `folders` names, which a test sets.
    fn agent_usage_read_in(
        &self,
        request: &str,
        folders: impl FnOnce(&Settings) -> Folders,
    ) -> Result<String, String> {
        let request: ReadRequest = serde_json::from_str(request).map_err(|_| "invalid")?;
        let source = request.source;

        self.while_ticked(source, REPORT_WAITS, |settings, cancel| {
            read_days(request, || folders(settings).only(source.agents()), cancel)
        })
    }

    /// Reads what each agent used in the five-hour window of its plan that goes on now (JSON in and out): the window the request names the end of,
    /// else the one the logs settle. For the person's own page: no row of it is signed. As [`Self::agent_usage_read`] otherwise, but short, and
    /// `busy` when a longer reading does not end within seconds.
    pub fn agent_usage_windows(&self, request: &str) -> Result<String, String> {
        self.agent_usage_windows_in(request, |settings| {
            agent_folders(settings, |name| std::env::var_os(name))
        })
    }

    fn agent_usage_windows_in(
        &self,
        request: &str,
        folders: impl FnOnce(&Settings) -> Folders,
    ) -> Result<String, String> {
        self.while_ticked(Source::ClaudeAndCodex, WINDOW_WAITS, |settings, cancel| {
            read_windows(request, || folders(settings), cancel)
        })
    }

    /// Runs `read` in its turn, and gives its answer only if `source` was ticked all the while.
    fn while_ticked(
        &self,
        source: Source,
        patience: Duration,
        read: impl FnOnce(&Settings, &AtomicBool) -> Result<String, String>,
    ) -> Result<String, String> {
        let cancel = self.agent_usage_reading.begin(source, patience)?;
        let _running = Running(&self.agent_usage_reading);
        // Asked with the flag in place: a switch or a tick that goes off from here on ends the reading.
        let settings = self.settings();
        let since = *ticked(&settings).get(&source).ok_or("off")?;
        let answer = read(&settings, &cancel)?;

        if ticked(&self.settings()).get(&source) != Some(&since) {
            return Err("off".into());
        }

        Ok(answer)
    }
}

fn read_days(
    request: ReadRequest,
    folders: impl FnOnce() -> Folders,
    cancel: &AtomicBool,
) -> Result<String, String> {
    let days: Vec<token_usage::Day> = request
        .days
        .into_iter()
        .map(|RequestedDay { from, key, to }| token_usage::Day { from, to, key })
        .collect();
    let in_order = days.windows(2).all(|pair| pair[0].to <= pair[1].from);

    if days.is_empty()
        || days.len() > MOST_DAYS
        || !in_order
        || !days
            .iter()
            .all(|day| day.from < day.to && wire::is_date(&day.key))
    {
        return Err("invalid".into());
    }

    let prices = Prices::parse(&request.prices).ok_or("no_prices")?;

    token_usage::give_way();

    let used = token_usage::read(&token_usage::Request {
        folders: &folders(),
        days: &days,
        neore_sessions: &request.neore_sessions,
        prices: &prices,
        limits: Limits {
            time: LONGEST_READING,
            ..Limits::default()
        },
        cancel,
    })
    .map_err(word_of)?;

    let is_database_unread = used.unread_databases > 0;

    serde_json::to_string(&ReadAnswer {
        is_database_unread,
        days: if is_database_unread {
            Vec::new()
        } else {
            wire::days(&used.rows, &days)
        },
        unread_files: used.unread_files,
        unread_lines: used.unread_lines,
    })
    .map_err(|_| "invalid".into())
}

fn read_windows(
    request: &str,
    folders: impl FnOnce() -> Folders,
    cancel: &AtomicBool,
) -> Result<String, String> {
    let request: WindowsRequest = serde_json::from_str(request).map_err(|_| "invalid")?;
    let prices = Prices::parse(&request.prices).ok_or("no_prices")?;
    let folders = folders();

    token_usage::give_way();

    let read = |agent, asked: Option<AskedWindow>| -> Result<Option<UsedInWindow>, String> {
        let Some(AskedWindow { resets_at }) = asked else {
            return Ok(None);
        };
        let window = token_usage::read_window(&WindowRequest {
            agent,
            ends_at: resets_at,
            folders: &folders,
            prices: &prices,
            limits: Limits {
                time: LONGEST_WINDOW,
                ..Limits::default()
            },
            cancel,
        })
        .map_err(word_of)?;

        Ok(window.map(|window| UsedInWindow {
            from: window.from,
            models: wire::models(&window.usage.rows),
            to: window.to,
            unread_files: window.usage.unread_files,
            unread_lines: window.usage.unread_lines,
        }))
    };

    serde_json::to_string(&WindowsAnswer {
        claude: read(Agent::ClaudeCode, request.claude)?,
        codex: read(Agent::Codex, request.codex)?,
    })
    .map_err(|_| "invalid".into())
}

fn word_of(stopped: Stopped) -> &'static str {
    match stopped {
        Stopped::Cancelled => "cancelled",
        Stopped::OutOfTime => "out_of_time",
        Stopped::Busy => "busy",
    }
}

/// Where the agents keep their logs: as this app's own environment has it, and as the variables the person set here for all agents or for one of
/// them do. The reader counts a folder that is named twice once.
fn agent_folders(settings: &Settings, own: impl Fn(&str) -> Option<OsString>) -> Folders {
    let none = std::collections::BTreeMap::new();
    let mut folders = Folders::default();

    for agent in std::iter::once(&none).chain(settings.acp_agents.iter().map(|agent| &agent.env.0))
    {
        for global in [&none, &settings.acp_env.0] {
            let found = Folders::of(Platform::current(), |name| {
                agent
                    .get(name)
                    .or_else(|| global.get(name))
                    .map(OsString::from)
                    .or_else(|| own(name))
            });

            folders = folders.and(found);
        }
    }

    folders
}

#[cfg(test)]
#[path = "agent_usage_tests.rs"]
mod tests;
