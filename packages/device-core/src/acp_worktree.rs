//! Worktrees of a shared folder: the folder's own switch, the registry of the worktrees the desktop made, and the one
//! function that turns the folder a session names into the approval that covers it ([`consent_for`]).
//!
//! A person approves a coding agent for a folder, and nothing else. A worktree sits beside that folder, outside the
//! approval, so it is covered only through the folder: the folder's `worktrees` switch (set in the local window, off
//! unless the person turned it on) and a registry entry the desktop made after git created the folder. Neither the page
//! nor a signed call can write them: the switch changes through `settings_update`, the registry through
//! [`DeviceState::acp_worktree_register`] and [`DeviceState::acp_worktree_unregister`], which only the main process
//! reaches. A registry entry never carries a path from outside: the core makes it from the approved folder and the id,
//! and checks on disk that the folder is the linked worktree of that repository.

use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::acp::AcpConsent;
use crate::actions::now_ms;
use crate::engine::DeviceState;
use crate::project_settings::files::TrustedFiles;
use crate::store::Settings;

/// The most worktrees this computer registers, and the most for one folder.
pub(crate) const MAX_WORKTREES: usize = 100;
pub(crate) const MAX_PER_FOLDER: usize = 10;
/// Of those, the ones a run that brings text others wrote leaves free: its worktree stays while anything is in it, so senders could fill the folder
/// for the person's own runs. The backend holds the same number (`acp/lib/run-facts.ts`, whose test reads this).
const PLACES_KEPT_FROM_OTHERS: usize = 2;
/// The folder that holds a repository's worktrees, beside the repository: `<repo>` + this.
const CONTAINER_SUFFIX: &str = ".neore-worktrees";
const BRANCH_MAX_BYTES: usize = 100;
const THREAD_ID_MAX: usize = 128;
/// A linked worktree's `.git` file is one line; anything longer is not one.
const GIT_FILE_MAX_BYTES: u64 = 4096;
const REFUSED: &str = "that worktree is not one this computer can register";
/// The phrases a start that asks for a worktree is refused with. The backend keeps a fixed list of the same texts
/// (`backend/lunora/acp/lib/worktree.ts`), pinned to this file by a test: change both together.
pub(crate) const START_INVALID: &str = "a start's worktree is not valid";
pub(crate) const START_ON_SERVER: &str = "worktrees are not available on a server";
pub(crate) const START_OFF: &str = "worktrees are off for that folder";
pub(crate) const START_TOO_MANY: &str = "too many worktrees; remove one first";
pub(crate) const START_OTHER_THREAD: &str = "that worktree belongs to another thread";

/// What the person switched on for one approved folder, set in the local window. Every switch is off by default, and an
/// old settings file has none.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderFeatures {
    /// The person trusts what this project tells coding agents to run by itself (`project_settings.rs`). Set by its own question in the local
    /// window ([`AcpUpdate::TrustProject`](crate::acp::AcpUpdate)), never by [`FolderFeaturesUpdate`].
    #[serde(default)]
    pub agent_settings: bool,
    /// File checkpoints of a coding thread's turns may be recorded and restored for this folder (the desktop's `checkpoints/`).
    #[serde(default)]
    pub checkpoints: bool,
    /// This computer's own window may show the files of an open thread of this folder (`folder_view.rs`, read-only).
    #[serde(default)]
    pub files: bool,
    /// Coding-agent threads of this folder may run in a worktree of their own.
    #[serde(default)]
    pub worktrees: bool,
}

/// One git worktree the desktop made for a thread, as the core knows it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpWorktree {
    pub branch: String,
    /// The device and inode of the container folder, as decimal text: the folder this app made.
    pub container_dev: String,
    pub container_ino: String,
    pub created_at: u64,
    /// The approved folder's id: the registry belongs to the folder, not to an agent.
    pub folder_id: String,
    /// Eight lower-case hex digits; also the folder's name.
    pub id: String,
    /// Canonical, made here from the approved folder and the id.
    pub path: String,
    /// Git is deleting the folder, or stopped halfway: no session runs there, and it takes none of the folder's places.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub removing: bool,
    /// The run of the chat it was made for, when that chat is one of several one message was sent to (`acp_retire.rs`). Unset for any other, and for one
    /// made before this computer kept it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub thread_id: String,
    /// Set while it is that of a run nobody was there for, and nobody has written in its chat: the app takes it away by itself then, a day after the run and only
    /// when it holds nothing (`apps/desktop/src/acp/worktree-sweep.ts`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unattended: Option<WorktreeRun>,
    /// Where its work is, written with [`Self::removing`] right before git deletes and gone with that mark: once the folder is gone, nothing else says it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub work: Option<WorktreeWork>,
}

/// What is known of the run a worktree was made for, by the clock on the wall.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRun {
    /// Its last sign of life. While it is at work, the latest it can be: an app that stops meanwhile leaves no other word of its end.
    pub alive_at: u64,
    /// When its prompt left: what is newer in the folder is the run's. Unset until then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub began_at: Option<u64>,
}

/// The longest a turn lasts: the backend ends it then (`HOST_TURN_MAX_MS` in `backend/lunora/acp/lib/constants.ts`).
const RUN_MAX_MS: u64 = 6 * 60 * 60 * 1000;

