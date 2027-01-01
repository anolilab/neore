//! The one place that says yes to an agent without a person: for a change of a file, in the first turn of a chat a run began, where the person ticked that rule.
//!
//! **One grant, one session.** It is opened only for the first prompt an agent's process gets, in a session that was started afresh for this run. What works in a session
//! may outlive its turn: a command left running, a sub-agent, a workflow whose requests do not say what started them. In a session that has nothing before the run,
//! whatever asks was begun by it. Of that the core knows what the signed calls say ([`Grants::announced`], [`Grants::prompt_came`]): the start names the switch, makes the
//! chat, loads and forks nothing, and this is the first message that came for it. That nobody typed one in the app's own window only the desktop can say
//! ([`OriginSession::is_first`]). A run into a chat that is there already waits for the person with everything.
//!
//! **It ends** with the agent's answer to the prompt, with a word or an answer of the person's in the turn, with a Stop, with the session, and with any change of the
//! settings that takes the switch, the approval or a rule from it ([`DeviceState::unattended_grants_hold`]). None is opened twice, since a call leaves once.
//!
//! **What it holds** is made before the prompt leaves, off the main thread: what git says of the worktree, read before the agent started and once more now
//! (`request_rules/git.rs`), and a look through the worktree (`request_rules/place.rs`). The worktree is the one the core's own list has for the session, never a
//! folder the desktop names. Without any of it there is no grant, and every request waits.
//!
//! **At each request** the change is judged and written into the computer's record (`runs.rs`), and then everything the yes rests on is asked for once more. What a rule
//! did not answer stands in the decision log, with the reason.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{json, Value};

use super::clock::Clock;
use super::{agent_known, agent_named};
use crate::acp::AcpConsent;
use crate::acp_call::OriginSession;
use crate::acp_sessions::SessionIdentity;
use crate::acp_worktree::consent_for_id;
use crate::engine::{now_ms, DeviceState};
use crate::envelope::CallOrigin;
use crate::login_path;
use crate::request_rules::{
    self, decide, Agent, Change, Decision, GitOutput, GitSettings, HomeFolders, Place, Request,
    Rules, Unavailable,
};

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

/// What is known of a session that was started for a run.
struct Known {
    /// The first message that came for it.
    first_prompt: Option<String>,
    /// From before its agent started.
    git: Option<GitSettings>,
    open: Option<Arc<Grant>>,
    /// The worktree as it is for the prompt of this call, which has not left yet.
    ready: Option<(String, Place)>,
    /// The call that started it, and the switch it was signed under.
    start: (String, String),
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
    /// What `change` makes of what is known of the session, if a run began it.
    fn with<T>(&self, session_id: &str, change: impl FnOnce(&mut Known) -> T) -> Option<T> {
        self.by_session
            .lock()
            .unwrap()
            .get_mut(session_id)
            .map(change)
    }

    /// A verified start names this session. `run`: the call and the switch of a run that makes its chat with it and asks for no saved session. Any other start of the same
    /// session takes that back; the same call again changes nothing.
    pub(crate) fn announced(&self, session_id: &str, run: Option<(&str, &str)>, is_open: bool) {
        let mut by_session = self.by_session.lock().unwrap();
        let run = run.map(|(call_id, switch_id)| (call_id.to_owned(), switch_id.to_owned()));

        match (by_session.get(session_id), run) {
            (Some(known), run) => {
                if run.as_ref() != Some(&known.start) {
                    by_session.remove(session_id);
                }
            }
            // An agent may be at work in it.
            (None, Some(start)) if !is_open => {
                by_session.insert(
                    session_id.to_owned(),
                    Known {
                        first_prompt: None,
                        git: None,
                        open: None,
                        ready: None,
                        start,
                    },
                );
            }
            (None, _) => {}
        }
    }

    /// A verified call brought a message for this session.
    pub(crate) fn prompt_came(&self, session_id: &str, call_id: &str) {
        self.with(session_id, |known| {
            known.first_prompt.get_or_insert_with(|| call_id.to_owned());
        });
    }

    /// No rule answers for the turn any more.
    pub fn end(&self, session_id: &str) {
        self.with(session_id, |known| {
            known.open = None;
            known.ready = None;
        });
    }

    /// The session is over.
    pub fn forget(&self, session_id: &str) {
        self.by_session.lock().unwrap().remove(session_id);
    }

    pub fn clear(&self) {
        self.by_session.lock().unwrap().clear();
    }

    fn opened(&self, session_id: &str, call_id: &str) -> Option<Arc<Grant>> {
        self.with(session_id, |known| known.open.clone())?
            .filter(|grant| grant.call_id == call_id)
    }

