//! Work that starts while nobody is there: a schedule, a webhook, an event or a pull request watch of the person's own starts a coding agent here.
//!
//! The person switches it on for one approved agent in one folder, in this computer's window and nowhere else. The switch is a field of that approval
//! ([`AcpConsent::starts_unattended`]), so whatever ends the approval ends it too. A run names the id of the switch-on it was signed under, is judged when its
//! call arrives and again right before the agent gets the prompt, and is noted here ([`runs`]) before it leaves.

use serde::Deserialize;
use serde_json::{json, Value};

use crate::acp::AcpConsent;
use crate::acp_worktree::{consent_for, consent_for_id};
use crate::engine::{now_ms, validate_roots, DeviceState};
use crate::envelope::{CallOrigin, OriginKind};
use crate::store::Settings;

pub mod runs;

/// The fixed reasons a run is refused with. The backend matches them, so they are tokens, not sentences.
pub const OFF: &str = "unattended_off";
/// A server's agents are not started this way.
pub const NOT_HERE: &str = "unattended_not_here";
/// Its time was over before the agent could get it.
pub const LATE: &str = "unattended_late";
/// [`runs::MAX_A_DAY`] left in the last 24 hours, or nobody can say how many did.
pub const DAY_FULL: &str = "unattended_day_full";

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

/// The switch of one approved agent in one folder.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnattendedUpdate {
    pub agent_key: String,
    pub folder_id: String,
    pub allowed: bool,
}

impl UnattendedUpdate {
    /// `names_pairing`: the update says which pairing the person said yes under.
    pub(crate) fn apply(&self, settings: &mut Settings, names_pairing: bool) -> Result<(), String> {
        let consent = settings.acp_consents.iter_mut().find(|consent| {
            consent.agent_key == self.agent_key && consent.folder_id == self.folder_id
        });

        if !self.allowed {
            // An approval that is gone took its switch with it.
            if let Some(consent) = consent {
                consent.starts_unattended = None;
            }

            return Ok(());
        }

        if !names_pairing {
            return Err("starts without you are turned on from the device window, which names the pairing it read".into());
        }

        let consent = consent.ok_or("that agent is not approved for that folder")?;

        if consent.starts_unattended.is_none() {
            consent.starts_unattended = Some(switch_id()?);
        }

        Ok(())
    }
}

/// The id of one switch-on: a call signed under an earlier one is refused.
pub(crate) fn switch_id() -> Result<String, String> {
    crate::random::hex::<16>().map_err(|_| "no random number could be read".to_owned())
}

/// The switches that are on, for the manifest: ids only.
pub(crate) fn reported(settings: &Settings) -> Vec<Value> {
    settings
        .acp_consents
        .iter()
        .filter_map(|consent| {
            let switch_id = consent.starts_unattended.as_ref()?;

            Some(json!({
                "agentKey": consent.agent_key, "folderId": consent.folder_id, "switchId": switch_id,
            }))
        })
        .collect()
}

/// The approval whose switch the call was signed under, when it is still on and covers that place.
fn approval(settings: &Settings, switch_id: &str, at: &OriginPlace) -> Option<AcpConsent> {
    let is_on = |consent: &AcpConsent| consent.starts_unattended.as_deref() == Some(switch_id);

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

impl DeviceState {
    /// Why a run may not start or go on now, or `None` when it may.
    pub(crate) fn unattended_refusal(
        &self,
        settings: &Settings,
        origin: &CallOrigin,
        at: &OriginPlace,
    ) -> Option<&'static str> {
        let now = now_ms();

        if approval(settings, &origin.switch_id, at).is_none() {
            return Some(OFF);
        }

        if origin.leave_by.is_none_or(|leave_by| now >= leave_by) {
            return Some(LATE);
        }

        self.unattended_runs.is_full(now).then_some(DAY_FULL)
    }

    /// Notes that a run's prompt leaves. An error means it is not on disk, and the prompt must stay.
    pub(crate) fn unattended_leaves(
        &self,
        origin: &CallOrigin,
        at: &OriginPlace,
        native_session_id: &str,
    ) -> Result<(), String> {
        let approval = approval(&self.settings(), &origin.switch_id, at)
            .ok_or("the approval of its folder is gone")?;
        let source = origin
            .source
            .ok_or("the run does not say what started it")?;

        self.unattended_runs.leaves(runs::Run {
            agent_key: approval.agent_key,
            at: now_ms(),
            changes: Vec::new(),
            folder_id: approval.folder_id,
            name: origin.name.clone(),
            session_id: native_session_id.to_owned(),
            source,
        })
    }
}

#[cfg(test)]
mod tests;
