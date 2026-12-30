//! The one place that says yes to an agent without a person: for a change of a file, in one turn of a run nobody is there for, where the person ticked that rule.
//!
//! **One grant, one turn.** It is opened in the step in which the prompt leaves ([`DeviceState::origin_prompt_leaves`]), under the id of the call that brought it, and
//! a call leaves once. It ends with the turn, with a Stop and with the session: each of them has the waiting requests cancelled here
//! ([`DeviceState::acp_permission_cancel_session`]). So a turn the person typed, a key's, and one the agent goes on with by itself have none. The desktop says of a
//! request which call its turn came with, and of one that cannot be tied to the turn it says nothing: that one waits.
//!
//! **What it holds** is made before the prompt leaves, off the main thread: what git says of the worktree, read before the agent started and once more now
//! (`request_rules/git.rs`), and a look through the worktree (`request_rules/place.rs`). The worktree is the one the core's own list has for the session, never a
//! folder the desktop names. Without any of it there is no grant, and every request waits.
//!
//! **At each request** the switch, the rule and the session are asked for again, the change is judged, and it is written into the computer's record
//! (`runs.rs`). Only then is the answer given. Why a request waits is not told: it waits as it always did.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Value};

use super::clock::Clock;
use crate::acp::{first_party, AcpConsent};
use crate::acp_call::OriginSession;
use crate::acp_sessions::SessionIdentity;
use crate::acp_worktree::consent_for_id;
use crate::engine::{now_ms, DeviceState};
use crate::request_rules::{
    decide, Agent, Change, Decision, GitOutput, GitSettings, HomeFolders, Place, Request, Rules,
    Unavailable,
};
use crate::sandbox;

/// What a rule may answer in one turn.
struct Grant {
    agent: Agent,
    call_id: String,
    identity: SessionIdentity,
    place: Place,
    /// As they were when the prompt left: one that is ticked later is for the next run.
    rules: Rules,
    /// Of the session it is for (`acp_sessions.rs`).
    serial: u64,
    /// Of the switch the run was started under.
    switch_id: String,
}

/// What is known of one session.
#[derive(Default)]
struct Known {
    /// From before its agent started.
    git: GitSettings,
    open: Option<Arc<Grant>>,
    /// The worktree as it is for the prompt of this call, which has not left yet.
    ready: Option<(String, Place)>,
}

#[derive(Default)]
pub struct Grants {
    by_session: Mutex<HashMap<String, Known>>,
}

/// A request a rule answered.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Allowed {
    pub change: Change,
    /// The agent's own option for "yes, this once".
    pub option_id: String,
}

impl Grants {
    /// No rule answers for the turn any more.
    pub fn end(&self, session_id: &str) {
        if let Some(known) = self.by_session.lock().unwrap().get_mut(session_id) {
            known.open = None;
            known.ready = None;
        }
    }

    /// The session is over.
    pub fn forget(&self, session_id: &str) {
        self.by_session.lock().unwrap().remove(session_id);
    }

    pub fn clear(&self) {
        self.by_session.lock().unwrap().clear();
    }

    fn opened(&self, session_id: &str, call_id: &str) -> Option<Arc<Grant>> {
        self.by_session
            .lock()
            .unwrap()
            .get(session_id)?
            .open
            .clone()
            .filter(|grant| grant.call_id == call_id)
    }

    fn is_still_open(&self, session_id: &str, grant: &Arc<Grant>) -> bool {
        self.opened(session_id, &grant.call_id)
            .is_some_and(|open| Arc::ptr_eq(&open, grant))
    }
}

impl DeviceState {
    /// Whether what git says is to be read for this session: it has a worktree of its own, and a rule is on for its agent there. Asked before the agent starts, and
    /// before each prompt of a run.
    pub fn unattended_reads_git(&self, session_id: &str) -> bool {
        self.acp_sessions
            .expected(session_id)
            .or_else(|| Some(self.acp_sessions.get(session_id)?.identity))
            .is_some_and(|identity| self.ruled(&identity).is_some())
    }

    /// Takes what git printed in the session's worktree. Without a call the agent has not started yet, and a session that is open is refused: what an agent could have
    /// had a hand in is no first reading. With one its prompt is about to leave. Reads the worktree: call it off the app's main thread.
    pub fn unattended_git(&self, session_id: &str, call_id: Option<&str>, git: &GitOutput<'_>) {
        let identity = match call_id {
            None => self.acp_sessions.expected(session_id),
            Some(_) => self.acp_sessions.get(session_id).map(|open| open.identity),
        };
        let Some((_, root)) = identity.and_then(|identity| self.ruled(&identity)) else {
            return;
        };
        let read = home_folders().and_then(|home| GitSettings::read(&root, git, &home));

        if read.is_none() {
            eprintln!("[device-core] git did not say all of a worktree, so no rule answers there");
        }

        let grants = &self.unattended_grants.by_session;
        let Some(call_id) = call_id else {
            let mut by_session = grants.lock().unwrap();

            by_session.remove(session_id);

            if let Some(git) = read {
                by_session.insert(
                    session_id.to_owned(),
                    Known {
                        git,
                        ..Known::default()
                    },
                );
            }

            return;
        };
        let before = grants
            .lock()
            .unwrap()
            .get(session_id)
            .map(|known| known.git.clone());
        // It walks the worktree, so nothing is held meanwhile.
        let ready = before
            .zip(read)
            .map(|(before, now)| Place::new(root, before.join(now)));

        if let Some(known) = grants.lock().unwrap().get_mut(session_id) {
            known.ready = ready.map(|place| (call_id.to_owned(), place));
        }
    }