    fn all_open(&self) -> Vec<(String, Arc<Grant>)> {
        self.by_session
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(id, known)| Some((id.clone(), known.open.clone()?)))
            .collect()
    }

    fn is_open(&self, session_id: &str, grant: &Arc<Grant>) -> bool {
        self.opened(session_id, &grant.call_id)
            .is_some_and(|open| Arc::ptr_eq(&open, grant))
    }

    /// Whether the session was started for a run and has heard nothing yet.
    fn is_fresh(&self, session_id: &str) -> bool {
        self.with(session_id, |known| known.open.is_none()) == Some(true)
    }
}

impl DeviceState {
    /// The `PATH` with the git to ask about this session's worktree, before its agent starts and before its prompt: the person's own. `None` where nothing is to be asked, or
    /// it cannot be told which git is theirs. May ask the login shell: call it off the app's main thread.
    pub fn unattended_git_path(&self, session_id: &str) -> Option<String> {
        self.unattended_reads_git(session_id)
            .then(login_path::git_environments)?
            .and_then(|terminals| request_rules::git_path(&terminals))
    }

    /// Whether a run began the session, it has a worktree of its own, and a rule is on for its agent there.
    fn unattended_reads_git(&self, session_id: &str) -> bool {
        self.unattended_grants.is_fresh(session_id)
            && self
                .acp_sessions
                .expected(session_id)
                .or_else(|| Some(self.acp_sessions.get(session_id)?.identity))
                .is_some_and(|identity| self.ruled(&identity).is_some())
    }

    /// Takes what git printed in the session's worktree. Without a call the agent has not started yet, and a session that is open is refused: what an agent could have
    /// had a hand in is no first reading. With one its prompt is about to leave. Reads the worktree and may ask the login shell: call it off the app's main thread.
    pub fn unattended_git(&self, session_id: &str, call_id: Option<&str>, git: &GitOutput<'_>) {
        let identity = match call_id {
            None => self.acp_sessions.expected(session_id),
            Some(_) => self.acp_sessions.get(session_id).map(|open| open.identity),
        };
        let Some((_, root)) = identity.and_then(|identity| self.ruled(&identity)) else {
            return;
        };
        let read = home_folders(&root).and_then(|home| GitSettings::read(&root, git, &home));
        let grants = &self.unattended_grants;
        let Some(call_id) = call_id else {
            grants.with(session_id, |known| known.git = read);

            return;
        };
        let before = grants.with(session_id, |known| known.git.clone()).flatten();
        // It walks the worktree, so nothing is held meanwhile.
        let ready = before
            .zip(read)
            .map(|(before, now)| (call_id.to_owned(), Place::new(root, before.join(now))));

        grants.with(session_id, |known| known.ready = ready);
    }

    /// The prompt of a run leaves and is noted: from here on its rules answer, if it has any. In one that brings what others wrote none does: a rule would let whoever
    /// wrote it have files changed unasked.
    pub(crate) fn unattended_grant(&self, session: &OriginSession, origin: &CallOrigin) {
        let switch_id = origin.switch_id.as_str();
        let Some(open) = self.acp_sessions.get(session.session_id) else {
            return;
        };
        let Some((approval, root)) = self.ruled(&open.identity) else {
            return;
        };
        let place = if origin.brings_others_text() {
            Err("no rule answers in a run that brings what others wrote")
        } else {
            self.unattended_place(session, &approval, switch_id, &root)
        };

        match place {
            Ok(place) => {
                let grant = Arc::new(Grant {
                    agent: agent_named(&self.settings(), &approval.agent_key, session.agent_name),
                    call_id: session.call_id.to_owned(),
                    identity: open.identity,
                    place,
                    rules: approval.unattended_rules,
                    serial: open.serial,
                    switch_id: switch_id.to_owned(),
                });

                self.unattended_grants
                    .with(session.session_id, |known| known.open = Some(grant));
            }
            Err(why) => self.audit_rule(&approval.agent_key, "acp: a run", "ask", why, ""),
        }
    }

    /// The worktree as it was looked at for this very prompt, or why no rule answers in its turn.
    fn unattended_place(
        &self,
        session: &OriginSession,
        approval: &AcpConsent,
        switch_id: &str,
        root: &Path,
    ) -> Result<Place, &'static str> {
        const NOT_FIRST: &str = "rules answer only in the first message of a chat that a run began";

        let mut by_session = self.unattended_grants.by_session.lock().unwrap();
        let known = by_session.get_mut(session.session_id).ok_or(NOT_FIRST)?;

        if !session.is_first || known.first_prompt.as_deref() != Some(session.call_id) {
            return Err(NOT_FIRST);
        }

        if known.start.1 != switch_id || approval.starts_unattended.as_deref() != Some(switch_id) {
            return Err("the run was started under an earlier switch");
        }

        known
            .ready
            .take()
            .filter(|(call_id, place)| call_id == session.call_id && place.root() == root)
            .map(|(_, place)| place)
            .ok_or("what git reads here could not be told for certain")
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
        let agent_key = &grant.identity.agent_key;