impl WorktreeRun {
    fn starting(now: u64) -> Self {
        WorktreeRun {
            alive_at: now + RUN_MAX_MS,
            began_at: None,
        }
    }
}

/// What the app tells of the run a worktree was made for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunEvent {
    /// Its prompt left.
    Begins,
    /// Its agent has nothing to do any more.
    Rests,
    /// Somebody wrote in its chat: from now on it is a worktree like any other.
    Taken,
}

/// The branch the work of a worktree is on, and that branch's commit.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorktreeWork {
    pub branch: String,
    pub commit: String,
}

impl WorktreeWork {
    pub(crate) fn is_valid(&self) -> bool {
        valid_branch(&self.branch) && valid_commit(&self.commit)
    }
}

/// A folder with worktrees that an update of `agent_key` took the approval of ([`drop_updated_approvals`]).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdatedFolder {
    pub agent_key: String,
    pub folder_id: String,
    /// Canonical, from the approval that went: an entry goes when the folder is no longer there.
    pub folder_path: String,
}

/// Forgets what an update of `agent_key` had kept for the folder: the person withdrew the agent from it.
pub(crate) fn forget_updated_folder(settings: &mut Settings, agent_key: &str, folder_id: &str) {
    settings
        .acp_updated_folders
        .retain(|folder| !(folder.agent_key == agent_key && folder.folder_id == folder_id));
}

/// What the main process says about a worktree git just made. No path: [`worktree_path`] makes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorktreeRegistration {
    pub branch: String,
    /// The start brings text others wrote ([`PLACES_KEPT_FROM_OTHERS`]).
    #[serde(default)]
    pub brings_others_text: bool,
    pub container_dev: String,
    pub container_ino: String,
    pub folder_id: String,
    pub id: String,
    #[serde(default)]
    pub run_id: Option<String>,
    pub thread_id: String,
    #[serde(default)]
    pub unattended: bool,
}

/// A change to one folder's switches. Turning one on names the pairing epoch the window read (`SettingsUpdate`).
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FolderFeaturesUpdate {
    pub checkpoints: Option<bool>,
    pub files: Option<bool>,
    pub folder_id: String,
    pub start_from_local: Option<bool>,
    pub worktrees: Option<bool>,
}

impl FolderFeaturesUpdate {
    /// Whether this update turns something on, which is what the epoch rule guards.
    pub(crate) fn enables(&self) -> bool {
        self.worktrees == Some(true)
            || self.files == Some(true)
            || self.checkpoints == Some(true)
            || self.start_from_local == Some(false)
    }
}

/// The worktree a start asks for, as far as the core has judged it: an id of the right shape, and the branch the thread
/// already has when it comes back. No path: the desktop makes the folder from the approved folder and the id, then asks the
/// core to register it. The start's own `folder_path` stays the approved folder; a session with this set never runs there.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartWorktree {
    /// The branch a new worktree starts from instead of the folder's own commit: the branch of another registered worktree of
    /// this folder (a fork of a worktree thread starts where its source stands). Never set together with `branch`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
    /// The branch this thread already has, so a folder removed since is made again from it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The work of another computer a NEW worktree starts from: the desktop fetches `refs/heads/neore/handoff/<id>` from the repository's own remote
    /// first. Never set together with `branch` or `base_branch`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff: Option<StartHandoff>,
    pub id: String,
    /// The approved folder itself is no answer: when it is no repository with a commit, nothing starts, where a start without this
    /// opens in the folder. Set for a chat that is one of several with the same task, so no two of them share a folder.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub only: bool,
    /// The run the chat is one of, kept with the worktree: only one that has it can be retired when the person keeps another chat of that run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<String>,
    /// The branches the project's repositories start from, for a NEW worktree: the desktop takes the one whose repository is this folder's own
    /// remote, where the folder has that branch, and the folder's own commit otherwise. Never set together with another way to name a start.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub start_branches: Vec<StartBranch>,
}

/// The branch new work in one repository of the project starts from. A branch and an address only: the desktop compares the address with the
/// folder's remote and never asks it for anything.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartBranch {
    pub branch: String,
    pub repository: String,
}

/// The most repositories a project lists (the backend's `MAX_PROJECT_REPOSITORIES`).
const START_BRANCHES_MAX: usize = 20;
/// The longest repository address taken, in bytes.
const REPOSITORY_MAX_BYTES: usize = 2048;

/// A handoff branch by its id, with the two keyed hashes the desktop checks before a worktree is made: that this folder's remote is the one the work
/// was pushed to, and that the branch still holds the commit that was pushed (`acp_handoff.rs`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartHandoff {
    pub id: String,
    pub repo_key: String,
    pub seal: String,
}

/// The approval that covers a session, and the worktree it runs in when it has one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionRoot {
    /// The approval of the agent for the repository's folder.
    pub consent: AcpConsent,
    pub worktree: Option<AcpWorktree>,
}

impl SessionRoot {
    /// Where the session works: the worktree, else the approved folder.
    pub fn path(&self) -> &str {
        self.worktree
            .as_ref()
            .map_or(self.consent.folder_path.as_str(), |worktree| {
                worktree.path.as_str()
            })
    }
}