    /// The prompt of a run leaves and is noted: from here on its rules answer, if it has any.
    pub(crate) fn unattended_grant(&self, session: &OriginSession, switch_id: &str) {
        let Some(open) = self.acp_sessions.get(session.session_id) else {
            return;
        };
        let Some((approval, root)) = self.ruled(&open.identity) else {
            return;
        };
        let agent = self.agent_named(&approval.agent_key, session.agent_name);
        let mut by_session = self.unattended_grants.by_session.lock().unwrap();
        let Some(known) = by_session.get_mut(session.session_id) else {
            return;
        };
        let ready = known.ready.take().filter(|(call_id, place)| {
            call_id == session.call_id
                && place.root() == root
                && approval.starts_unattended.as_deref() == Some(switch_id)
        });

        known.open = ready.map(|(call_id, place)| {
            Arc::new(Grant {
                agent,
                call_id,
                identity: open.identity,
                place,
                rules: approval.unattended_rules,
                serial: open.serial,
                switch_id: switch_id.to_owned(),
            })
        });
    }

    /// Whether a rule answers this request (the parameters as the agent sent them), of the turn that came with this call. `Some` only once the change is in the
    /// record. Reads the disk: call it off the app's main thread.
    pub fn unattended_allows(
        &self,
        session_id: &str,
        call_id: &str,
        params: &Value,
    ) -> Option<Allowed> {
        let grant = self.unattended_grants.opened(session_id, call_id)?;
        let (approval, _) = self.ruled(&grant.identity)?;

        if approval.starts_unattended.as_deref() != Some(&grant.switch_id)
            || !self.acp_sessions.still_open(session_id, grant.serial)
        {
            return None;
        }

        let request = Request {
            agent: grant.agent,
            is_whole: true,
            own_tool: None,
            params,
        };
        let Decision::Allow {
            change: Some(change),
            option_id,
        } = decide(
            grant.rules.and(approval.unattended_rules),
            &request,
            &grant.place,
        )
        else {
            return None;
        };

        if let Err(error) = self
            .unattended_runs
            .changes(call_id, change.clone(), Clock::read())
        {
            eprintln!("[device-core] a change was not recorded, so it waits: {error}");

            return None;
        }

        // The turn can have ended while the file was looked at. The record then names one more than the agent got.
        if !self.unattended_grants.is_still_open(session_id, &grant) {
            return None;
        }

        let label = self
            .settings()
            .acp_agents
            .into_iter()
            .find(|agent| agent.key == approval.agent_key)
            .map(|agent| agent.label);

        self.audit(json!({
            "at": now_ms(), "decision": "rule", "detail": change.path, "status": "allowed by your rule",
            "thread": label, "tool": format!("acp: change {}", change.path),
        }));

        Some(Allowed { change, option_id })
    }

    /// No rule answers for the turn any more, though it goes on: the person put words of their own into it.
    pub fn unattended_rules_end(&self, session_id: &str) {
        self.unattended_grants.end(session_id);
    }

    /// Why each rule would answer nothing for this agent. `agent_name`: what it called itself, where it has started.
    pub fn unattended_rules_of(&self, agent_key: &str, agent_name: Option<&str>) -> Unavailable {
        let agent = self.agent_named(agent_key, agent_name.unwrap_or_default());

        // Neore's own is known before it starts.
        Unavailable::of((agent_name.is_some() || agent == Agent::Neore).then_some(agent))
    }

    fn agent_named(&self, agent_key: &str, name: &str) -> Agent {
        let is_first_party = self
            .settings()
            .acp_agents
            .iter()
            .find(|agent| agent.key == agent_key)
            .is_some_and(|agent| first_party(&agent.command, &agent.args));

        Agent::of(name, is_first_party)
    }

    /// The approval of a session that has a worktree of its own, and that worktree, when a rule is on for it.
    fn ruled(&self, identity: &SessionIdentity) -> Option<(AcpConsent, PathBuf)> {
        let worktree_id = identity.worktree_id.as_deref()?;
        let root = consent_for_id(
            &self.settings(),
            Some(&identity.agent_key),
            &identity.folder_id,
            Some(worktree_id),
        )?;
        let is_ruled =
            root.consent.starts_unattended.is_some() && root.consent.unattended_rules.any();
        let path = Path::new(root.path()).to_owned();

        is_ruled.then_some((root.consent, path))
    }
}

fn home_folders() -> Option<HomeFolders> {
    let xdg_config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|folder| !folder.is_empty())
        .map(PathBuf::from);

    Some(HomeFolders {
        home: sandbox::home()?,
        xdg_config,
    })
}

#[cfg(test)]
mod tests;
