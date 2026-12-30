//! Work that starts while nobody is there: a schedule, a webhook, an event or a pull request watch of the person's own starts a coding agent here.
//!
//! The person switches it on for one approved agent in one folder, in this computer's window and nowhere else. The switch is a field of that approval
//! ([`AcpConsent::starts_unattended`]), so whatever ends the approval ends it too. A run names the id of the switch-on it was signed under, is judged when its
//! call arrives and again right before the agent gets the prompt, and is noted here ([`runs`]) before it leaves.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::acp::{first_party, AcpConsent};
use crate::acp_worktree::{consent_for, consent_for_id};
use crate::engine::{validate_roots, DeviceState};
use crate::envelope::{CallOrigin, OriginKind};
use crate::request_rules::{Agent, Rules, Unavailable};
use crate::store::Settings;

use clock::Clock;

pub mod clock;
pub mod grants;
pub mod runs;

/// The fixed reasons a run is refused with. The backend matches them, so they are tokens, not sentences.
pub const OFF: &str = "unattended_off";
/// A server's agents are not started this way.
pub const NOT_HERE: &str = "unattended_not_here";
/// Its time was over before the agent could get it.
pub const LATE: &str = "unattended_late";
/// [`runs::MAX_A_DAY`] left in the last 24 hours, or nobody can say how many did.
pub const DAY_FULL: &str = "unattended_day_full";

/// [`runs::MAX_OTHERS_A_DAY`] of those that bring what others wrote left in the last 24 hours.
pub const OTHERS_FULL: &str = "unattended_others_full";

/// Where a call that nobody typed is to run, as far as is known when it is judged.
pub enum OriginPlace<'a> {
    /// A send names its session alone.
    Any,
    /// The pair a start names.
    Approval {
        agent_key: &'a str,
        folder_id: &'a str,
    },
    /// The folder a session runs in, resolved; `None` when it is not there any more.
    Folder {
        agent_key: &'a str,
        canonical: Option<String>,
    },
}

impl<'a> OriginPlace<'a> {
    /// The place of a running session. Resolves the folder, so it is made before a lock is taken, and only for the kind that is switched on by folder.
    pub fn of_session(origin: &CallOrigin, agent_key: &'a str, folder: &str) -> Self {
        match origin.kind {
            OriginKind::ApiKey => OriginPlace::Any,
            OriginKind::Unattended => OriginPlace::Folder {
                agent_key,
                canonical: validate_roots(&[folder.to_owned()])
                    .ok()
                    .and_then(|mut folders| folders.pop()),
            },
        }
    }
}

/// The switch of one approved agent in one folder, and what the agent may do under it without asking.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnattendedUpdate {
    pub agent_key: String,
    pub folder_id: String,
    pub allowed: bool,
    /// What the agent called itself when it was last started, as the app's main process knows it: which rules an agent can have goes by that.
    pub agent_name: Option<String>,
    /// All three as they are to be, for a switch that is on already; left out, they stay as they are.
    pub rules: Option<Rules>,
    /// Whether what brings text of others may start it too, for a switch that is on already; left out, that stays as it is.
    pub from_others: Option<bool>,
}

impl UnattendedUpdate {
    /// `names_pairing`: the update says which pairing the person said yes under.
    pub(crate) fn apply(&self, settings: &mut Settings, names_pairing: bool) -> Result<(), String> {
        let agent = agent_known(settings, &self.agent_key, self.agent_name.as_deref());
        let consent = settings.acp_consents.iter_mut().find(|consent| {
            consent.agent_key == self.agent_key && consent.folder_id == self.folder_id
        });

        if !self.allowed {
            // An approval that is gone took its switch with it.
            if let Some(consent) = consent {
                consent.end_unattended();
            }

            return Ok(());
        }

        if !names_pairing {
            return Err("starts without you are turned on from the device window, which names the pairing it read".into());
        }

        let consent = consent.ok_or("that agent is not approved for that folder")?;

        // A yes to what stands under the switch is not a yes to being started.
        if (self.rules.is_some() || self.from_others.is_some())
            && consent.starts_unattended.is_none()
        {
            return Err("let the agent be started without you first".into());
        }

        if let Some(from_others) = self.from_others {
            consent.starts_from_others = match (from_others, consent.starts_from_others.take()) {
                (false, _) => None,
                (true, Some(id)) => Some(id),
                (true, None) => Some(crate::envelope::new_switch_id()?),
            };
        }

        if let Some(rules) = self.rules {
            // A yes to it would promise what does not happen. One that is on already stays: it answers nothing.
            if let Some(reason) =
                Unavailable::of(agent).refusal(rules.without(consent.unattended_rules))
            {
                return Err(reason.into());
            }

            consent.unattended_rules = rules;
        } else if consent.starts_unattended.is_none() {
            consent.starts_unattended = Some(crate::envelope::new_switch_id()?);
        }

        Ok(())
    }
}