/// Whether the person trusts the project's own agent settings in this folder.
pub(crate) fn project_trusted(settings: &Settings, folder_id: &str) -> bool {
    settings
        .folder_features
        .get(folder_id)
        .is_some_and(|features| features.agent_settings)
}

/// Sets or takes back the trust in a project's own agent settings. The folder must be one an agent is approved for. `files` is what the person was shown
/// of them; without it the project is trusted for what they type, and for nothing an API key sends.
pub(crate) fn trust_project(
    settings: &mut Settings,
    folder_id: &str,
    trusted: bool,
    files: Option<TrustedFiles>,
) -> Result<(), String> {
    if !settings
        .acp_consents
        .iter()
        .any(|consent| consent.folder_id == folder_id)
    {
        return Err("that folder is not approved for any agent".into());
    }

    settings
        .folder_features
        .entry(folder_id.to_owned())
        .or_default()
        .agent_settings = trusted;

    match files.filter(|_| trusted) {
        Some(files) => settings
            .acp_project_files
            .insert(folder_id.to_owned(), files),
        None => settings.acp_project_files.remove(folder_id),
    };

    Ok(())
}

/// Whether the person switched the files view on for this folder.
pub(crate) fn files_on(settings: &Settings, folder_id: &str) -> bool {
    settings
        .folder_features
        .get(folder_id)
        .is_some_and(|features| features.files)
}

/// Whether the person switched file checkpoints on for this folder.
pub(crate) fn checkpoints_on(settings: &Settings, folder_id: &str) -> bool {
    settings
        .folder_features
        .get(folder_id)
        .is_some_and(|features| features.checkpoints)
}

/// Whether the person switched worktrees on for this folder.
pub(crate) fn worktrees_on(settings: &Settings, folder_id: &str) -> bool {
    settings
        .folder_features
        .get(folder_id)
        .is_some_and(|features| features.worktrees)
}

fn covered(
    settings: &Settings,
    agent_key: Option<&str>,
    worktree: &AcpWorktree,
) -> Option<SessionRoot> {
    if worktree.removing || !worktrees_on(settings, &worktree.folder_id) {
        return None;
    }

    let consent = settings.acp_consents.iter().find(|consent| {
        consent.folder_id == worktree.folder_id
            && agent_key.is_none_or(|key| consent.agent_key == key)
    })?;

    Some(SessionRoot {
        consent: consent.clone(),
        worktree: Some(worktree.clone()),
    })
}

/// The approval that covers `agent_key` in the folder at `canonical`, a path already resolved: the approved folder
/// itself, or a registered worktree of one whose switch is on. An exact match, never a prefix, and nothing else: a path
/// that is neither is refused. Every place that turns a session's folder into an approval goes through here.
pub(crate) fn consent_for(
    settings: &Settings,
    agent_key: &str,
    canonical: &str,
) -> Option<SessionRoot> {
    if let Some(consent) = settings
        .acp_consents
        .iter()
        .find(|consent| consent.agent_key == agent_key && consent.folder_path == canonical)
    {
        return Some(SessionRoot {
            consent: consent.clone(),
            worktree: None,
        });
    }

    let worktree = settings
        .acp_worktrees
        .iter()
        .find(|worktree| worktree.path == canonical)?;

    covered(settings, Some(agent_key), worktree)
}

/// [`consent_for`] by the ids the offers name: the folder, and the worktree when the session has one. `agent_key` is
/// `None` for a call that names no agent (a commit, a clone): any approval of the folder covers it.
pub(crate) fn consent_for_id(
    settings: &Settings,
    agent_key: Option<&str>,
    folder_id: &str,
    worktree_id: Option<&str>,
) -> Option<SessionRoot> {
    let consent = settings.acp_consents.iter().find(|consent| {
        consent.folder_id == folder_id && agent_key.is_none_or(|key| consent.agent_key == key)
    })?;

    match worktree_id {
        None => Some(SessionRoot {
            consent: consent.clone(),
            worktree: None,
        }),
        Some(id) => {
            let worktree = settings
                .acp_worktrees
                .iter()
                .find(|worktree| worktree.folder_id == folder_id && worktree.id == id)?;

            covered(settings, agent_key, worktree)
        }
    }
}

/// The worktree registered under this folder and id, whatever its folder's switch and approvals say: for what judges those itself.
pub(crate) fn registered_as<'a>(
    settings: &'a Settings,
    folder_id: &str,
    id: &str,
) -> Option<&'a AcpWorktree> {
    settings
        .acp_worktrees
        .iter()
        .find(|known| known.folder_id == folder_id && known.id == id)
}

/// Whether the folder has a whole worktree that was made for this chat of this run.
pub(crate) fn run_holds(
    settings: &Settings,
    folder_id: &str,
    run_id: &str,
    thread_id: &str,
) -> bool {
    settings.acp_worktrees.iter().any(|known| {
        known.folder_id == folder_id
            && known.run_id.as_deref() == Some(run_id)
            && known.thread_id == thread_id
            && !known.removing
    })
}