        match self.unattended_judge(session_id, &grant, params) {
            Ok(allowed) => {
                let path = &allowed.change.path;

                self.audit_rule(
                    agent_key,
                    &format!("acp: change {path}"),
                    "rule",
                    "allowed by your rule",
                    path,
                );

                Some(allowed)
            }
            Err(why) => {
                self.audit_rule(agent_key, "acp: a request", "ask", why, "");

                None
            }
        }
    }

    fn unattended_judge(
        &self,
        session_id: &str,
        grant: &Arc<Grant>,
        params: &Value,
    ) -> Result<Allowed, &'static str> {
        const ENDED: &str = "the run, its switch or its rule ended";

        let rules = self.rules_now(session_id, grant).ok_or(ENDED)?;
        let request = Request {
            agent: grant.agent,
            is_whole: true,
            own_tool: None,
            params,
        };
        let (change, option_id) = match decide(rules, &request, &grant.place) {
            Decision::Allow {
                change: Some(change),
                option_id,
            } => (change, option_id),
            Decision::Allow { change: None, .. } => return Err("it is not a change of a file"),
            Decision::Ask(why) => return Err(why.words()),
        };

        self.unattended_runs
            .changes(&grant.call_id, change.clone(), Clock::read())
            .map_err(|error| {
                eprintln!("[device-core] a change was not recorded, so it waits: {error}");

                "the change could not be written into this computer's record"
            })?;

        #[cfg(test)]
        tests::run_before_last_look(self);

        // The look at the file and the record took their time. Whatever ended meanwhile, the record then names one more than the agent got.
        self.rules_now(session_id, grant)
            .filter(|rules| rules.change_files)
            .map(|_| Allowed { change, option_id })
            .ok_or(ENDED)
    }

    /// The rules that are on both when the prompt left and now, while all else the grant rests on still stands. The grant itself is asked last: whatever takes something
    /// from it ends it.
    fn rules_now(&self, session_id: &str, grant: &Arc<Grant>) -> Option<Rules> {
        let rules = self.rules_left(grant)?;

        (self.acp_sessions.still_open(session_id, grant.serial)
            && self.unattended_grants.is_open(session_id, grant))
        .then_some(rules)
    }

    fn rules_left(&self, grant: &Grant) -> Option<Rules> {
        let (approval, _) = self.ruled(&grant.identity)?;

        (approval.starts_unattended.as_deref() == Some(&grant.switch_id))
            .then(|| grant.rules.and(approval.unattended_rules))
    }

    /// The settings changed: ends every grant whose switch, approval or worktree is gone, or that lost a rule. One that is ticked again does not bring it back. Called
    /// under the save lock.
    pub(crate) fn unattended_grants_hold(&self) {
        for (session_id, grant) in self.unattended_grants.all_open() {
            if self.rules_left(&grant) != Some(grant.rules) {
                self.unattended_grants.end(&session_id);
            }
        }
    }

    /// Whether the grant of this call still stands. Asked on the app's main thread, on which every setting is changed, right before a yes goes to the agent: it was judged
    /// on another one, and may have come to nothing on the way.
    pub fn unattended_grant_stands(&self, session_id: &str, call_id: &str) -> bool {
        self.unattended_grants.opened(session_id, call_id).is_some()
    }

    /// No rule answers for the turn any more, though it may go on: the agent answered, or the person put words of their own into it.
    pub fn unattended_rules_end(&self, session_id: &str) {
        self.unattended_grants.end(session_id);
    }

    /// Why each rule would answer nothing for this agent. `agent_name`: what it called itself, where it has started.
    pub fn unattended_rules_of(&self, agent_key: &str, agent_name: Option<&str>) -> Unavailable {
        Unavailable::of(agent_known(&self.settings(), agent_key, agent_name))
    }

    fn audit_rule(&self, agent_key: &str, tool: &str, decision: &str, status: &str, detail: &str) {
        let label = self
            .settings()
            .acp_agents
            .into_iter()
            .find(|agent| agent.key == agent_key)
            .map(|agent| agent.label);
        let status = match decision {
            "ask" => format!("no rule answered: {status}"),
            _ => status.to_owned(),
        };

        self.audit(json!({
            "at": now_ms(), "decision": decision, "detail": detail, "status": status, "thread": label, "tool": tool,
        }));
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

fn home_folders(root: &Path) -> Option<HomeFolders> {
    let own = HomeFolders {
        home: request_rules::git_home(cfg!(windows), |name| std::env::var_os(name))?,
        xdg_config: std::env::var_os("XDG_CONFIG_HOME")
            .filter(|folder| !folder.is_empty())
            .map(PathBuf::from),
    };

    request_rules::home_folders(&login_path::git_environments()?, &own, root)
}

#[cfg(test)]
mod tests;