/// Whose requests an agent's are, by its program and the name it gives.
fn agent_named(settings: &Settings, agent_key: &str, name: &str) -> Agent {
    let is_first_party = settings
        .acp_agents
        .iter()
        .find(|agent| agent.key == agent_key)
        .is_some_and(|agent| first_party(&agent.command, &agent.args));

    Agent::of(name, is_first_party)
}

/// The same of an agent that may not have started yet (`None`): only Neore's own is known before.
fn agent_known(settings: &Settings, agent_key: &str, name: Option<&str>) -> Option<Agent> {
    let agent = agent_named(settings, agent_key, name.unwrap_or_default());

    (name.is_some() || agent == Agent::Neore).then_some(agent)
}

impl AcpConsent {
    /// Nothing starts the agent here without the person any more, and nothing is allowed in advance.
    pub(crate) fn end_unattended(&mut self) {
        self.starts_from_others = None;
        self.starts_unattended = None;
        self.unattended_rules = Rules::default();
    }
}

/// What a run left, in numbers ([`DeviceState::unattended_counts`]).
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCounts {
    /// Files a rule allowed it to change. Each counts once.
    pub changed: usize,
    /// How many more worktrees its folder takes.
    pub places_left: usize,
    /// How many it has, this one counted.
    pub places_taken: usize,
    /// Those of them something runs later without asking.
    pub run_later: usize,
}

/// The switches that are on, for the manifest: ids only.
pub(crate) fn reported(settings: &Settings) -> Vec<Value> {
    settings
        .acp_consents
        .iter()
        .filter_map(|consent| {
            let switch_id = consent.starts_unattended.as_ref()?;
            let mut entry = json!({
                "agentKey": consent.agent_key, "folderId": consent.folder_id, "switchId": switch_id,
            });

            if let Some(others) = &consent.starts_from_others {
                entry["othersSwitchId"] = json!(others);
            }

            Some(entry)
        })
        .collect()
}

/// The approval whose switch the call was signed under, when it is still on and covers that place.
fn approval(settings: &Settings, origin: &CallOrigin, at: &OriginPlace) -> Option<AcpConsent> {
    let is_on = |consent: &AcpConsent| {
        // Never without the first switch, whatever the file says.
        let switch = consent.starts_unattended.as_ref().and_then(|own| {
            if origin.brings_others_text() {
                consent.starts_from_others.as_ref()
            } else {
                Some(own)
            }
        });

        switch.is_some_and(|id| *id == origin.switch_id)
    };

    match at {
        OriginPlace::Any => settings
            .acp_consents
            .iter()
            .find(|consent| is_on(consent))
            .cloned(),
        OriginPlace::Approval {
            agent_key,
            folder_id,
        } => consent_for_id(settings, Some(agent_key), folder_id, None).map(|root| root.consent),
        OriginPlace::Folder {
            agent_key,
            canonical,
        } => consent_for(settings, agent_key, canonical.as_deref()?).map(|root| root.consent),
    }
    .filter(is_on)
}

/// Far more calls than come in a day.
const MAX_DEADLINES: usize = 1000;