/// The registered worktree at `canonical` (any agent), with the approval of its folder: what decides whether a terminal
/// could start there without naming an agent.
pub(crate) fn worktree_at(settings: &Settings, canonical: &str) -> Option<SessionRoot> {
    let worktree = settings
        .acp_worktrees
        .iter()
        .find(|worktree| worktree.path == canonical)?;

    covered(settings, None, worktree)
}

/// Eight lower-case hex digits: the id becomes a folder name and a branch name, so nothing else is taken.
pub fn valid_id(id: &str) -> bool {
    id.len() == 8 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A commit's whole id, SHA-1 or SHA-256.
pub(crate) fn valid_commit(commit: &str) -> bool {
    matches!(commit.len(), 40 | 64)
        && commit
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The id of a send to several agents, as the backend checks it: hex digits and dashes, 36 of them.
pub(crate) fn valid_run(run: &str) -> bool {
    run.len() == 36
        && run
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

/// A branch name git takes, and a short one: `git check-ref-format` without git.
pub(crate) fn valid_branch(branch: &str) -> bool {
    !branch.is_empty()
        && branch.len() <= BRANCH_MAX_BYTES
        && !branch.starts_with(['-', '/', '.'])
        && !branch.ends_with(['/', '.'])
        && !branch.ends_with(".lock")
        && !branch.contains("..")
        && !branch.contains("//")
        && !branch.contains("@{")
        && branch != "@"
        && !branch
            .chars()
            .any(|c| c.is_control() || matches!(c, ' ' | '~' | '^' | ':' | '?' | '*' | '[' | '\\'))
        && branch
            .split('/')
            .all(|part| !part.starts_with('.') && !part.ends_with(".lock"))
}

fn valid_thread_id(id: &str) -> bool {
    (1..=THREAD_ID_MAX).contains(&id.len()) && !id.chars().any(char::is_control)
}

fn valid_number(text: &str) -> bool {
    (1..=20).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit())
}

/// `<parent of the folder>/<folder name>.neore-worktrees/<id>`: the one place a worktree of this folder may be. The
/// desktop makes the same path (`worktreePath` in `apps/desktop/src/acp/worktree.ts`); a shared vector pins both.
pub(crate) fn worktree_path(consent_path: &str, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err(REFUSED.into());
    }

    let folder = Path::new(consent_path);
    let (Some(parent), Some(name)) = (folder.parent(), folder.file_name()) else {
        return Err(REFUSED.into());
    };
    let mut container = name.to_os_string();

    container.push(CONTAINER_SUFFIX);

    Ok(parent.join(container).join(id))
}

/// How many worktrees `folder_id` may still get: what is left of its own places and of the computer's.
pub(crate) fn places_left(settings: &Settings, folder_id: &str) -> usize {
    let taken = settings
        .acp_worktrees
        .iter()
        .filter(|known| !known.removing)
        .count();

    MAX_PER_FOLDER
        .saturating_sub(places_taken(settings, folder_id))
        .min(MAX_WORKTREES.saturating_sub(taken))
}

/// How many `folder_id` has.
pub(crate) fn places_taken(settings: &Settings, folder_id: &str) -> usize {
    settings
        .acp_worktrees
        .iter()
        .filter(|known| !known.removing && known.folder_id == folder_id)
        .count()
}

/// Whether the registry may hold worktree `id` of `folder_id` for `thread_id`: the entry is this thread's own, or there is none and both caps
/// have room, for a start that brings text others wrote beyond what is kept from those. The one rule a start and a registration share, with the one set of phrases.
fn admission(
    settings: &Settings,
    folder_id: &str,
    id: &str,
    thread_id: &str,
    brings_others_text: bool,
) -> Result<(), &'static str> {
    let kept = if brings_others_text {
        PLACES_KEPT_FROM_OTHERS
    } else {
        0
    };

    match settings
        .acp_worktrees
        .iter()
        .find(|known| known.folder_id == folder_id && known.id == id)
    {
        Some(known) if known.thread_id != thread_id => Err(START_OTHER_THREAD),
        Some(_) => Ok(()),
        None if places_left(settings, folder_id) <= kept => Err(START_TOO_MANY),
        None => Ok(()),
    }
}

/// The `worktree` a start carries: absent or null is none, and anything else is judged here and never ignored (an older build
/// that did not know the key would drop it and start in the approved folder, which is why the backend never sends it to one).
/// Refused on a server, for a folder whose switch is off, for a malformed id or branch, past the caps, and for an id another
/// thread already registered.
pub(crate) fn start_worktree(
    settings: &Settings,
    on_server: bool,
    input: &Value,
    folder_id: &str,
    thread_id: &str,
    brings_others_text: bool,
) -> Result<Option<StartWorktree>, String> {
    let request = match input.get("worktree") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(request)) => request,
        Some(_) => return Err(START_INVALID.into()),
    };

    if on_server {
        return Err(START_ON_SERVER.into());
    }

    if request.keys().any(|key| {
        !matches!(
            key.as_str(),
            "id" | "branch" | "baseBranch" | "handoff" | "only" | "run" | "startBranches"
        )
    }) {
        return Err(START_INVALID.into());
    }

    let id = request
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| valid_id(id))
        .ok_or(START_INVALID)?;
    let branch = match request.get("branch") {
        None | Some(Value::Null) => None,
        Some(Value::String(branch)) if valid_branch(branch) => Some(branch.clone()),
        Some(_) => return Err(START_INVALID.into()),
    };

    let base_branch = match request.get("baseBranch") {
        None | Some(Value::Null) => None,
        Some(Value::String(base)) if valid_branch(base) && branch.is_none() => Some(base.clone()),
        Some(_) => return Err(START_INVALID.into()),
    };

    let handoff = match request.get("handoff") {
        None | Some(Value::Null) => None,
        Some(value) if branch.is_none() && base_branch.is_none() => Some(start_handoff(value)?),
        Some(_) => return Err(START_INVALID.into()),
    };

    let start_branches = match request.get("startBranches") {
        None | Some(Value::Null) => Vec::new(),
        Some(value) if branch.is_none() && base_branch.is_none() && handoff.is_none() => {
            start_branches_of(value)?
        }
        Some(_) => return Err(START_INVALID.into()),
    };

    let only = match request.get("only") {
        None => false,
        Some(Value::Bool(true)) => true,
        Some(_) => return Err(START_INVALID.into()),
    };

    let run = match request.get("run") {
        None => None,
        Some(Value::String(run)) if valid_run(run) => Some(run.clone()),
        Some(_) => return Err(START_INVALID.into()),
    };

    if !worktrees_on(settings, folder_id) {
        return Err(START_OFF.into());
    }

    // Only a branch of a worktree this folder already has: the call cannot name a branch of the repository to start from.
    if base_branch.as_ref().is_some_and(|base| {
        !settings
            .acp_worktrees
            .iter()
            .any(|known| known.folder_id == folder_id && known.branch == *base)
    }) {
        return Err(START_INVALID.into());
    }

    admission(settings, folder_id, id, thread_id, brings_others_text)?;

    Ok(Some(StartWorktree {
        base_branch,
        branch,
        handoff,
        id: id.to_owned(),
        only,
        run,
        start_branches,
    }))
}

fn start_branches_of(value: &Value) -> Result<Vec<StartBranch>, String> {
    let entries = value
        .as_array()
        .filter(|entries| entries.len() <= START_BRANCHES_MAX)
        .ok_or(START_INVALID)?;

    entries
        .iter()
        .map(|entry| {
            let entry = entry
                .as_object()
                .filter(|entry| {
                    entry
                        .keys()
                        .all(|key| matches!(key.as_str(), "branch" | "repository"))
                })
                .ok_or(START_INVALID)?;
            let branch = entry
                .get("branch")
                .and_then(Value::as_str)
                .filter(|branch| valid_branch(branch))
                .ok_or(START_INVALID)?;
            let repository = entry
                .get("repository")
                .and_then(Value::as_str)
                .filter(|repository| {
                    !repository.is_empty()
                        && repository.len() <= REPOSITORY_MAX_BYTES
                        && !repository.chars().any(char::is_control)
                })
                .ok_or(START_INVALID)?;

            Ok(StartBranch {
                branch: branch.to_owned(),
                repository: repository.to_owned(),
            })
        })
        .collect()
}

fn start_handoff(value: &Value) -> Result<StartHandoff, String> {
    let text = |key: &str, ok: fn(&str) -> bool| {
        value
            .get(key)
            .and_then(Value::as_str)
            .filter(|text| ok(text))
            .map(str::to_owned)
            .ok_or_else(|| START_INVALID.to_owned())
    };

    if value.as_object().is_none_or(|object| object.len() != 3) {
        return Err(START_INVALID.into());
    }

    Ok(StartHandoff {
        id: text("id", valid_id)?,
        repo_key: text("repoKey", crate::acp_handoff::keyed_hash_ok)?,
        seal: text("seal", crate::acp_handoff::keyed_hash_ok)?,
    })
}

/// Drops every approval of an agent whose program an update replaced. The person did not withdraw the folders, and a worktree
/// that is forgotten is a folder on disk nobody can use or remove, so a folder that has some is remembered: [`prune`] keeps
/// its worktrees until this agent is approved for it again. They cover no session meanwhile, since [`covered`] asks for an
/// approval.
pub(crate) fn drop_updated_approvals(settings: &mut Settings, agent_key: &str) {
    let Settings {
        acp_consents,
        acp_updated_folders,
        acp_worktrees,
        ..
    } = settings;

    acp_consents.retain(|consent| {
        if consent.agent_key != agent_key {
            return true;
        }

        if acp_worktrees
            .iter()
            .any(|worktree| worktree.folder_id == consent.folder_id)
        {
            acp_updated_folders.push(UpdatedFolder {
                agent_key: consent.agent_key.clone(),
                folder_id: consent.folder_id.clone(),
                folder_path: consent.folder_path.clone(),
            });
        }

        false
    });
}

/// Drops the approvals of an agent the person removed or gave another program, and what an update of it had kept.
pub(crate) fn drop_agent_approvals(settings: &mut Settings, agent_key: &str) {
    settings
        .acp_consents
        .retain(|consent| consent.agent_key != agent_key);
    settings
        .acp_updated_folders
        .retain(|folder| folder.agent_key != agent_key);
}