/// Until when the prompt of each call has to leave, by the clock that cannot be set, from when the call came: a time on the wall that goes back gives a run no
/// second chance.
#[derive(Default)]
pub struct Deadlines {
    by_call: Mutex<HashMap<String, u64>>,
}

impl Deadlines {
    /// The first time a call comes counts. `issued_at` is the backend's clock, as `leave_by` is: no more time is left than it gave.
    pub(crate) fn received(&self, call_id: &str, leave_by: u64, issued_at: u64, clock: Clock) {
        let left = leave_by
            .saturating_sub(clock.wall)
            .min(leave_by.saturating_sub(issued_at));
        let mut by_call = self.by_call.lock().unwrap();

        // Kept beyond its time, so the same call does not get a new one.
        by_call.retain(|_, until| clock.up < until.saturating_add(crate::envelope::RUN_AHEAD_MS));

        if by_call.contains_key(call_id) {
            return;
        }

        // A call is kept before anything else is judged of it. Past the most, the one that is over first goes, and counts as over.
        if by_call.len() >= MAX_DEADLINES {
            let first = by_call.iter().min_by_key(|(_, until)| **until);

            if let Some(first) = first.map(|(id, _)| id.clone()) {
                by_call.remove(&first);
            }
        }

        by_call.insert(call_id.to_owned(), clock.up.saturating_add(left));
    }

    /// Whether the time is over, or the call never came.
    fn is_over(&self, call_id: &str, clock: Clock) -> bool {
        self.by_call
            .lock()
            .unwrap()
            .get(call_id)
            .is_none_or(|until| clock.up >= *until)
    }
}

impl DeviceState {
    /// Why a run may not start or go on now, or `None` when it may.
    pub(crate) fn unattended_refusal(
        &self,
        settings: &Settings,
        call_id: &str,
        origin: &CallOrigin,
        at: &OriginPlace,
    ) -> Option<&'static str> {
        let clock = Clock::read();

        if approval(settings, origin, at).is_none() {
            return Some(OFF);
        }

        if origin
            .leave_by
            .is_none_or(|leave_by| clock.wall >= leave_by)
            || self.unattended_deadlines.is_over(call_id, clock)
        {
            return Some(LATE);
        }

        self.unattended_runs
            .refusal(origin.brings_others_text(), clock)
    }

    /// What the backend is told of a run as its turn ends: numbers alone, since the names of files stay here. `None` for one whose prompt never left.
    pub fn unattended_counts(&self, call_id: &str) -> Option<RunCounts> {
        let run = self.unattended_runs.run_of(call_id, Clock::read())?;
        let settings = self.settings();
        let changed: HashSet<&str> = run
            .changes
            .iter()
            .map(|change| change.path.as_str())
            .collect();
        let run_later: HashSet<&str> = run
            .changes
            .iter()
            .filter(|change| change.runs_later)
            .map(|change| change.path.as_str())
            .collect();

        Some(RunCounts {
            changed: changed.len(),
            places_left: crate::acp_worktree::places_left(&settings, &run.folder_id),
            places_taken: crate::acp_worktree::places_taken(&settings, &run.folder_id),
            run_later: run_later.len(),
        })
    }

    /// Notes that a run's prompt leaves. An error means it is not on disk, and the prompt must stay.
    pub(crate) fn unattended_leaves(
        &self,
        origin: &CallOrigin,
        at: &OriginPlace,
        call_id: &str,
        native_session_id: &str,
    ) -> Result<(), String> {
        let settings = self.settings();
        let approval =
            approval(&settings, origin, at).ok_or("the approval of its folder is gone")?;
        let pairing = settings.pairing.ok_or("this computer is not paired")?;
        let source = origin
            .source
            .ok_or("the run does not say what started it")?;

        self.unattended_runs.leaves(
            runs::Run {
                agent_key: approval.agent_key,
                call_id: call_id.to_owned(),
                changes: Vec::new(),
                folder_id: approval.folder_id,
                name: origin.name.clone(),
                session_id: native_session_id.to_owned(),
                source,
            },
            &pairing.device_id,
            Clock::read(),
        )
    }
}

#[cfg(test)]
mod tests;