/// Whether the folder is still the one that was approved. One that cannot be looked at is taken to be: no access, or the
/// folder it was in is missing as well, as on a drive that is not connected.
fn still_there(folder_path: &str) -> bool {
    let folder = Path::new(folder_path);

    match fs::canonicalize(folder) {
        Ok(found) => found.is_dir() && found == folder,
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            !folder.parent().is_some_and(Path::is_dir)
        }
        Err(_) => true,
    }
}

/// Drops what the approvals no longer back: switches and worktrees of a folder no agent is approved for. Called by every
/// change of the approvals. A switch that is only turned off keeps its worktrees: they are still on disk, and the local
/// window lists and removes them. The worktrees of a folder an agent's update took the approval of stay too, whatever other
/// agent is withdrawn from it ([`drop_updated_approvals`]), until that agent is approved for the folder again or the folder
/// is gone; its switches do not.
pub(crate) fn prune(settings: &mut Settings) {
    let approved = |folder_id: &str| {
        settings
            .acp_consents
            .iter()
            .any(|consent| consent.folder_id == folder_id)
    };
    let features: BTreeMap<String, FolderFeatures> = settings
        .folder_features
        .iter()
        .filter(|(folder_id, features)| {
            approved(folder_id) && **features != FolderFeatures::default()
        })
        .map(|(folder_id, features)| (folder_id.clone(), features.clone()))
        .collect();
    let updated: Vec<UpdatedFolder> = settings
        .acp_updated_folders
        .iter()
        .filter(|folder| {
            !settings.acp_consents.iter().any(|consent| {
                consent.agent_key == folder.agent_key && consent.folder_id == folder.folder_id
            }) && still_there(&folder.folder_path)
        })
        .cloned()
        .collect();
    let worktrees: Vec<AcpWorktree> = settings
        .acp_worktrees
        .iter()
        .filter(|worktree| {
            approved(&worktree.folder_id)
                || updated
                    .iter()
                    .any(|folder| folder.folder_id == worktree.folder_id)
        })
        .cloned()
        .collect();

    settings
        .acp_project_files
        .retain(|folder_id, _| features.get(folder_id).is_some_and(|on| on.agent_settings));
    settings.folder_features = features;
    settings.acp_updated_folders = updated;
    settings.acp_worktrees = worktrees;
}

/// Applies one folder's switches. The folder must be one an agent is approved for.
pub(crate) fn apply_features(
    settings: &mut Settings,
    update: &FolderFeaturesUpdate,
) -> Result<(), String> {
    if !settings
        .acp_consents
        .iter()
        .any(|consent| consent.folder_id == update.folder_id)
    {
        return Err("that folder is not approved for any agent".into());
    }

    match update.start_from_local {
        Some(true) => {
            settings.start_from_local.insert(update.folder_id.clone());
        }
        Some(false) => {
            settings.start_from_local.remove(&update.folder_id);
        }
        None => {}
    }

    if update.worktrees.is_some() || update.files.is_some() || update.checkpoints.is_some() {
        let features = settings
            .folder_features
            .entry(update.folder_id.clone())
            .or_default();

        if let Some(on) = update.worktrees {
            features.worktrees = on;
        }

        if let Some(on) = update.files {
            features.files = on;
        }

        if let Some(on) = update.checkpoints {
            features.checkpoints = on;
        }

        if *features == FolderFeatures::default() {
            settings.folder_features.remove(&update.folder_id);
        }
    }

    Ok(())
}

/// The repository's git directory and the worktree's own folder inside it, read from the worktree's `.git` file and
/// checked: the file says `gitdir: <repository>/.git/worktrees/<name>`, and that must be the approved folder's.
pub(crate) struct GitDirs {
    /// `<approved folder>/.git`, canonical.
    pub common: PathBuf,
    /// `<common>/worktrees/<name>`, canonical: where this worktree keeps its index and its HEAD.
    pub admin: PathBuf,
}

pub(crate) fn git_dirs(consent_path: &str, worktree: &Path) -> Result<GitDirs, String> {
    let common = fs::canonicalize(Path::new(consent_path).join(".git")).map_err(|_| REFUSED)?;

    if !fs::symlink_metadata(&common).is_ok_and(|meta| meta.is_dir()) {
        return Err(REFUSED.into());
    }

    let marker = worktree.join(".git");
    let meta = fs::symlink_metadata(&marker).map_err(|_| REFUSED)?;

    if !meta.is_file() || meta.len() > GIT_FILE_MAX_BYTES {
        return Err(REFUSED.into());
    }

    let text = fs::read_to_string(&marker).map_err(|_| REFUSED)?;
    let target = text
        .lines()
        .next()
        .and_then(|line| line.strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|target| !target.is_empty())
        .ok_or(REFUSED)?;
    // Git writes a relative target when the person's configuration asks for them (`worktree.useRelativePaths`): it is
    // relative to the worktree's own folder.
    let admin = fs::canonicalize(worktree.join(target)).map_err(|_| REFUSED)?;

    if admin.parent() != Some(common.join("worktrees").as_path())
        || !fs::symlink_metadata(&admin).is_ok_and(|meta| meta.is_dir())
    {
        return Err(REFUSED.into());
    }

    // The `.git` file lies in the agent's own writable folder, so it can be rewritten to name another worktree's folder. The
    // folder it names says whose it is: its `gitdir` file, which the agent cannot write there, points back at this `.git`.
    if points_back(&admin, &marker) != Some(true) {
        return Err(REFUSED.into());
    }

    Ok(GitDirs { common, admin })
}

/// Whether the `gitdir` file of `admin` names `marker`, the worktree's `.git` file. `None` when it cannot be read.
fn points_back(admin: &Path, marker: &Path) -> Option<bool> {
    let file = admin.join("gitdir");

    if fs::symlink_metadata(&file).ok()?.len() > GIT_FILE_MAX_BYTES {
        return None;
    }

    let text = fs::read_to_string(&file).ok()?;
    let named = fs::canonicalize(admin.join(text.lines().next()?.trim())).ok()?;

    Some(named == fs::canonicalize(marker).ok()?)
}

/// Checks on disk what the main process claims: the container is the folder this app made, and the worktree is a real
/// folder (no link) that git registered as a linked worktree of the approved folder.
fn verify_on_disk(
    consent_path: &str,
    path: &Path,
    request: &WorktreeRegistration,
) -> Result<(), String> {
    let container = path.parent().ok_or(REFUSED)?;
    let meta = fs::symlink_metadata(container).map_err(|_| REFUSED)?;

    if !meta.is_dir() {
        return Err("container_foreign".into());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        if meta.dev().to_string() != request.container_dev
            || meta.ino().to_string() != request.container_ino
        {
            return Err("container_foreign".into());
        }
    }

    #[cfg(not(unix))]
    let _ = request;

    if !fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
        || fs::canonicalize(path).ok().as_deref() != Some(path)
    {
        return Err(REFUSED.into());
    }

    git_dirs(consent_path, path).map(|_| ())
}

/// What a terminal in a linked worktree may reach of the repository's git directory. The directories are held open (Linux)
/// until the terminal has started, as the worktree is.
pub(crate) struct GitAccess {
    /// The git directory, read-only: its configuration, HEAD and packed references.
    pub(crate) readable: PathBuf,
    /// `objects`, `refs`, `logs` and this worktree's own folder: what a commit writes. Never `hooks` or `config`, which
    /// act in every worktree of the repository and for the person's own git later.
    pub(crate) writable: Vec<PathBuf>,
    _held: Vec<Option<std::fs::File>>,
}

pub(crate) fn git_access(consent_path: &str, worktree: &Path) -> Result<GitAccess, String> {
    let changed =
        || "the repository's git directory changed while the terminal was starting".to_owned();
    let dirs = git_dirs(consent_path, worktree).map_err(|_| changed())?;
    let mut held = Vec::new();
    let (file, readable) = crate::acp_terminal::pin(&dirs.common)?;
    let mut writable = Vec::new();

    held.push(file);

    for dir in ["objects", "refs", "logs"]
        .iter()
        .map(|name| dirs.common.join(name))
        .chain(std::iter::once(dirs.admin.clone()))
    {
        match std::fs::symlink_metadata(&dir) {
            Ok(meta) if meta.is_dir() => {}
            // Not made yet (a repository that has never logged a reference): nothing to open.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            _ => return Err(changed()),
        }

        let (file, path) = crate::acp_terminal::pin(&dir)?;

        held.push(file);
        writable.push(path);
    }

    Ok(GitAccess {
        readable,
        writable,
        _held: held,
    })
}

impl DeviceState {
    /// Changes the list of worktrees, and has the offers sent again when the folder takes more or fewer than before: they say how many.
    fn change_places<T>(
        &self,
        folder_id: &str,
        change: impl FnOnce(&mut Settings) -> Result<T, String>,
    ) -> Result<T, String> {
        let (changed, is_other) = self.change_settings(|settings| {
            let before = places_left(settings, folder_id);
            let changed = change(settings)?;

            Ok((changed, places_left(settings, folder_id) != before))
        })?;

        if is_other {
            self.emit(crate::engine::Event::Changed);
        }

        Ok(changed)
    }

    /// Records a worktree the desktop made for a thread. Refused unless the folder is approved and its switch is on, the
    /// id and the names are well-formed, and the disk shows what the request says: the folder this app made as the
    /// container, and a linked worktree of the approved folder at the path made here. Not reachable from the window's
    /// settings commands or from a call: only the main process calls it.
    pub fn acp_worktree_register(&self, request: &str) -> Result<AcpWorktree, String> {
        let request: WorktreeRegistration =
            serde_json::from_str(request).map_err(|_| "not a worktree registration".to_owned())?;

        if !valid_id(&request.id)
            || !valid_branch(&request.branch)
            || !valid_thread_id(&request.thread_id)
            || !valid_number(&request.container_dev)
            || !valid_number(&request.container_ino)
            || !request.run_id.as_deref().is_none_or(valid_run)
        {
            return Err(REFUSED.into());
        }

        let settings = self.settings();
        let consent = settings
            .acp_consents
            .iter()
            .find(|consent| consent.folder_id == request.folder_id)
            .ok_or("that folder is not approved for any agent")?;

        if !worktrees_on(&settings, &request.folder_id) {
            return Err(START_OFF.into());
        }

        let path = worktree_path(&consent.folder_path, &request.id)?;

        verify_on_disk(&consent.folder_path, &path, &request)?;

        let entry = AcpWorktree {
            branch: request.branch,
            container_dev: request.container_dev,
            container_ino: request.container_ino,
            created_at: now_ms(),
            folder_id: request.folder_id,
            id: request.id,
            path: path.to_string_lossy().into_owned(),
            removing: false,
            run_id: request.run_id,
            thread_id: request.thread_id,
            unattended: request.unattended.then(|| WorktreeRun::starting(now_ms())),
            work: None,
        };

        // Judged again under the lock: the switch or the approval can have gone while the disk was read.
        self.change_places(&entry.folder_id, |settings| {
            if !worktrees_on(settings, &entry.folder_id)
                || !settings
                    .acp_consents
                    .iter()
                    .any(|consent| consent.folder_id == entry.folder_id)
            {
                return Err(START_OFF.into());
            }

            admission(
                settings,
                &entry.folder_id,
                &entry.id,
                &entry.thread_id,
                request.brings_others_text,
            )?;

            match settings
                .acp_worktrees
                .iter_mut()
                .find(|known| known.folder_id == entry.folder_id && known.id == entry.id)
            {
                // What a worktree was made for stays: a later start of the chat may come without it, and none can change it.
                Some(known) => {
                    *known = AcpWorktree {
                        run_id: known.run_id.take().or_else(|| entry.run_id.clone()),
                        unattended: known.unattended.or(entry.unattended),
                        ..entry.clone()
                    }
                }
                None => settings.acp_worktrees.push(entry.clone()),
            }

            Ok(())
        })?;

        Ok(entry)
    }

    /// Notes what the run of this chat did, on the worktree made for it. `false` when there is none, or somebody wrote in the chat before.
    pub fn acp_worktree_run(&self, thread_id: &str, event: RunEvent) -> Result<bool, String> {
        let is_its =
            |known: &AcpWorktree| known.thread_id == thread_id && known.unattended.is_some();

        // Asked for every message of every chat: nothing is written where nothing changes.
        if !self.settings().acp_worktrees.iter().any(is_its) {
            return Ok(false);
        }

        self.change_settings(|settings| {
            let now = now_ms();

            for known in settings
                .acp_worktrees
                .iter_mut()
                .filter(|known| is_its(known))
            {
                known.unattended = known.unattended.and_then(|run| match event {
                    RunEvent::Begins => Some(WorktreeRun {
                        began_at: Some(now),
                        ..WorktreeRun::starting(now)
                    }),
                    RunEvent::Rests => Some(WorktreeRun {
                        alive_at: now,
                        ..run
                    }),
                    RunEvent::Taken => None,
                });
            }

            Ok(true)
        })
    }

    /// Marks a worktree whose folder the desktop is about to have git delete, or takes the mark back. It is on disk before
    /// this returns, so a computer that goes off meanwhile still knows. `work` is where its work is, when the desktop has looked: it is kept with the
    /// mark and goes with it. `false` when there is no such entry.
    pub fn acp_worktree_removing(
        &self,
        folder_id: &str,
        id: &str,
        removing: bool,
        work: Option<WorktreeWork>,
    ) -> Result<bool, String> {
        if !work.as_ref().is_none_or(WorktreeWork::is_valid) {
            return Err(REFUSED.into());
        }

        self.change_places(folder_id, |settings| {
            let known = settings
                .acp_worktrees
                .iter_mut()
                .find(|known| known.folder_id == folder_id && known.id == id);

            Ok(known
                .map(|known| {
                    known.removing = removing;
                    known.work = work.filter(|_| removing);
                })
                .is_some())
        })
    }

    /// Forgets a worktree, after the desktop removed its folder (or found it gone), and with a folder's last one what an
    /// agent's update had kept for it. Nothing is deleted here. `false` when there was no such entry.
    pub fn acp_worktree_unregister(&self, folder_id: &str, id: &str) -> Result<bool, String> {
        self.change_places(folder_id, |settings| {
            let before = settings.acp_worktrees.len();

            settings
                .acp_worktrees
                .retain(|worktree| !(worktree.folder_id == folder_id && worktree.id == id));

            if !settings
                .acp_worktrees
                .iter()
                .any(|worktree| worktree.folder_id == folder_id)
            {
                settings
                    .acp_updated_folders
                    .retain(|folder| folder.folder_id != folder_id);
            }

            Ok(settings.acp_worktrees.len() != before)
        })
    }

    /// Where a session of `agent_key` works, by the ids the offers name: the approved folder, or its registered
    /// worktree when `worktree_id` is given and the folder's switch is on. The session root the checkpoints and the files
    /// view key by; the answer is a path and never leaves this computer.
    pub fn acp_session_root(
        &self,
        agent_key: &str,
        folder_id: &str,
        worktree_id: Option<&str>,
    ) -> Result<String, String> {
        consent_for_id(&self.settings(), Some(agent_key), folder_id, worktree_id)
            .map(|root| root.path().to_owned())
            .ok_or_else(|| "not approved on this computer".to_owned())
    }
}

#[cfg(all(test, unix))]
pub(crate) mod fixtures;
#[cfg(all(test, unix))]
mod terminal_tests;
#[cfg(all(test, unix))]
mod tests;
#[cfg(all(test, unix))]
mod update_tests;
