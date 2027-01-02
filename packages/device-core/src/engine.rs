//! The device engine: pairing, the signed relay, approvals, the sandboxed shell and local
//! MCP servers. Windows, notifications and dialogs belong to the host.
//!
//! The host (the Electron shell through `device-core-node`, or any other
//! embedder) owns the windows. It hands the engine an event sink and calls the
//! methods here; the engine never reaches into a UI. Every security decision —
//! envelope verification, the approval rules, root confinement, sandboxing,
//! output caps and the audit log — happens in this crate.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs as stdfs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::acp_permission::AcpPermissions;
use crate::acp_worktree::{self, FolderFeaturesUpdate};
use crate::actions::{
    self, canonical_home, plan_builtin, plan_mcp_launch, platform, refused_root, shareable_roots,
    Action, McpLaunch, ShellSettings, Worded, MAX_ROOTS,
};
use crate::approval::{Answer, By, Given, Prompt, PromptBody, Prompts, SandboxState};
use crate::browser_call;
use crate::computer_skills;
use crate::envelope::{self, CallOrigin, Domain, NonceSet, OriginKind, Signed};
use crate::global_instructions;
use crate::install::{Bundle, Root};
use crate::jobs::Jobs;
use crate::mcp::{self, McpManager, McpServerConfig};
use crate::mcp_import;
use crate::panel_call::Surface;
use crate::sandbox::{self, NetworkTier};
use crate::simulator_call;
use crate::ssh::{HostLink, RunningAgents, SshPaths, Target};
use crate::state_file::{Kept, State};
use crate::store::{self, Host, Pairing, Settings};
use crate::token_usage::Source;
use crate::unattended::clock::Clock;
use crate::unattended::{OriginPlace, UnattendedUpdate};
use crate::unseen::{self, TextKind};

mod agent_usage;
mod folder_files;
mod host_agents;
mod hosts;
mod load_report;
mod mcp_commands;
mod panel;
mod reconnect;
mod shell_jobs;
mod sudo_prompts;
#[cfg(unix)]
mod sudo_touch_id;

pub use folder_files::{FilesAnswer, FilesCheck, FilesOp, FilesRequest};
pub use hosts::{HostProbe, HostSpec, HostUpdate};
pub use load_report::LoadAgent;
pub use mcp_commands::{CommandsAdded, CommandsSkipped};
pub use reconnect::ReconnectView;

pub use crate::actions::{cap_utf8, now_ms, MAX_OUTPUT_BYTES};

const MAX_MCP_SERVERS: usize = 20;
const AUDIT_MAX_BYTES: u64 = 5 * 1024 * 1024;
/// How long a pairing waits for its confirmation click.
const PAIRING_WAIT: Duration = Duration::from_secs(5 * 60);

/// What the engine tells its host.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Event {
    /// A request is waiting for a person: show the approval window.
    Prompt { prompt: Prompt },
    /// Where a call is (`prompting` / `running`), already signed. Relay it to the page.
    Progress(ProgressEvent),
    /// The tool set changed: the page should send a fresh manifest.
    Changed,
    /// A coding agent is asking for approval: show the device window. Read the requests with `acp_permissions`.
    AcpPermission { agent: String, tool: String },
    /// A remote answer took a coding-agent request out of the queue: the device window should read it again.
    AcpPermissionsChanged,
    /// A coding agent is asking the person a question: show the device window. Read them with `acp_questions`.
    AcpQuestion { agent: String },
    /// A question left the queue (answered from the web, cancelled, expired): the device window should read it again.
    AcpQuestionsChanged,
    /// A question for the browser panel: `{ id, phase, … }` with phase `describe`, `run` or `cancel`. Answered with
    /// [`DeviceState::panel_answer`].
    Browser { request: Value },
    /// The same for the simulators of this computer.
    Simulator { request: Value },
    /// Output of a coding agent on a server: `data` is base64 (unpadded) of its stdout or stderr bytes, in order.
    HostAgent {
        data: String,
        handle: u64,
        stream: &'static str,
    },
    /// A coding agent on a server is gone, after all its output. `error` is the connection or the host failing
    /// instead of the agent ending.
    HostAgentEnded {
        code: Option<i32>,
        error: Option<String>,
        handle: u64,
        signal: Option<i32>,
    },
}

/// Receives [`Event`]s. Called from engine threads; must not block.
pub type Sink = Box<dyn Fn(Event) + Send + Sync>;

/// The same sink, shared with the threads that ask the user about an SSH connection.
type SharedSink = Arc<dyn Fn(Event) + Send + Sync>;

/// One MCP tool the manifest offered: its server, its own name on that server, and whether it declared itself read-only.
#[derive(Clone)]
struct McpToolRef {
    server: String,
    tool: String,
    read_only: bool,
}

/// A read of other tools' MCP config files that is planned and waits for the person.
struct PlannedImport {
    /// The settings generation it was planned under.
    generation: u64,
    id: u64,
    plan: mcp_import::Plan,
}

pub struct DeviceState {
    /// What the desktop's panels were asked and have not answered (`engine/panel.rs`).
    panels: panel::PanelLink,
    /// The `shell_run` commands left running in the background.
    jobs: Jobs,
    pub(crate) acp_permissions: AcpPermissions,
    /// Form questions from coding agents, kept apart from the permission requests.
    pub(crate) acp_questions: crate::acp_question::AcpQuestions,
    /// The keyed hash of each approved folder's remote, by folder id ([`Self::acp_set_repo_keys`]). Memory only, emptied by a pairing and an unpair.
    pub(crate) acp_repo_keys: Mutex<BTreeMap<String, String>>,
    /// The coding-agent sessions open in this app now, bound to what the core read from their signed start.
    pub(crate) acp_sessions: crate::acp_sessions::OpenSessions,
    agent_usage_reading: agent_usage::Reading,
    /// The agents' saved sessions that a prompt nobody typed began or reached, kept on disk.
    pub(crate) origin_sessions: crate::origin_sessions::OriginSessions,
    pub(crate) unattended_deadlines: crate::unattended::Deadlines,
    pub(crate) unattended_grants: crate::unattended::grants::Grants,
    pub(crate) unattended_runs: crate::unattended::runs::Runs,
    audit_path: PathBuf,
    /// How much of the files view this computer serves at once and per moment (`engine/folder_files.rs`).
    files_limiter: folder_files::FilesLimiter,
    last_manifest_at: Mutex<u64>,
    mcp: McpManager,
    /// The one planned read of other tools' MCP config files that waits for the person's confirmation.
    mcp_import_plan: Mutex<Option<PlannedImport>>,
    /// The one review of command servers the local window has open. Never reachable from a page's read.
    mcp_commands: Mutex<Option<mcp_commands::CommandsReview>>,
    /// Ids of those plans, so a stale id never names a newer plan.
    mcp_import_ids: AtomicU64,
    /// Manifest tool name → the MCP tool it names.
    mcp_tools: Mutex<HashMap<String, McpToolRef>>,
    /// Held across every read-change-save of the settings, so two writers cannot each save the other's stale copy.
    pub(crate) save_lock: Mutex<()>,
    /// Bumped by every `settings_update` that is saved, under the save lock. A call remembers the value it was planned under, so
    /// anything the owner changed since (folders, shell policy, servers, rules) is seen as one number.
    generation: AtomicU64,
    nonces: Mutex<NonceSet>,
    /// What each chat has read of this computer's files, so that a write from an older reading is refused.
    reads: crate::reads::Reads,
    /// Bumped by every pairing (a re-pair of the same device included) and every unpair, under the save lock. What the person
    /// confirmed while one pairing was in force carries it, so a confirmation is never applied under another.
    pairing_epoch: AtomicU64,
    /// One counter per target of guidance (`""`: this computer, else a server's device id), bumped, under the save lock and once the
    /// change is saved, when that target's switch changes. With `pairing_epoch` it is what a call remembers when it is prepared, so it
    /// sees at dispatch that the consent it was judged under is gone, and a change of another target's does not refuse it.
    consent_epochs: Mutex<HashMap<String, u64>>,
    prompts: Arc<Prompts>,
    settings: Mutex<Settings>,
    settings_path: PathBuf,
    storage: Arc<Mutex<Storage>>,
    sink: SharedSink,
    ssh: SshState,
    /// The person's `sudo` password for coding agents, asked and kept for a chat (`engine/sudo_prompts.rs`).
    sudo: sudo_prompts::SudoPrompts,
}

#[cfg(test)]
type Connector =
    Box<dyn Fn(&Target) -> Result<Arc<dyn HostLink>, reconnect::ConnectError> + Send + Sync>;

/// The forwards on one connection: they are gone with it, and a new one starts with none.
struct Forwards {
    link: std::sync::Weak<dyn HostLink>,
    /// The port here by the port there.
    ports: HashMap<u16, u16>,
    target: Target,
}

/// What the engine keeps for the servers it reaches over SSH.
struct SshState {
    /// The remote path of `neore-host`; shell text, never taken from a page.
    binary: String,
    /// The host binaries this build ships, or why there are none (a build that did not package them).
    bundle: Result<Bundle, String>,
    /// The servers (`host:port`) with a "key changed" prompt on screen, so a retry does not queue another.
    changed_prompts: Arc<Mutex<std::collections::HashSet<String>>>,
    /// Coding agents running on servers, by the handle the main process chose: the connection and the agent's request.
    agents: RunningAgents,
    /// Live connections by the server's device id.
    connections: Mutex<HashMap<String, Arc<dyn HostLink>>>,
    /// The servers (by device id) with a connection attempt running: at most one each, the person's or the keeper's.
    attempting: Arc<Mutex<HashSet<String>>>,
    /// The servers the person connected and has not disconnected, with where their reconnecting stands.
    keeps: Mutex<HashMap<String, crate::lifecycle::Keep>>,
    /// The launches of `neore-host` this computer started on each server, so the next session can stop the ones a
    /// lost connection left running. Never a host this computer did not start.
    launches: Mutex<HashMap<String, Vec<String>>>,
    /// Counts explicit disconnects, so a connect that was waiting (on a passphrase, say) can tell the user ended
    /// connections meanwhile and not install its link over that.
    disconnects: Mutex<HashMap<String, u64>>,
    /// The ports of servers that a terminal brought to this computer, by the server's device id.
    forwards: Mutex<HashMap<String, Forwards>>,
    paths: SshPaths,
    /// The connection a server was probed over, waiting for its pairing: at most one.
    probe: Mutex<Option<(Target, Arc<dyn HostLink>)>>,
    /// Where the host versions live on a server.
    root: Root,
    /// Stands in for ssh in tests that need a session they can pause.
    #[cfg(test)]
    connector: Option<Connector>,
    /// What a test says the server's host binary is, in place of asking it over ssh.
    #[cfg(test)]
    binary_status: Mutex<Option<Result<crate::install::BinaryStatus, String>>>,
    /// The passes of `host_agent_check` not yet used, by device id and agent key: one entry per check that passed, each
    /// used by one start and dropped when it is older than `HOST_CHECK_VALID`. The start itself runs no ssh.
    host_checks: Mutex<HashMap<(String, String), Vec<Instant>>>,
    /// The servers (by device id) whose host software is being installed or upgraded. No session may start on one.
    upgrading: Mutex<Vec<(String, Target)>>,
}

/// How the settings file and the settings in memory stand to each other.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Storage {
    Ok,
    /// It was damaged and set aside.
    Damaged,
    /// It is there and could not be read as the app started: it may hold a pairing and all the rest, so nothing is saved over it.
    Unread,
    /// It is damaged and could not be set aside, so it is still there: nothing is saved over it either.
    InTheWay,
    /// The last change did not reach it.
    NotSaved,
}

impl Storage {
    /// Why nothing is saved in this run, if so.
    fn refusal(self) -> Option<&'static str> {
        matches!(self, Storage::Unread | Storage::InTheWay)
            .then(|| self.note())
            .flatten()
    }

    /// What the person has to know of it.
    fn note(self) -> Option<&'static str> {
        match self {
            Storage::Ok => None,
            Storage::Damaged => Some("The settings of this computer were damaged, so Neore started without them. What is left of them is in device.json.damaged in Neore's data folder. Pair this computer again."),
            Storage::Unread => Some("The settings of this computer could not be read, so Neore runs without them and saves nothing over them. Your pairing, folders and servers are still in the file. Quit Neore and start it again; if this stays, check that no other program holds device.json in Neore's data folder and that you may read it."),
            Storage::InTheWay => Some("The settings of this computer are damaged, so Neore runs without them, and it saves nothing because it could not move them aside. Quit Neore, remove or rename device.json.damaged in its data folder if there is one, and check that no other program holds device.json. Then start Neore again."),
            Storage::NotSaved => Some("Your last change was not saved, because another program holds the settings file. It works until Neore quits. Change it again to save it."),
        }
    }
}

impl DeviceState {
    pub fn new(data_dir: &Path, sink: Sink) -> Self {
        Self::with_host_binary(data_dir, sink, &crate::ssh::default_binary())
    }

    /// [`Self::new`] launching `binary` (remote shell text) on a server instead of the installed `neore-host`.
    /// For tests that run a throwaway server; nothing a page says reaches it.
    pub fn with_host_binary(data_dir: &Path, sink: Sink, binary: &str) -> Self {
        let settings_path = data_dir.join("device.json");
        // The stored roots are kept as they are: a folder that is unplugged now must survive a save. The
        // planner and the tools canonicalise and filter them at the point of use (`shareable_roots`).
        let (settings, storage) = match store::open(&settings_path) {
            Ok(State::Damaged) => (Settings::default(), Storage::Damaged),
            Ok(state) => (state.value().unwrap_or_default(), Storage::Ok),
            Err(error) => {
                eprintln!("[device-core] device.json could not be read ({error}); nothing is saved in this run");

                let storage = match error {
                    Kept::Unread(_) => Storage::Unread,
                    Kept::NotSetAside(..) => Storage::InTheWay,
                };

                (Settings::default(), storage)
            }
        };

        // Deletions an earlier run was cut short of (the app quit while a removed agent's folder was being deleted).
        crate::acp_install::sweep_trash(data_dir.join("acp-agents").join(".trash"));
        // No install is running as the state starts: what an earlier run left reserved is abandoned.
        crate::acp_install::sweep_trash(
            data_dir
                .join("acp-agents")
                .join(crate::acp_install::INSTALLING_DIR),
        );

        let unattended_runs = crate::unattended::runs::Runs::open(
            &data_dir.join("acp-unattended-runs.json"),
            Clock::read(),
        );

        // Settings that could not be read say nothing of the pairing.
        if storage == Storage::Ok {
            let device_id = settings.pairing.as_ref().map(|pairing| &*pairing.device_id);

            unattended_runs.keep_for(device_id, Clock::read());
        }

        DeviceState {
            panels: panel::PanelLink::default(),
            acp_permissions: AcpPermissions::default(),
            acp_questions: crate::acp_question::AcpQuestions::default(),
            acp_repo_keys: Mutex::new(BTreeMap::new()),
            acp_sessions: crate::acp_sessions::OpenSessions::default(),
            agent_usage_reading: agent_usage::Reading::default(),
            origin_sessions: crate::origin_sessions::OriginSessions::open(
                &data_dir.join("acp-origin-sessions.json"),
                now_ms(),
            ),
            unattended_deadlines: crate::unattended::Deadlines::default(),
            unattended_grants: crate::unattended::grants::Grants::default(),
            unattended_runs,
            audit_path: data_dir.join("device-audit.jsonl"),
            files_limiter: folder_files::FilesLimiter::default(),
            jobs: Jobs::default(),
            last_manifest_at: Mutex::new(0),
            mcp: McpManager::new(data_dir.join("mcp")),
            mcp_import_plan: Mutex::default(),
            mcp_commands: Mutex::default(),
            mcp_import_ids: AtomicU64::new(0),
            mcp_tools: Mutex::default(),
            save_lock: Mutex::default(),
            generation: AtomicU64::new(0),
            pairing_epoch: AtomicU64::new(0),
            consent_epochs: Mutex::default(),
            reads: crate::reads::Reads::default(),
            nonces: Mutex::new(NonceSet::persisted(
                &data_dir.join("device-nonces.json"),
                now_ms(),
            )),
            prompts: Arc::default(),
            settings: Mutex::new(settings),
            settings_path,
            storage: Arc::new(Mutex::new(storage)),
            sink: Arc::from(sink),
            sudo: sudo_prompts::SudoPrompts::default(),
            ssh: SshState {
                agents: Arc::default(),
                binary: binary.to_owned(),
                attempting: Arc::default(),
                bundle: Err("this build ships no host software".to_owned()),
                changed_prompts: Arc::default(),
                keeps: Mutex::default(),
                launches: Mutex::default(),
                connections: Mutex::default(),
                disconnects: Mutex::default(),
                forwards: Mutex::default(),
                paths: SshPaths::under(data_dir, sandbox::home().as_deref()),
                probe: Mutex::default(),
                root: Root::Home,
                #[cfg(test)]
                connector: None,
                #[cfg(test)]
                binary_status: Mutex::new(None),
                host_checks: Mutex::default(),
                upgrading: Mutex::default(),
            },
        }
    }

    /// Gives this engine the host binaries to install, under `root` on a server. The binary it launches there is
    /// the pinned version in that folder.
    #[must_use]
    pub fn with_host_bundle(mut self, bundle: Result<Bundle, String>, root: Root) -> Self {
        self.ssh.binary = root.binary(crate::ssh::HOST_VERSION);
        self.ssh.bundle = bundle;
        self.ssh.root = root;

        self
    }

    /// The host binary of this computer's own platform from the bundle the build ships, after it was hashed against the
    /// manifest: the program the first-party agent starts. The path returned is the one that was hashed. Why not, in the
    /// person's words, when there is no bundle, no entry for this machine, or the file is not the shipped one.
    pub(crate) fn host_binary_for_computer(&self) -> Result<PathBuf, String> {
        const UNAVAILABLE: &str = "Neore's own coding agent is not available here";

        let bundle = self
            .ssh
            .bundle
            .as_ref()
            .map_err(|error| format!("{UNAVAILABLE}: {error}"))?;
        let triple = crate::install::computer_target()
            .ok_or_else(|| format!("{UNAVAILABLE}: this platform has no host software"))?;

        bundle
            .checked_binary(triple)
            .map_err(|error| format!("{UNAVAILABLE}: {error}"))
    }

    /// The program a coding agent starts to reach the app's own MCP server on this computer (`neore-host mcp-bridge`): the
    /// shipped host binary, by the path that was hashed.
    pub fn mcp_bridge_program(&self) -> Result<String, String> {
        self.host_binary_for_computer()?
            .into_os_string()
            .into_string()
            .map_err(|_| "the program's path is not valid text".to_owned())
    }

    /// The folder `device.json` lives in: what else the device keeps on disk (agent installs) goes beside it.
    pub(crate) fn data_dir(&self) -> PathBuf {
        self.settings_path
            .parent()
            .map_or_else(PathBuf::new, Path::to_path_buf)
    }

    pub(crate) fn settings(&self) -> Settings {
        self.settings.lock().unwrap().clone()
    }

    /// Changes the settings under the save lock: each writer reads what the last one saved, then saves its own change.
    pub(crate) fn change_settings<T>(
        &self,
        change: impl FnOnce(&mut Settings) -> Result<T, String>,
    ) -> Result<T, String> {
        self.change_settings_counted(false, change)
    }

    /// [`Self::change_settings`], bumping the generation once the change is validated AND saved, still under the
    /// lock: a failed update leaves the calls waiting on the old settings valid.
    fn change_settings_counted<T>(
        &self,
        bump: bool,
        change: impl FnOnce(&mut Settings) -> Result<T, String>,
    ) -> Result<T, String> {
        self.change_settings_committed(bump, change, |_| {})
    }

    /// [`Self::change_settings_counted`], running `committed` with the change's value once it is saved, still under the lock: what
    /// must move only when the settings did (the epochs) is not moved by a change that fails.
    fn change_settings_committed<T>(
        &self,
        bump: bool,
        change: impl FnOnce(&mut Settings) -> Result<T, String>,
        committed: impl FnOnce(&T),
    ) -> Result<T, String> {
        let _guard = self.save_lock.lock().unwrap();
        let mut settings = self.settings();
        let value = change(&mut settings)?;

        self.save(settings)?;

        if bump {
            self.generation.fetch_add(1, Ordering::SeqCst);
        }

        committed(&value);
        self.unattended_grants_hold();

        Ok(value)
    }

    fn storage(&self) -> Storage {
        *self.storage.lock().unwrap()
    }

    fn save(&self, settings: Settings) -> Result<(), String> {
        if let Some(refusal) = self.storage().refusal() {
            return Err(refusal.into());
        }

        let previous = self.settings();
        let (storage, sink) = (Arc::clone(&self.storage), Arc::clone(&self.sink));

        store::save_over(&self.settings_path, &previous, &settings, move |saved| {
            let mut storage = storage.lock().unwrap();
            let next = match (saved, *storage) {
                (Err(_), _) => Storage::NotSaved,
                // Said until the app quits, whatever is saved first.
                (Ok(()), Storage::Damaged) => Storage::Damaged,
                (Ok(()), _) => Storage::Ok,
            };

            if std::mem::replace(&mut *storage, next) != next {
                drop(storage);
                sink(Event::Changed);
            }
        })?;
        *self.settings.lock().unwrap() = settings;

        Ok(())
    }

    pub(crate) fn emit(&self, event: Event) {
        (self.sink)(event);
    }

    pub fn reap_idle_servers(&self) {
        self.mcp.reap(&self.settings().mcp_servers);
        self.jobs.reap();
    }

    /// Stops every background command: the computer was removed on the web.
    pub fn stop_jobs(&self) {
        self.jobs.revoke();
    }

    /// The servers still running and the commands still running that wake their chat, each with its chat and whether it
    /// is one of the latter.
    pub fn shell_servers(&self) -> Vec<(String, String, bool)> {
        self.jobs.servers()
    }

    /// The backend's word, brought by the app's page, that these commands' chats are still there.
    pub fn keep_shell_servers(&self, ids: &[String]) {
        self.jobs.keep_servers(ids);
    }

    /// Background commands still running, for the question the app asks before it quits.
    pub fn running_jobs(&self) -> usize {
        self.jobs.running()
    }

    pub fn stop_servers(&self) {
        self.jobs.close();
        self.mcp.stop_all();
        self.close_hosts();
    }

    pub(crate) fn audit(&self, entry: Value) {
        append_audit(&self.audit_path, &entry);
    }

    /// The prompt the approval window should show.
    pub fn prompt_current(&self) -> Option<Prompt> {
        self.prompts.current()
    }

    /// Answers one prompt. `answer` is `deny`, `once` or `always`.
    pub fn prompt_answer(&self, id: u64, answer: &str) -> Result<(), String> {
        self.prompts
            .answer(id, Answer::parse(answer).ok_or("unknown answer")?)
    }

    /// Answers a passphrase or `sudo` prompt with what the user typed; `keep` lets the chat use a `sudo` password again, and
    /// `save` saves it for Touch ID once `sudo` accepted it, where the question offered that.
    pub fn prompt_secret(
        &self,
        id: u64,
        secret: String,
        keep: bool,
        save: bool,
    ) -> Result<(), String> {
        self.prompts.answer_secret(
            id,
            Given {
                by: By::Typing { save },
                keep,
                secret: secret.into(),
            },
        )
    }

    /// Closing the approval window is a "no" to everything it was asking.
    pub fn deny_prompts(&self) {
        self.prompts.deny_all();
        self.acp_decline_all();
    }

    pub fn status(&self) -> StatusView {
        let pairing = self.settings().pairing;

        StatusView {
            account_label: pairing
                .as_ref()
                .map(|pairing| pairing.account_label.clone()),
            device_id: pairing.map(|pairing| pairing.device_id),
            hosts: self.host_statuses(),
            platform: platform(),
        }
    }

    /// Stores a pairing — only after the user confirms it in the approval window.
    /// `Ok(false)` when the user declined or did not answer.
    pub fn pair(&self, device_id: &str, secret: &str, account_label: &str) -> Result<bool, String> {
        let account_label = account_label.trim().to_owned();

        if !valid_pairing(device_id, secret, &account_label) {
            return Err("invalid pairing".into());
        }

        // Nothing could be saved after a yes, so the person is not asked.
        if let Some(refusal) = self.storage().refusal() {
            return Err(refusal.into());
        }

        if self
            .prompts
            .current()
            .is_some_and(|prompt| matches!(prompt.body, PromptBody::Pairing { .. }))
        {
            return Err("already waiting for a pairing confirmation".into());
        }

        let answer = self.prompts.ask(
            PromptBody::Pairing {
                account_label: account_label.clone(),
            },
            now_ms() + PAIRING_WAIT.as_millis() as u64,
            PAIRING_WAIT,
            |prompt| {
                self.emit(Event::Prompt {
                    prompt: prompt.clone(),
                })
            },
        );

        if !matches!(answer, Answer::Once | Answer::Always) {
            return Ok(false);
        }

        // Counted: a call approved under the previous pairing must not run under this one.
        self.change_settings_committed(
            true,
            |settings| {
                // The servers belong to the pairing that registered them; another device id cannot speak for them.
                if settings
                    .pairing
                    .as_ref()
                    .is_none_or(|current| current.device_id != device_id)
                {
                    settings.hosts.clear();
                }

                agent_usage::end(settings);
                settings.pairing = Some(Pairing {
                    account_label,
                    device_id: device_id.to_owned(),
                    secret: secret.to_owned(),
                });
                agent_usage::repaired(settings);
                settings.allow_rules.clear();
                // Consent to send an account's skills and rules to local agents is that account's: a new pairing asks again, for
                // this computer and for the servers it keeps (a re-pair of the same device keeps them).
                revoke_account_consents(settings);

                Ok(())
            },
            |()| {
                self.pairing_epoch.fetch_add(1, Ordering::SeqCst);
                self.acp_repo_keys.lock().unwrap().clear();
                self.acp_sessions.clear();
                self.unattended_grants.clear();
                self.unattended_runs.clear();
                self.jobs.revoke();
            },
        )?;
        self.agent_usage_changed();
        self.stop_panels_unless_allowed();
        self.drop_stale_connections();
        self.end_saved_sudo(sudo_prompts::SudoEnd::Pairing);
        self.sudo_settings_changed(true);
        // The window shows the switch off, and the site sends its manifest again.
        self.emit(Event::Changed);

        Ok(true)
    }

    /// Whether the person has switched account guidance on for this computer (`None`) or one of its servers, as saved now.
    /// Reads the settings in memory only, unlike [`Self::settings_view`], which also resolves the shared folders.
    pub fn acp_context_allowed(&self, host: Option<&str>) -> bool {
        let settings = self.settings();

        match host {
            None => settings.acp_context,
            Some(device_id) => settings
                .hosts
                .iter()
                .any(|host| host.device_id == device_id && host.acp_context),
        }
    }

    /// Why a call that nobody typed may not run now, or `None` when it may: the switch for its kind of origin is off, or was switched off since the call was signed.
    pub fn origin_refusal(
        &self,
        call_id: &str,
        origin: &CallOrigin,
        at: &OriginPlace,
    ) -> Option<&'static str> {
        let settings = self.settings();

        match origin.kind {
            OriginKind::ApiKey => (settings.key_starts.as_deref() != Some(&origin.switch_id))
                .then_some(crate::acp_call::KEY_STARTS_OFF),
            OriginKind::Unattended => self.unattended_refusal(&settings, call_id, origin, at),
        }
    }

    /// The epoch that moves with every pairing and unpair (`SettingsView::pairing_epoch` without building the view).
    pub fn pairing_epoch(&self) -> u64 {
        self.pairing_epoch.load(Ordering::SeqCst)
    }

    /// Whether the person has switched on the review of other tools' MCP config files, as saved now. Memory only.
    pub fn mcp_import_allowed(&self) -> bool {
        self.settings().mcp_import
    }

    /// Plans a read of the named tools' MCP config files and keeps the plan, which a later [`Self::mcp_import_run`] opens
    /// by the returned id. Refused while the switch is off. A plan replaces an earlier one: one confirmation waits at a time.
    /// Resolves paths, which a hung mount stalls: call it off the app's main thread.
    pub fn mcp_import_plan(
        &self,
        tools: &[&str],
        scope: mcp_import::Scope,
    ) -> Result<(u64, String), String> {
        let (settings, generation) = {
            let _guard = self.save_lock.lock().unwrap();

            (self.settings(), self.generation.load(Ordering::SeqCst))
        };

        if !settings.mcp_import {
            return Err("importing MCP servers is switched off on this computer".into());
        }

        let roots = shareable_roots(&settings.roots);
        let plan = mcp_import::plan(tools, scope, canonical_home(), &roots)?;
        let detail = plan.detail();
        let id = self.mcp_import_ids.fetch_add(1, Ordering::SeqCst) + 1;

        *self.mcp_import_plan.lock().unwrap() = Some(PlannedImport {
            generation,
            id,
            plan,
        });

        Ok((id, detail))
    }

    /// Reads the files of plan `id`, once: the plan is gone afterwards, whatever the outcome. Refused when the switch was
    /// turned off, or any setting changed since the plan (a pairing, a shared folder), so what the person confirmed is
    /// what is opened. Files that are not the approved ones are refused one by one by [`mcp_import::Plan::run`].
    pub fn mcp_import_run(&self, id: u64) -> Result<Vec<mcp_import::Listing>, String> {
        let planned = {
            let mut slot = self.mcp_import_plan.lock().unwrap();

            match slot.take() {
                Some(planned) if planned.id == id => planned,
                other => {
                    *slot = other;

                    return Err("that import is no longer waiting".into());
                }
            }
        };
        let unchanged = || {
            let _guard = self.save_lock.lock().unwrap();

            (
                self.settings(),
                self.generation.load(Ordering::SeqCst) == planned.generation,
            )
        };
        let (settings, holds) = unchanged();

        if !settings.mcp_import || !holds {
            return Err("settings changed while you were confirming, so nothing was read".into());
        }

        let listings = planned.plan.run(&shareable_roots(&settings.roots));
        let (settings, holds) = unchanged();

        // The read holds no lock: a setting saved during it (a folder unshared, a pairing) voids what it found.
        if !settings.mcp_import || !holds {
            return Err("settings changed while the files were read, so nothing was kept".into());
        }

        Ok(listings)
    }

    /// Drops plan `id` without reading anything (a "no", or a plan that took too long).
    pub fn mcp_import_discard(&self, id: u64) {
        let mut slot = self.mcp_import_plan.lock().unwrap();

        if slot.as_ref().is_some_and(|planned| planned.id == id) {
            *slot = None;
        }
    }

    /// Replaces the saved local servers with `servers`: validated, with the caches of a removed or changed server and the
    /// "Always allow" rules and tool metadata of a changed one dropped. Returns the servers whose private folder is to be
    /// deleted once the change is saved. The one place a server list is changed, whoever asks.
    fn set_servers(
        &self,
        settings: &mut Settings,
        servers: Vec<McpServerConfig>,
    ) -> Result<Vec<String>, String> {
        validate_servers(&servers)?;

        let changed = changed_server_names(&settings.mcp_servers, &servers);
        // A removed server, or one with another command, does not inherit the caches of the old one.
        let wipe = servers_to_wipe(&settings.mcp_servers, &servers);

        drop_rules_of_changed_servers(&settings.mcp_servers, &servers, &mut settings.allow_rules);
        settings.mcp_servers = servers;
        // The cached `readOnly` flags of a removed or changed server describe the old one. Dropping them
        // makes its MCP calls fail closed until the next manifest, so none can skip its prompt on stale
        // metadata; the tools of servers that did not change stay, so a call to one is not cancelled.
        self.mcp_tools
            .lock()
            .unwrap()
            .retain(|_, tool| !changed.contains(&tool.server));

        Ok(wipe)
    }

    /// The epoch of the guidance consent for this computer (`None`) or one of its servers, as saved now: the pairing's and the
    /// target's own. A call prepared under an older one was judged under consent that has gone; another target's change is not one.
    pub fn guidance_epoch(&self, target: Option<&str>) -> u64 {
        let own = self
            .consent_epochs
            .lock()
            .unwrap()
            .get(target.unwrap_or(""))
            .copied()
            .unwrap_or(0);

        self.pairing_epoch.load(Ordering::SeqCst) + own
    }

    /// Moves the epoch of every target whose switch changed. Called once the change is saved, under the save lock.
    fn consent_changed(&self, targets: &[String]) {
        let mut epochs = self.consent_epochs.lock().unwrap();

        for target in targets {
            *epochs.entry(target.clone()).or_insert(0) += 1;
        }
    }

    pub fn settings_view(&self) -> SettingsView {
        // The settings and the epoch are read under the lock every change of them is made under, so a view never shows one pairing's
        // account beside another's epoch.
        let guard = self.save_lock.lock().unwrap();
        let settings = self.settings();
        let pairing_epoch = self.pairing_epoch.load(Ordering::SeqCst);
        let host_epochs: HashMap<String, u64> = settings
            .hosts
            .iter()
            .map(|host| {
                (
                    host.device_id.clone(),
                    self.guidance_epoch(Some(&host.device_id)),
                )
            })
            .collect();

        drop(guard);

        let hosts = self.host_views(&settings, &host_epochs);

        let storage = self.storage();
        // Not waited for: a call that is being written down holds the list, and none is while the wait lasts.
        let wait = self
            .nonces
            .try_lock()
            .ok()
            .and_then(|mut nonces| nonces.wait_left(now_ms()))
            .map(|left| format!("No tool runs here yet: {}.", envelope::wait_words(left)));
        let notes: Vec<String> = storage
            .note()
            .map(str::to_owned)
            .into_iter()
            .chain(wait)
            .collect();

        SettingsView {
            account_label: settings
                .pairing
                .as_ref()
                .map(|pairing| pairing.account_label.clone()),
            acp_context: settings.acp_context,
            acp_remote_sign_in: settings.acp_remote_sign_in,
            acp_ssh_agent: settings.acp_ssh_agent,
            agent_steering: settings.agent_steering,
            agent_usage: settings.agent_usage_since.is_some(),
            agent_usage_sources: agent_usage::ticked(&settings).into_keys().collect(),
            key_starts: settings.key_starts.is_some(),
            allow_rules: settings.allow_rules.clone(),
            allow_shell_network: settings.shell_network_tier() == NetworkTier::On,
            audit_path: self.audit_path.to_string_lossy().into_owned(),
            browser_tools: settings.browser_tools,
            simulator_tools: settings.simulator_tools,
            dependencies_unavailable: sandbox::dependencies_support().err(),
            hosts,
            mcp_import: settings.mcp_import,
            sudo_prompts: settings.sudo_prompts,
            sudo_unavailable: self.sudo_unavailable(),
            #[cfg(unix)]
            sudo_touch_id: self.sudo_touch_id(),
            mcp_status: mcp_status(&settings),
            mcp_servers: settings.mcp_servers.clone(),
            paired: settings.pairing.is_some(),
            pairing_epoch,
            require_shell_sandbox: !settings.allow_unsandboxed_shell,
            root_notes: root_notes(&settings.roots),
            roots: settings.roots.clone(),
            settings_unread: storage.refusal().is_some(),
            shell_network: settings.shell_network_tier(),
            storage_note: (!notes.is_empty()).then(|| notes.join(" ")),
            sandbox_unavailable: match sandbox::support() {
                sandbox::Support::Available(_) => None,
                sandbox::Support::Unavailable(reason) => Some(reason),
            },
        }
    }

    /// Whether no `settings_update` has run since `generation` was read. Takes the save lock, so an update that is
    /// in flight has finished (and bumped) before this answers.
    #[cfg(test)]
    fn settings_unchanged(&self, generation: u64) -> bool {
        let _guard = self.save_lock.lock().unwrap();

        self.generation.load(Ordering::SeqCst) == generation
    }

    /// Whether the approval still covers the call right before it starts. Settings untouched since planning: yes.
    /// Changed meanwhile: the call is planned again from what is saved now and must come out as the very same action,
    /// so an unrelated change (another folder shared) lets it run while a removed folder, a shell policy or a replaced
    /// server does not. A call that skipped its prompt on an allow rule also needs that rule to still be there. The
    /// lock is not held while the action runs.
    fn approval_holds(
        &self,
        generation: u64,
        (tool, input, tainted): (&str, &Value, bool),
        action: &Action,
        rule_approved: bool,
        pairing: &Pairing,
    ) -> bool {
        self.replanned_since(generation, pairing, |current, mcp_tools| {
            plan(tool, input, current, mcp_tools).is_ok_and(|again| again == *action)
                && (!rule_approved
                    || decide(tool, tainted, action.read_only(), &current.allow_rules).0)
        })
        .is_some_and(|valid| self.unchanged_since(valid, pairing))
    }

    /// The generation an approval given under `generation` is still good for, or `None` when it no longer is: the
    /// pairing is not the saved one, or `replans_same` says the settings saved since no longer plan the call to the
    /// approved action. The settings and MCP tools are copied under the save lock, but `replans_same` runs WITHOUT it:
    /// planning resolves paths, which a hung mount stalls, and a settings change must never wait on that. An answer
    /// for a changed generation holds only while [`Self::unchanged_since`] it (checked by the caller under the lock).
    fn replanned_since(
        &self,
        generation: u64,
        pairing: &Pairing,
        replans_same: impl FnOnce(&Settings, &HashMap<String, McpToolRef>) -> bool,
    ) -> Option<u64> {
        let (now, current, mcp_tools) = {
            let _guard = self.save_lock.lock().unwrap();
            let current = self.settings();

            // The call was verified and approved under one pairing; another (a re-pair, even of the same device) is
            // another secret, and nothing approved before it carries over.
            if current.pairing.as_ref() != Some(pairing) {
                return None;
            }

            let now = self.generation.load(Ordering::SeqCst);

            if now == generation {
                return Some(now);
            }

            (now, current, self.mcp_tools.lock().unwrap().clone())
        };

        replans_same(&current, &mcp_tools).then_some(now)
    }

    /// Whether nothing was saved since `generation` and `pairing` is still the saved one, under the save lock (an
    /// update in flight has finished first). The pairing is compared on its own, so the check never relies on every
    /// pairing change bumping the generation.
    fn unchanged_since(&self, generation: u64, pairing: &Pairing) -> bool {
        let _guard = self.save_lock.lock().unwrap();

        self.settings().pairing.as_ref() == Some(pairing)
            && self.generation.load(Ordering::SeqCst) == generation
    }

    pub fn settings_update(&self, update: SettingsUpdate) -> Result<SettingsView, String> {
        // Filled by the change below and acted on once it is saved: a save that fails deletes nothing.
        let mut wipe: Vec<String> = Vec::new();
        let unpair = update.unpair;

        let touch_id_refused = (update.sudo_touch_id == Some(true))
            .then(|| self.sudo_touch_id_refused())
            .flatten();

        if let Some(end) = sudo_prompts::SudoEnd::of(&update) {
            self.end_saved_sudo(end);
        }

        // What a running background command was approved under: when it narrows, they all stop.
        let shell_policy = |settings: &Settings| {
            (
                settings.roots.clone(),
                settings.shell_network_tier(),
                settings.allow_unsandboxed_shell,
            )
        };
        let policy_before = shell_policy(&self.settings());
        let turned_on = turned_on(&update);

        self.change_settings_committed(
            true,
            |settings| {
            let enabling_folder = update
                .folder_features
                .as_ref()
                .is_some_and(FolderFeaturesUpdate::enables);

            let pairing_moved = update
                .expect_pairing_epoch
                .is_some_and(|expected| expected != self.pairing_epoch.load(Ordering::SeqCst));

            // A switch confirmed in the window while one pairing was in force is not switched on under another: the update
            // names the epoch the window read before it asked, and a pairing or unpair since has moved it.
            if let Some(stays) = turned_on.filter(|_| pairing_moved) {
                return Err(format!(
                    "the pairing changed while you were confirming, so {stays} stays off; confirm again"
                ));
            }

            if enabling_folder && pairing_moved {
                return Err(
                    "the pairing changed while you were confirming, so the folder's switch stays off; confirm again"
                        .into(),
                );
            }

            // A folder's switch is that account's consent as well, and unlike guidance it cannot be told from a stale
            // confirmation without the epoch: turning one on names it.
            if enabling_folder && update.expect_pairing_epoch.is_none() {
                return Err("a folder switch is turned on from the device window, which names the pairing it read".into());
            }

            // The same for a server: what was confirmed for one server is not applied to the server that replaced it, nor after its own
            // consent changed. The epoch is the pairing's and that server's own, which pairing the server (again) moves.
            if let Some(host) = update.host.as_ref().filter(|host| host.acp_context == Some(true)) {
                if host
                    .expect_epoch
                    .is_some_and(|expected| expected != self.guidance_epoch(Some(&host.device_id)))
                {
                    return Err(
                        "the server changed while you were confirming, so guidance stays off; confirm again"
                            .into(),
                    );
                }
            }

            let consent_before = consent_of(settings);

            if let Some(roots) = update.roots {
                settings.roots = validate_roots(&roots)?;
            }

            if let Some(servers) = update.mcp_servers {
                wipe = self.set_servers(settings, servers)?;
            }

            if let Some(allowed) = update.acp_context {
                settings.acp_context = allowed;
            }

            if let Some(allowed) = update.mcp_import {
                settings.mcp_import = allowed;
            }

            if let Some(allowed) = update.acp_remote_sign_in {
                settings.acp_remote_sign_in = allowed;
            }

            if let Some(allowed) = update.agent_steering {
                settings.agent_steering = allowed;
            }

            if let Some(allowed) = update.key_starts {
                if !allowed {
                    settings.key_starts = None;
                } else if update.expect_pairing_epoch.is_none() {
                    // It lets text the person did not type reach an agent: never without the pairing the person said yes under.
                    return Err("starts from API keys are turned on from the device window, which names the pairing it read".into());
                } else if settings.key_starts.is_none() {
                    settings.key_starts = Some(envelope::new_switch_id()?);
                }
            }

            if let Some(unattended) = &update.unattended {
                unattended.apply(settings, update.expect_pairing_epoch.is_some())?;
            }

            if let Some(allowed) = update.acp_ssh_agent {
                settings.acp_ssh_agent = allowed;
            }

            if let Some(allowed) = update.sudo_prompts {
                settings.sudo_prompts = allowed;
                settings.sudo_touch_id &= allowed;
            }

            if let Some(allowed) = update.sudo_touch_id {
                if allowed {
                    if let Some(reason) = touch_id_refused {
                        return Err(reason);
                    }

                    if !settings.sudo_prompts {
                        return Err("let coding agents ask for your password first".into());
                    }

                    // It puts a password on the disk: never without the pairing the person said yes under.
                    if update.expect_pairing_epoch.is_none() {
                        return Err("Touch ID for sudo is turned on from the device window, which names the pairing it read".into());
                    }
                }

                settings.sudo_touch_id = allowed;
            }

            if let Some(allowed) = update.browser_tools {
                settings.browser_tools = allowed;
            }

            if let Some(allowed) = update.simulator_tools {
                settings.simulator_tools = allowed;
            }

            if let Some(on) = update.agent_usage {
                agent_usage::switch(settings, on, update.expect_pairing_epoch.is_some())?;
            }

            for (source, on) in update.agent_usage_sources.iter().flatten() {
                agent_usage::tick(settings, *source, *on, update.expect_pairing_epoch.is_some())?;
            }

            if let Some(features) = &update.folder_features {
                acp_worktree::apply_features(settings, features)?;
            }

            if let Some(required) = update.require_shell_sandbox {
                settings.allow_unsandboxed_shell = !required;
            }

            if let Some(tier) = update.shell_network {
                settings.set_shell_network(tier);
            } else if let Some(allowed) = update.allow_shell_network {
                settings.set_shell_network(if allowed {
                    NetworkTier::On
                } else {
                    NetworkTier::Off
                });
            }

            // Rules are only ever REMOVED here; one is added by answering "Always allow".
            if let Some(rules) = update.allow_rules {
                settings.allow_rules.retain(|rule| rules.contains(rule));
            }

            if let Some(host) = &update.host {
                hosts::apply_update(settings, host)?;
            }

            if update.unpair {
                self.prompts.deny_all();
                agent_usage::end(settings);
                settings.pairing = None;
                settings.hosts.clear();
                settings.allow_rules.clear();
                revoke_account_consents(settings);
            }

            Ok(consent_changes(&consent_before, &consent_of(settings)))
            },
            |changed| {
                if unpair {
                    self.pairing_epoch.fetch_add(1, Ordering::SeqCst);
                    self.acp_repo_keys.lock().unwrap().clear();
                    self.acp_sessions.clear();
                    self.unattended_grants.clear();
                    self.unattended_runs.clear();
                }

                self.consent_changed(changed);
            },
        )?;
        self.agent_usage_changed();
        self.mcp.forget(&wipe);
        self.stop_panels_unless_allowed();
        self.drop_stale_connections();

        self.sudo_settings_changed(unpair);

        if unpair || narrows(&policy_before, &shell_policy(&self.settings())) {
            self.jobs.revoke();
        }

        // A probe belongs to the pairing that is gone: the next account must not inherit an open connection.
        if update.unpair {
            self.close_probe();
        }

        // Forwarding is chosen when the master starts, so the master it changes for is ended, whoever else rides it.
        if let Some(host) = update.host.filter(|host| host.forward_agent.is_some()) {
            self.host_restart(&host.device_id);
        }

        self.emit(Event::Changed);

        Ok(self.settings_view())
    }

    /// The last 200 audit lines, newest first.
    pub fn audit_tail(&self) -> Vec<String> {
        let text = stdfs::read_to_string(&self.audit_path).unwrap_or_default();
        let lines: Vec<&str> = text.lines().collect();

        lines[lines.len().saturating_sub(200)..]
            .iter()
            .rev()
            .map(|line| (*line).to_owned())
            .collect()
    }

    /// Verifies, asks, runs and signs one call the page relayed.
    pub fn execute(&self, signed: &Signed) -> Result<Signed, String> {
        // Read before the settings, so an update in between only ever makes the call look stale.
        let generation = self.generation.load(Ordering::SeqCst);
        // Likewise for the background commands: one approved before they were all stopped starts nothing.
        let jobs_epoch = self.jobs.epoch();
        let settings = self.settings();

        // A call for a server this computer speaks for: its envelope names the server, and only that server's
        // secret verifies it.
        if let Some(host) = hosts::host_named_by(&settings, &signed.payload) {
            return self.execute_host(host, signed);
        }

        let pairing = usable_pairing(&settings)?;
        let call = envelope::verify_call(
            &pairing.secret,
            &pairing.device_id,
            signed,
            now_ms(),
            &mut self.nonces.lock().unwrap(),
        )?;

        // Coding-agent commands carry no nonce and are handled by the main process (`acp_call.rs`).
        if crate::acp_call::is_acp_tool(&call.tool) {
            return Err("coding-agent commands go through the host channel".into());
        }

        let tainted = !call.tainted_by.is_empty();
        // A copy, so the lock is not held while an instruction-file plan touches the home folder: a hung mount there
        // would otherwise stall `replanned_since`, which takes this lock under `save_lock`, and every settings update.
        let mcp_tools = self.mcp_tools.lock().unwrap().clone();
        // Only a click in the app's settings starts an instruction-file or skill call, and the prompt says the agent did not ask: one
        // that names a chat is refused before it is shown. The backend never signs one (`createDeviceCall`).
        let planned = if is_settings_tool(&call.tool) && call.thread_id.is_some() {
            Err(format!(
                "{} is started only from the settings, never by a chat",
                call.tool
            ))
        } else {
            plan(&call.tool, &call.input, &settings, &mcp_tools).and_then(|action| {
                // Before the person is asked: a write that would undo someone's change is not theirs to spot.
                match self.reads.refusal(call.thread_id.as_deref(), &action) {
                    Some(refusal) => Err(refusal.to_owned()),
                    None => Ok(action),
                }
            })
        };
        let mut detail = String::new();

        let outcome = match planned {
            Err(error) => Outcome::failed("denied", error),
            Ok(action) => {
                // A panel call is worded by the panel, from the page or screen it is about. What it cannot say is not asked.
                let panel = match &action {
                    Action::Panel(request) => match self.describe_panel(request, &call) {
                        Ok(described) => Some(described),
                        Err(error) => {
                            return Ok(self.signed_result(
                                (&pairing.secret, &pairing.device_id, None),
                                &call,
                                &detail,
                                Outcome::failed("rule", error),
                            ));
                        }
                    },
                    _ => None,
                };

                let worded = panel.as_ref().map_or_else(
                    || shell_jobs::detail(&action, &call),
                    |described| {
                        // The panel's words come from the page on screen: spelled like any other text an agent or a site wrote.
                        let spelled = unseen::spell(&described.detail, TextKind::Prose);

                        Worded {
                            text: spelled.text,
                            hidden: spelled.alarm,
                        }
                    },
                );
                let input = unseen::spell_input(&call.tool, &call.input);

                let hidden_characters = worded.hidden || input.alarm;

                detail = worded.text;

                // Reading or stopping a command the person already approved asks nothing: it starts nothing.
                let job_call = matches!(action, Action::Job(_));
                let (skip_prompt, offer_always) = if job_call {
                    (true, false)
                } else {
                    // A remembered yes is for the tool, and the person has not read what it is asked to do this time: a
                    // request with a hidden character is decided like a tainted one, so it asks and never offers "Always".
                    decide(
                        &call.tool,
                        tainted || hidden_characters,
                        action.read_only(),
                        &settings.allow_rules,
                    )
                };
                let answer = if skip_prompt {
                    Answer::Once
                } else {
                    let wait = Duration::from_millis(call.expires_at.saturating_sub(now_ms()));
                    let body = PromptBody::Call {
                        allow_always: offer_always,
                        detail: detail.clone(),
                        hidden_characters,
                        host: None,
                        input: input.text,
                        sandbox: sandbox_state(&action),
                        tainted_by: call.tainted_by.clone(),
                        thread_title: call.thread_title.clone(),
                        tool: call.tool.clone(),
                        tool_kind: action.kind().to_owned(),
                    };

                    self.prompts.ask(body, call.expires_at, wait, |prompt| {
                        self.emit_progress(
                            &pairing.secret,
                            &pairing.device_id,
                            &call.call_id,
                            "prompting",
                        );
                        self.emit(Event::Prompt {
                            prompt: prompt.clone(),
                        });
                    })
                };

                let decision = match (skip_prompt, answer) {
                    (true, _) => "rule",
                    (false, Answer::Once) => "once",
                    (false, Answer::Always) => "always",
                    (false, Answer::Deny) => "denied",
                    (false, Answer::Timeout) => "timeout",
                };

                // The settings can change while the prompt is open (a folder unshared, shell network off, a
                // server replaced, a rule removed). The rule is saved only if the call still plans to the approved
                // action (replanned outside the save lock) and nothing was saved since that answer, checked under the
                // lock, so a replaced server never inherits it; the dispatch below checks again, so the call never
                // starts under a policy the owner has since changed.
                if answer == Answer::Always && offer_always {
                    let valid = self.replanned_since(generation, &pairing, |current, mcp_tools| {
                        plan(&call.tool, &call.input, current, mcp_tools)
                            .is_ok_and(|again| again == action)
                    });
                    let _ = self.change_settings(|next| {
                        if next.pairing.as_ref() != Some(&pairing) {
                            return Err("the pairing changed while waiting".to_owned());
                        }

                        if valid != Some(self.generation.load(Ordering::SeqCst)) {
                            return Err("the settings changed while waiting".to_owned());
                        }

                        if !next.allow_rules.contains(&call.tool) {
                            next.allow_rules.push(call.tool.clone());
                        }

                        Ok(())
                    });
                }

                // An absolute deadline: the waits below (the save lock) count against it, so nothing starts once
                // the request has expired, however long they took.
                let remaining = call.expires_at.saturating_sub(now_ms());
                let deadline = std::time::Instant::now() + Duration::from_millis(remaining);

                let still_paired = self
                    .settings()
                    .pairing
                    .is_some_and(|current| current.device_id == pairing.device_id);

                match answer {
                    Answer::Deny | Answer::Timeout => Outcome::denied(decision),
                    _ if !still_paired => {
                        Outcome::failed(decision, "the computer was unpaired while waiting")
                    }
                    _ if !job_call && !self.approval_holds(
                        generation,
                        (&call.tool, &call.input, tainted),
                        &action,
                        skip_prompt,
                        &pairing,
                    ) =>
                    {
                        Outcome::failed(
                        decision,
                            "the shared folders, shell settings, MCP server or allow rule changed while waiting",
                        )
                    }
                    _ if remaining == 0 => {
                        Outcome::failed(decision, EXPIRED_BEFORE_START)
                    }
                    _ => {
                        self.emit_progress(&pairing.secret, &pairing.device_id, &call.call_id, "running");

                        if let Some(described) = &panel {
                            return Ok(self.signed_result(
                                (&pairing.secret, &pairing.device_id, None),
                                &call,
                                &detail,
                                self.run_panel(described, deadline, decision),
                            ));
                        }

                        self.run_job_action(action, &call, jobs_epoch, deadline, decision)
                            .unwrap_or_else(|action| {
                                run_action(self, action, deadline, decision, (&pairing, call.thread_id.as_deref()))
                            })
                    }
                }
            }
        };

        Ok(self.signed_result(
            (&pairing.secret, &pairing.device_id, None),
            &call,
            &detail,
            outcome,
        ))
    }

    /// Audits one call and signs its result with the secret of the device it was for (`who` is that secret, the
    /// device id and, for a server, its name).
    fn signed_result(
        &self,
        who: (&str, &str, Option<&str>),
        call: &envelope::CallEnvelope,
        detail: &str,
        outcome: Outcome,
    ) -> Signed {
        let (secret, device_id, host) = who;
        let mut audit = json!({
            "at": now_ms(), "callId": call.call_id, "decision": outcome.decision, "detail": cap_utf8(detail, 1000).0,
            "status": outcome.status, "taintedBy": call.tainted_by, "thread": call.thread_title, "tool": call.tool,
        });

        if let Some(host) = host {
            audit["host"] = json!(host);
        }

        self.audit(audit);

        sign_result(secret, device_id, &call.call_id, outcome)
    }

    /// Signs one batch of coding-agent turn output for the backend's ingest route. Only a payload that names
    /// itself a turn post for THIS device is signed, so this is no general signing oracle.
    pub fn sign_turn(&self, payload: &str) -> Result<String, String> {
        let parsed: Value =
            serde_json::from_str(payload).map_err(|_| "the turn post is not JSON")?;

        if parsed.get("v") != Some(&json!(1)) || parsed.get("kind") != Some(&json!("turn")) {
            return Err("the post is not a turn post for this computer".into());
        }

        // A coding agent on a server posts as the server: its own device, its own secret, which only this computer
        // holds. The device the post names decides the secret; a post naming any other device is not signed.
        if let Some(host) = self.server_named_by(payload) {
            if host.secret.is_empty() {
                return Err(
                    "the server's secret is unavailable: the keychain could not be read".into(),
                );
            }

            return Ok(envelope::sign(&host.secret, Domain::Turn, payload));
        }

        let pairing = usable_pairing(&self.settings())?;

        if parsed.get("deviceId").and_then(Value::as_str) != Some(pairing.device_id.as_str()) {
            return Err("the post is not a turn post for this computer".into());
        }

        Ok(envelope::sign(&pairing.secret, Domain::Turn, payload))
    }

    /// Whether `payload` is the backend's signed notice that this computer, or the named server, was removed from the account. False for
    /// every doubt: another device, a signature that does not hold, a pairing that is gone, a secret the keychain does not give.
    pub fn removal_notice_holds(&self, device_id: &str, payload: &str, signature: &str) -> bool {
        let signed = envelope::Signed {
            payload: payload.to_owned(),
            signature: signature.to_owned(),
        };

        if self.signer_for(&signed).is_ok_and(|signer| {
            signer.device_id == device_id
                && envelope::removal_notice_holds(&signer.secret, device_id, &signed)
        }) {
            return true;
        }

        // A pairing that is gone here and still owes the backend a deletion: its removal there ends that.
        self.settings().agent_usage_owed.iter().any(|owed| {
            owed.device_id == device_id
                && !owed.secret.is_empty()
                && envelope::removal_notice_holds(&owed.secret, device_id, &signed)
        })
    }

    /// Signs one request to the backend's device upload route. Only a payload that names itself an upload request
    /// for THIS device, for one of the three methods the route takes, is signed: no general signing oracle.
    pub fn sign_upload(&self, payload: &str) -> Result<String, String> {
        let pairing = usable_pairing(&self.settings())?;
        let parsed: Value =
            serde_json::from_str(payload).map_err(|_| "the upload request is not JSON")?;
        let method = parsed.get("method").and_then(Value::as_str);

        if parsed.get("v") != Some(&json!(1))
            || parsed.get("kind") != Some(&json!("upload"))
            || parsed.get("deviceId").and_then(Value::as_str) != Some(pairing.device_id.as_str())
            || !matches!(method, Some("POST" | "PATCH" | "HEAD"))
        {
            return Err("the request is not an upload request for this computer".into());
        }

        Ok(envelope::sign(&pairing.secret, Domain::Upload, payload))
    }

    /// Signs one question or report to the backend's worktree route (hex HMAC under the `worktree_state` domain). Only a payload that names
    /// itself for THIS device and holds nothing but worktree ids (eight lower-case hex digits, 1 to 50) or, for a report, such ids with the one of
    /// two outcomes is signed: never a path, and no general signing oracle. The computer's own pairing signs it; a server's worktrees are not asked about.
    pub fn sign_worktree_state(&self, payload: &str) -> Result<String, String> {
        let pairing = usable_pairing(&self.settings())?;
        let parsed: Value =
            serde_json::from_str(payload).map_err(|_| "the worktree request is not JSON")?;
        let refused = || "the request is not a worktree request for this computer".to_string();

        if parsed.get("v") != Some(&json!(1))
            || parsed.get("kind") != Some(&json!("worktree_state"))
            || parsed.get("deviceId").and_then(Value::as_str) != Some(pairing.device_id.as_str())
            || !parsed.get("issuedAt").is_some_and(Value::is_u64)
        {
            return Err(refused());
        }

        let fields = parsed.as_object().ok_or_else(refused)?;
        let allowed = |key: &str| matches!(key, "v" | "kind" | "deviceId" | "issuedAt");

        let valid = match (fields.get("ids"), fields.get("outcomes")) {
            (Some(ids), None) => {
                fields.keys().all(|key| allowed(key) || key == "ids") && worktree_ids_ok(ids)
            }
            (None, Some(outcomes)) => {
                fields.keys().all(|key| allowed(key) || key == "outcomes")
                    && worktree_outcomes_ok(outcomes)
            }
            _ => false,
        };

        if !valid {
            return Err(refused());
        }

        Ok(envelope::sign(
            &pairing.secret,
            Domain::WorktreeState,
            payload,
        ))
    }

    /// Signs one post about a shared dev server (hex HMAC under the `preview` domain): that it begins, goes on or ends. Only a payload that names
    /// itself for THIS device and holds nothing but the ids of the session and the share, for a beginning the port, and for a beat the private
    /// addresses the person's other computers reach it at, is signed: no path, no public address, and no general signing oracle.
    pub fn sign_preview(&self, payload: &str) -> Result<String, String> {
        let pairing = usable_pairing(&self.settings())?;
        let refused = || "the request is not about a preview of this computer".to_string();
        let parsed: Value = serde_json::from_str(payload).map_err(|_| refused())?;
        let fields = parsed.as_object().ok_or_else(refused)?;
        let text = |key: &str| fields.get(key).and_then(Value::as_str).unwrap_or_default();
        let op = text("op");
        let port = fields.get("port").and_then(Value::as_u64);
        let has = |key: &str| fields.contains_key(key);
        let is_id =
            |id: &str| id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));

        let valid = fields.get("v") == Some(&json!(1))
            && text("kind") == "preview"
            && text("deviceId") == pairing.device_id
            && fields.get("issuedAt").is_some_and(Value::is_u64)
            && !text("sessionId").is_empty()
            && is_id(text("previewId"))
            && match op {
                "share" => port.is_some_and(|port| (1024..=65_535).contains(&port)),
                "connect" => is_id(text("connectId")),
                "beat" | "stop" => true,
                _ => false,
            }
            && has("port") == (op == "share")
            && has("connectId") == (op == "connect")
            && match fields.get("places") {
                None => true,
                Some(places) => matches!(op, "beat" | "connect") && are_places(places),
            }
            && fields.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "v" | "kind"
                        | "deviceId"
                        | "issuedAt"
                        | "sessionId"
                        | "previewId"
                        | "op"
                        | "port"
                        | "connectId"
                        | "places"
                )
            });

        if !valid {
            return Err(refused());
        }

        Ok(envelope::sign(&pairing.secret, Domain::Preview, payload))
    }

    /// A manifest time later than every one issued before, so the backend never sees one go backwards.
    fn next_manifest_time(&self) -> u64 {
        let mut last = self.last_manifest_at.lock().unwrap();

        *last = now_ms().max(*last + 1);

        *last
    }

    fn emit_progress(&self, secret: &str, device_id: &str, call_id: &str, phase: &str) {
        // Best effort: a lost report only leaves the chat saying "sent to the device".
        self.emit(Event::Progress(progress_report(
            secret,
            device_id,
            call_id,
            phase,
            now_ms(),
        )));
    }

    /// The signed tool list, for the backend to offer the agent.
    pub fn manifest(&self) -> Result<Signed, String> {
        self.manifest_for(None)
    }

    /// [`Self::manifest_taken_by`] a backend that knows every kind of tool.
    pub fn manifest_for(&self, device_id: Option<&str>) -> Result<Signed, String> {
        self.manifest_taken_by(device_id, true)
    }

    /// The signed tool list of this computer (`None`) or of one of its servers. A server's is signed with that
    /// server's own secret, so the backend sees it as a device of its own. A backend refuses a list with a kind it does not
    /// know, and the computer then has no tools at all: `takes_simulators` says whether this one knows the simulators'.
    pub fn manifest_taken_by(
        &self,
        device_id: Option<&str>,
        takes_simulators: bool,
    ) -> Result<Signed, String> {
        let settings = self.settings();

        if let Some(device_id) = device_id.filter(|id| {
            settings
                .pairing
                .as_ref()
                .is_none_or(|pairing| pairing.device_id != *id)
        }) {
            return self.host_manifest(&settings, device_id);
        }

        let pairing = usable_pairing(&settings)?;
        let mut tools = builtin_tools(&shareable_roots(&settings.roots), "the user's computer");

        // Background commands run on this computer only, so a server's manifest offers none.
        if let Some(run) = tools.iter_mut().find(|tool| tool["name"] == "shell_run") {
            let described = run["description"].as_str().unwrap_or_default().to_owned();

            run["description"] = json!(described + shell_jobs::RUN_NOTE);
            run["inputSchema"]["properties"]["background"] = json!({ "type": "boolean" });

            for (name, input) in shell_jobs::wake_inputs() {
                run["inputSchema"]["properties"][name] = input;
            }

            tools.extend(shell_jobs::tools());
        }

        if settings.browser_tools {
            tools.extend(browser_call::tools());
        }

        if settings.simulator_tools && takes_simulators {
            tools.extend(simulator_call::tools(&shareable_roots(&settings.roots)));
        }

        let mut mcp_tools = HashMap::new();

        let roots = shareable_roots(&settings.roots);

        for server in &settings.mcp_servers {
            // Listing the tools starts the server, so it is planned (and refused) exactly like a call: a server
            // that may not run sandboxed offers no tools.
            let launch = match plan_mcp_launch(server, &roots, settings.allow_unsandboxed_shell) {
                Ok(launch) => launch,
                Err(error) => {
                    eprintln!(
                        "[device-core] MCP server {} not started: {error}",
                        server.name
                    );
                    // One started under the old settings keeps no access the new ones refuse.
                    self.mcp.stop(&server.name);
                    continue;
                }
            };

            match self.mcp.with(server, launch.policy.as_ref(), |process| {
                process.list_tools()
            }) {
                Ok(listed) => {
                    for tool in listed {
                        let name = mcp::tool_name(&server.name, &tool.name);

                        if mcp_tools.contains_key(&name) || tools.len() >= 64 {
                            continue;
                        }

                        tools.push(json!({
                            "name": name, "kind": "mcp", "readOnly": tool.read_only, "inputSchema": tool.input_schema,
                            "description": format!("[Local MCP server \"{}\"] {}", server.name, cap_utf8(&tool.description, 1800).0),
                        }));
                        mcp_tools.insert(
                            name,
                            McpToolRef {
                                server: server.name.clone(),
                                tool: tool.name,
                                read_only: tool.read_only,
                            },
                        );
                    }
                }
                Err(error) => eprintln!(
                    "[device-core] MCP server {} unavailable: {error}",
                    server.name
                ),
            }
        }

        // A server change that landed during the listing makes this snapshot stale: leave the cache empty (calls
        // then fail closed) rather than write read-only flags that belong to the servers it replaced.
        if self.settings().mcp_servers == settings.mcp_servers {
            *self.mcp_tools.lock().unwrap() = mcp_tools;
        }

        let issued_at = self.next_manifest_time();

        Ok(envelope::sign_value(
            &pairing.secret,
            Domain::Manifest,
            &json!({
                "v": 1, "kind": "manifest", "deviceId": pairing.device_id, "issuedAt": issued_at, "tools": tools,
                // The wire protocol this build speaks: the backend asks an older one to update before it hands it calls.
                "protocol": crate::envelope::BACKEND_PROTOCOL_VERSION,
                // The pairs the user approved for coding agents, so the web and the phone can offer them.
                "acpOffers": self.acp_offers(),
                // The app starts Codex with web search off for what nobody typed; the backend hands such a run to no app that does not say so.
                "codexSearchOff": true,
                // Whether the person lets the backend send this computer's agents account guidance with a prompt.
                "acpContext": self.settings().acp_context,
                // Whether the person lets their other devices check and start a coding agent's sign-in here.
                "acpSignIn": self.settings().acp_remote_sign_in,
                // The id of the person's switch for starts from API keys, or null while it is off: a call made with a key names it.
                "keyStarts": self.settings().key_starts,
                // The approved pairs that may be started while nobody is there, each with the id of its switch: a run names it.
                "unattended": crate::unattended::reported(&self.settings()),
                // The approved folders whose files view the person switched on: ids only, so the backend can tell a ticket
                // for such a folder from one the computer would refuse.
                "filesFolders": self.files_folders(),
                // This build takes an `acp_restore` that names one block of a turn's diff. The backend hands one to no computer that has not said so.
                "acpBlockUndo": true,
            }),
        ))
    }
}

/// Adds a line to the audit log at `path`, which starts over (the old one kept beside it) once it is long.
fn append_audit(path: &Path, entry: &Value) {
    if stdfs::metadata(path)
        .map(|meta| meta.len() > AUDIT_MAX_BYTES)
        .unwrap_or(false)
    {
        let _ = stdfs::rename(path, path.with_extension("jsonl.1"));
    }

    let mut options = stdfs::OpenOptions::new();

    options.create(true).append(true);

    // Owner-only when created, like the device store; an existing file keeps its mode.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;

        options.mode(0o600);
    }

    if let Ok(mut file) = options.open(path) {
        let _ = writeln!(file, "{entry}");
    }
}

/// What a shell command may reach: the shared folders, the network, and whether it may run without a sandbox.
type ShellPolicy = (Vec<String>, NetworkTier, bool);

/// Whether `after` withdraws anything `before` gave. A folder added (or replaced by one that holds it) does not.
fn narrows(before: &ShellPolicy, after: &ShellPolicy) -> bool {
    let unshared = before
        .0
        .iter()
        .any(|root| !after.0.iter().any(|kept| Path::new(root).starts_with(kept)));

    unshared || after.1 < before.1 || (before.2 && !after.2)
}

/// The servers whose private folder (caches) is deleted by a settings change: removed ones, and ones whose
/// command line changed. A new network tier or env alone keeps its caches.
fn servers_to_wipe(old: &[McpServerConfig], new: &[McpServerConfig]) -> Vec<String> {
    old.iter()
        .filter(|before| {
            new.iter()
                .find(|after| after.name == before.name)
                .is_none_or(|after| after.command != before.command || after.args != before.args)
        })
        .map(|server| server.name.clone())
        .collect()
}

/// What the settings view says about each configured server: whether it will run sandboxed, how, and why not.
fn mcp_status(settings: &Settings) -> Vec<McpServerStatus> {
    let roots = shareable_roots(&settings.roots);

    settings
        .mcp_servers
        .iter()
        .map(|server| {
            server_status(
                &server.name,
                plan_mcp_launch(server, &roots, settings.allow_unsandboxed_shell),
            )
        })
        .collect()
}

fn server_status(name: &str, launch: Result<McpLaunch, String>) -> McpServerStatus {
    match launch {
        Ok(launch) => McpServerStatus {
            name: name.to_owned(),
            network_gap: launch
                .policy
                .as_ref()
                .and_then(|policy| policy.network_gap.clone()),
            note: launch.note,
            problem: None,
            sandboxed: launch.policy.is_some(),
        },
        Err(problem) => McpServerStatus {
            name: name.to_owned(),
            network_gap: None,
            note: String::new(),
            problem: Some(problem),
            sandboxed: false,
        },
    }
}

/// Names of the servers that were removed, changed or added.
fn changed_server_names(old: &[McpServerConfig], new: &[McpServerConfig]) -> Vec<String> {
    old.iter()
        .filter(|server| !new.contains(server))
        .chain(new.iter().filter(|server| !old.contains(server)))
        .map(|server| server.name.clone())
        .collect()
}

/// Forgets the "Always allow" rules of every MCP server that was removed, replaced or added. A rule is keyed on the
/// tool's manifest name, which only carries the server's NAME, so a different program under the same name would
/// otherwise inherit the approval the user gave the old one. `validate_servers` refuses names whose tool-name
/// prefixes overlap, so the server's exact prefix owns its rules and no other server's.
fn drop_rules_of_changed_servers(
    old: &[McpServerConfig],
    new: &[McpServerConfig],
    rules: &mut Vec<String>,
) {
    for name in changed_server_names(old, new) {
        let prefix = mcp::tool_name(&name, "");

        rules.retain(|rule| !rule.starts_with(&prefix));
    }
}

/// Tools that may never skip the prompt: they change things irreversibly.
pub fn can_always_allow(tool: &str) -> bool {
    !matches!(tool, "shell_run" | "fs_write")
        && !tool.starts_with("browser_")
        && !tool.starts_with("simulator_")
        && !is_settings_tool(tool)
}

/// The tools that read the person's own files outside every shared folder, for a click in the app's settings.
fn is_settings_tool(tool: &str) -> bool {
    global_instructions::is_global_instructions_tool(tool)
        || computer_skills::is_computer_skills_tool(tool)
}

/// `(skip the prompt, offer "Always allow")` for one call. Only a read-only tool
/// (the MCP `readOnly` annotation, exactly true) can be allowed; a tainted call never.
pub fn decide(tool: &str, tainted: bool, read_only: bool, allow_rules: &[String]) -> (bool, bool) {
    let eligible = can_always_allow(tool) && read_only && !tainted;

    (
        eligible && allow_rules.iter().any(|rule| rule == tool),
        eligible,
    )
}

/// The built-in tools over `roots`, worded for where they run (`place`: this computer, or a server by name).
pub(crate) fn builtin_tools(roots: &[PathBuf], place: &str) -> Vec<Value> {
    if roots.is_empty() {
        return Vec::new();
    }

    let shared = roots
        .iter()
        .map(|root| root.to_string_lossy())
        .collect::<Vec<_>>()
        .join(", ");
    let path = json!({ "type": "string", "description": "Absolute path, or relative to the first shared folder" });

    vec![
        json!({ "name": "fs_list", "kind": "fs", "readOnly": true,
            "description": format!("List a folder on {place}. Shared folders: {shared}."),
            "inputSchema": { "type": "object", "properties": { "path": path } } }),
        json!({ "name": "fs_read", "kind": "fs", "readOnly": true,
            "description": format!("Read a text file (first 64 KiB) on {place}. Shared folders: {shared}."),
            "inputSchema": { "type": "object", "properties": { "path": path }, "required": ["path"] } }),
        json!({ "name": "fs_write", "kind": "fs", "readOnly": false,
            "description": format!("Write a text file on {place} (at most 1 MiB). Shared folders: {shared}."),
            "inputSchema": { "type": "object", "properties": { "path": path, "content": { "type": "string" },
                "overwrite": { "type": "boolean", "description": "Replace an existing file" } }, "required": ["path", "content"] } }),
        json!({ "name": "shell_run", "kind": "shell", "readOnly": false,
            "description": format!("Run one shell command on {place} and return its output (first 64 KiB). The working folder must be inside a shared folder: {shared}. The sandbox may block network access; if a command fails for lack of network, say so instead of retrying."),
            "inputSchema": { "type": "object", "properties": { "command": { "type": "string" }, "cwd": path,
                "timeoutSeconds": { "type": "integer", "minimum": 1, "maximum": 600 } }, "required": ["command"] } }),
    ]
}

/// The prompt's line about the sandbox, for an action that runs a shell command.
fn sandbox_state(action: &Action) -> Option<SandboxState> {
    match action {
        Action::Shell {
            sandbox,
            sandbox_note,
            ..
        }
        | Action::Mcp {
            sandbox,
            sandbox_note,
            ..
        } => Some(SandboxState {
            confined: sandbox.is_some(),
            note: sandbox_note.clone(),
        }),
        _ => None,
    }
}

fn plan(
    tool: &str,
    input: &Value,
    settings: &Settings,
    mcp_tools: &HashMap<String, McpToolRef>,
) -> Result<Action, String> {
    if let Some(planned) = shell_jobs::plan(tool, input) {
        return planned;
    }

    if let Some(planned) = browser_call::plan(tool, input) {
        return if settings.browser_tools {
            planned.map(Action::Panel)
        } else {
            Err(Surface::Browser.switched_off().into())
        };
    }

    let roots = shareable_roots(&settings.roots);

    if let Some(planned) = simulator_call::plan(tool, input, &roots) {
        return if settings.simulator_tools {
            planned.map(Action::Panel)
        } else {
            Err(Surface::Simulator.switched_off().into())
        };
    }

    let shell = ShellSettings {
        allow_unsandboxed: settings.allow_unsandboxed_shell,
        network: settings.shell_network_tier(),
    };

    // Not confined to the shared folders: a fixed list under the home folder, asked for every time (`can_always_allow`).
    if global_instructions::is_global_instructions_tool(tool) {
        return global_instructions::plan(tool, input, actions::canonical_home(), &roots)
            .map(Action::GlobalInstructions);
    }

    if computer_skills::is_computer_skills_tool(tool) {
        return computer_skills::plan(tool, input, actions::canonical_home(), &roots)
            .map(Action::ComputerSkills);
    }

    if let Some(planned) = plan_builtin(tool, input, &roots, shell) {
        return planned;
    }

    let McpToolRef {
        server,
        tool,
        read_only,
    } = mcp_tools
        .get(tool)
        .ok_or_else(|| format!("{tool} is not a tool of this device"))?;
    let server = settings
        .mcp_servers
        .iter()
        .find(|config| &config.name == server)
        .ok_or("that MCP server was removed")?
        .clone();
    // Planned here, and compared when the approval is re-checked, so a change to the shared folders, the tier or
    // the sandbox setting while the prompt was open cancels the call instead of running it under the old terms.
    let launch = plan_mcp_launch(&server, &roots, settings.allow_unsandboxed_shell)?;

    Ok(Action::Mcp {
        arguments: input.clone(),
        read_only: *read_only,
        sandbox: launch.policy,
        sandbox_note: launch.note,
        server,
        tool: tool.clone(),
    })
}

/// The signed result of one call: what `completeDeviceCall` (`backend/lunora/devices/functions.ts`) reads, capped.
pub(crate) fn sign_result(
    secret: &str,
    device_id: &str,
    call_id: &str,
    outcome: Outcome,
) -> Signed {
    let output = outcome
        .output
        .as_deref()
        .map(|text| cap_utf8(text, MAX_OUTPUT_BYTES));
    let mut result = json!({
        "v": 1, "kind": "result", "callId": call_id, "deviceId": device_id,
        "status": outcome.status, "decision": outcome.decision,
        "truncated": outcome.truncated || output.as_ref().is_some_and(|(_, truncated)| *truncated),
    });

    if let Some((text, _)) = output {
        result["output"] = json!(text);
    }

    if let Some(error) = outcome.error.filter(|error| !error.is_empty()) {
        result["error"] = json!(cap_utf8(&error, 1000).0);
    }

    if let Some(code) = outcome.exit_code {
        result["exitCode"] = json!(code);
    }

    if let Some((id, running)) = outcome.job {
        result["job"] = json!({ "id": id, "running": running });
    }

    envelope::sign_value(secret, Domain::Result, &result)
}

#[derive(Clone)]
pub(crate) struct Outcome {
    pub(crate) decision: &'static str,
    /// The background command the call left running or reported on: its id, and whether it still runs.
    pub(crate) job: Option<(String, bool)>,
    pub(crate) error: Option<String>,
    pub(crate) exit_code: Option<i32>,
    pub(crate) output: Option<String>,
    pub(crate) status: &'static str,
    /// The tool itself cut its output (the shell's pipe cap).
    pub(crate) truncated: bool,
}

impl Outcome {
    pub(crate) fn failed(decision: &'static str, error: impl Into<String>) -> Self {
        Outcome::of(decision, actions::Outcome::failed(error))
    }

    pub(crate) fn done(output: &str) -> Self {
        Outcome {
            decision: "rule",
            job: None,
            error: None,
            exit_code: None,
            output: Some(output.to_owned()),
            status: "completed",
            truncated: false,
        }
    }

    fn denied(decision: &'static str) -> Self {
        Outcome {
            decision,
            job: None,
            error: None,
            exit_code: None,
            output: None,
            status: "denied",
            truncated: false,
        }
    }

    pub(crate) fn of(decision: &'static str, done: actions::Outcome) -> Self {
        Outcome {
            decision,
            job: None,
            error: done.error,
            exit_code: done.exit_code,
            output: done.output,
            status: done.status,
            truncated: done.truncated,
        }
    }
}

fn run_action(
    state: &DeviceState,
    action: Action,
    deadline: std::time::Instant,
    decision: &'static str,
    (pairing, chat): (&Pairing, Option<&str>),
) -> Outcome {
    if matches!(
        action,
        Action::ComputerSkills(_) | Action::GlobalInstructions(_)
    ) {
        return read_outside_settings_lock(
            state,
            decision,
            (deadline, pairing),
            |roots, remaining| actions::run(action, roots, remaining, Some(&state.mcp)),
        );
    }

    let roots = shareable_roots(&state.settings().roots);
    let remaining = deadline.saturating_duration_since(std::time::Instant::now());

    if remaining.is_zero() {
        return Outcome::failed(decision, EXPIRED_BEFORE_START);
    }

    let began = state.reads.begin();
    let mut done = actions::run(action, &roots, remaining, Some(&state.mcp));

    state.reads.note(chat, began, done.seen.take());

    Outcome::of(decision, done)
}

/// Why an approved call never started: the request expired first (waiting for the save lock counts).
const EXPIRED_BEFORE_START: &str = "approved after the request expired";

/// Why an approved instruction-file read did not run or came back with nothing: the computer was unpaired or paired
/// again since the call was approved.
const PAIRING_CHANGED: &str =
    "the computer was unpaired or paired again since the call was approved";

/// Why an instruction-file read came back with nothing: the owner changed the settings while it ran.
const SETTINGS_CHANGED_DURING_READ: &str =
    "The settings changed while the files were read; nothing was sent. Try again.";

/// Runs `read` (an instruction-file read) against the folders shared when it starts, WITHOUT holding the save lock,
/// so a read stalled on a hung mount never blocks a settings change. Its result is kept only if no settings update was
/// saved meanwhile (the generation, bumped under the save lock by every one): a folder shared during the read can
/// never have been left out of its check. The call's `pairing` must still be the saved one both when the snapshot is
/// taken and when the result is kept (an unpair or re-pair since the approval check refuses it), and the read never
/// starts at or past `deadline`, however long the lock took. Nothing under the lock touches the disk: the folders are resolved (canonicalised,
/// which a hung mount stalls) after it.
fn read_outside_settings_lock(
    state: &DeviceState,
    decision: &'static str,
    (deadline, pairing): (std::time::Instant, &Pairing),
    read: impl FnOnce(&[PathBuf], Duration) -> actions::Outcome,
) -> Outcome {
    let (generation, saved) = {
        let _guard = state.save_lock.lock().unwrap();
        let current = state.settings();

        if current.pairing.as_ref() != Some(pairing) {
            return Outcome::failed(decision, PAIRING_CHANGED);
        }

        (state.generation.load(Ordering::SeqCst), current.roots)
    };

    let roots = shareable_roots(&saved);
    let remaining = deadline.saturating_duration_since(std::time::Instant::now());

    if remaining.is_zero() {
        return Outcome::failed(decision, EXPIRED_BEFORE_START);
    }

    let done = read(&roots, remaining);
    // Only `settings_update` changes the shared folders, and it bumps the generation under the lock once saved. The
    // pairing is compared on its own, so this never relies on every pairing change bumping it.
    let _guard = state.save_lock.lock().unwrap();

    if state.settings().pairing.as_ref() != Some(pairing) {
        return Outcome::failed(decision, PAIRING_CHANGED);
    }

    if state.generation.load(Ordering::SeqCst) != generation {
        return Outcome::failed(decision, SETTINGS_CHANGED_DURING_READ);
    }

    Outcome::of(decision, done)
}

/// What the page relays for one progress step: the call it is about and the
/// signed report (`{ v, kind: "progress", callId, deviceId, phase, issuedAt }`).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub call_id: String,
    /// The device the report is for: this computer, or one of its servers.
    pub device_id: String,
    pub payload: String,
    pub signature: String,
}

pub fn progress_report(
    secret: &str,
    device_id: &str,
    call_id: &str,
    phase: &str,
    issued_at: u64,
) -> ProgressEvent {
    let signed = envelope::sign_value(
        secret,
        Domain::Progress,
        &json!({ "v": 1, "kind": "progress", "callId": call_id, "deviceId": device_id, "phase": phase, "issuedAt": issued_at }),
    );

    ProgressEvent {
        call_id: call_id.to_owned(),
        device_id: device_id.to_owned(),
        payload: signed.payload,
        signature: signed.signature,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusView {
    pub account_label: Option<String>,
    pub device_id: Option<String>,
    /// The servers this computer speaks for, and whether each is connected right now.
    pub hosts: Vec<hosts::HostStatus>,
    pub platform: &'static str,
}

/// The most worktree ids one question or report to the backend names.
const WORKTREE_STATE_MAX_IDS: usize = 50;

/// One to fifty worktree ids, each eight lower-case hex digits, none twice.
fn worktree_ids_ok(value: &Value) -> bool {
    let Some(ids) = value.as_array() else {
        return false;
    };
    let mut seen = HashSet::new();

    !ids.is_empty()
        && ids.len() <= WORKTREE_STATE_MAX_IDS
        && ids.iter().all(|id| {
            id.as_str()
                .is_some_and(|id| acp_worktree::valid_id(id) && seen.insert(id.to_string()))
        })
}

/// One to fifty `{ id, state }` entries, the id as above and the state `kept` or `removed`; a removed one may say the `branch` and the `commit` its work is on, both or
/// neither. Nothing else in an entry.
fn worktree_outcomes_ok(value: &Value) -> bool {
    let Some(entries) = value.as_array() else {
        return false;
    };
    let mut seen = HashSet::new();

    !entries.is_empty()
        && entries.len() <= WORKTREE_STATE_MAX_IDS
        && entries.iter().all(|entry| {
            entry.as_object().is_some_and(|fields| {
                let state = fields.get("state").and_then(Value::as_str);
                let place_ok = match (fields.get("branch"), fields.get("commit")) {
                    (None, None) => fields.len() == 2,
                    (Some(Value::String(branch)), Some(Value::String(commit))) => {
                        fields.len() == 4
                            && state == Some("removed")
                            && acp_worktree::valid_branch(branch)
                            && acp_worktree::valid_commit(commit)
                    }
                    _ => false,
                };

                place_ok
                    && matches!(state, Some("kept" | "removed"))
                    && fields
                        .get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|id| acp_worktree::valid_id(id) && seen.insert(id.to_string()))
            })
        })
}

/// The pairing, when its secret is usable. A pairing whose keychain entry could not be read loads with an empty secret;
/// an HMAC keyed with the empty string is public, so such a pairing must refuse every call and manifest until the
/// keychain answers on a later load.
pub(crate) fn usable_pairing(settings: &Settings) -> Result<Pairing, String> {
    let pairing = settings
        .pairing
        .clone()
        .ok_or("this computer is not paired")?;

    if pairing.secret.is_empty() {
        return Err("the pairing secret is unavailable: the keychain could not be read".into());
    }

    Ok(pairing)
}

fn valid_pairing(device_id: &str, secret: &str, account_label: &str) -> bool {
    (1..=64).contains(&device_id.len())
        && device_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        && secret.len() == 64
        && secret
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && account_label.chars().count() <= 200
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub account_label: Option<String>,
    pub acp_context: bool,
    /// Other devices may check, start and cancel an agent's sign-in here (`acp_auth_*`).
    pub acp_remote_sign_in: bool,
    /// Whether this computer's coding agents may use the person's ssh agent.
    pub acp_ssh_agent: bool,
    /// Whether Neore's own agent on this computer starts with steering (the `s11` arm).
    pub agent_steering: bool,
    /// Whether this computer tells the person's account what the coding agents of `agent_usage_sources` used here.
    pub agent_usage: bool,
    pub agent_usage_sources: Vec<Source>,
    /// Whether an API key of the person's may start a coding agent here and send it messages.
    pub key_starts: bool,
    pub allow_rules: Vec<String>,
    /// `shell_network == On`; kept for a window that predates the tiers.
    pub allow_shell_network: bool,
    pub audit_path: String,
    /// The person lets agents use the browser panel, each action after a prompt.
    pub browser_tools: bool,
    /// The same for the simulators and emulators of this computer.
    pub simulator_tools: bool,
    /// `None` when the "common dependencies only" tier can be enforced here, else why not.
    pub dependencies_unavailable: Option<String>,
    pub hosts: Vec<hosts::HostView>,
    /// The person lets the Neore app ask this computer to read other tools' MCP config files for a review here.
    pub mcp_import: bool,
    /// A coding agent's `sudo` asks for the person's password in this window.
    pub sudo_prompts: bool,
    /// Why it cannot here, in the person's words.
    pub sudo_unavailable: Option<String>,
    /// That password saved behind Touch ID. `None` on a computer that is not a Mac.
    #[cfg(unix)]
    pub sudo_touch_id: Option<sudo_touch_id::TouchIdView>,
    /// One per server in `mcp_servers`, in order.
    pub mcp_status: Vec<McpServerStatus>,
    pub mcp_servers: Vec<McpServerConfig>,
    pub paired: bool,
    /// Moves with every pairing and unpair: what a confirmation was given under (`SettingsUpdate::expect_pairing_epoch`).
    pub pairing_epoch: u64,
    pub require_shell_sandbox: bool,
    pub roots: Vec<String>,
    /// A note for each approved folder the sandbox cannot reach (Windows only; absent elsewhere): the folder stays approved, and the
    /// person is told why a command there will be refused, or run without the sandbox where they turned "Require sandbox" off.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub root_notes: Vec<RootNote>,
    /// `None` when shell commands can be sandboxed here, else why not.
    pub sandbox_unavailable: Option<String>,
    /// The settings here are not the person's: their file could not be read. What was kept for a pairing, a folder or a server that
    /// is missing here must not be deleted for it.
    pub settings_unread: bool,
    /// How far shell commands may reach into the network.
    pub shell_network: NetworkTier,
    /// What the person has to know of the settings file, in their words. `None` when it was read and is written.
    pub storage_note: Option<String>,
}

/// What the settings view says about one approved folder (see [`SettingsView::root_notes`]).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootNote {
    pub note: String,
    pub path: String,
}

/// The notes for the approved `roots` that the sandbox cannot reach: a place beside [`validate_roots`], which only refuses a folder
/// that may not be shared at all. A folder with a note is still approved. Nothing off Windows.
pub fn root_notes(roots: &[String]) -> Vec<RootNote> {
    roots
        .iter()
        .filter_map(|path| {
            crate::winconfine::root_note(Path::new(path)).map(|note| RootNote {
                note,
                path: path.clone(),
            })
        })
        .collect()
}

/// Whether a configured server will run sandboxed on this computer, as the settings view shows it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub name: String,
    /// Why a sandboxed server's network tier is not fully enforced here (Linux on a CPU the filter does not
    /// cover, with the user having allowed that): the server runs sandboxed but its network is NOT blocked.
    pub network_gap: Option<String>,
    /// What the approval prompt says about its sandbox and network tier. Empty when it cannot run.
    pub note: String,
    /// Why it cannot start (no sandbox here and one is required, or its tier is unavailable).
    pub problem: Option<String>,
    pub sandboxed: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsUpdate {
    /// Lets the backend hand this computer's agents a block of account guidance with a prompt. Only the local
    /// window sends a settings update.
    pub acp_context: Option<bool>,
    /// Lets the person's other devices check, start and cancel an agent's sign-in here. Only the local window sends a settings update;
    /// turning it on names `expect_pairing_epoch`.
    pub acp_remote_sign_in: Option<bool>,
    /// Lets this computer's coding agents use the person's ssh agent. Local window only.
    pub acp_ssh_agent: Option<bool>,
    /// Lets Neore's own agent on this computer take a message while a turn runs (the `s11` arm). Local window only; turning it on names
    /// `expect_pairing_epoch`.
    pub agent_steering: Option<bool>,
    /// Lets this computer tell the person's account what coding agents used here (`engine/agent_usage.rs`), Claude Code and Codex unless told otherwise. Only
    /// the local window sends a settings update; turning it on names `expect_pairing_epoch`.
    pub agent_usage: Option<bool>,
    /// The agents to add to that or to take off it. Adding one names `expect_pairing_epoch`.
    pub agent_usage_sources: Option<BTreeMap<Source, bool>>,
    /// Lets an API key of the person's start a coding agent on this computer and send it messages. Local window only; turning it on names
    /// `expect_pairing_epoch`.
    pub key_starts: Option<bool>,
    /// Lets one approved agent be started in its folder while the person is away. Local window only; turning it on names `expect_pairing_epoch`.
    pub unattended: Option<UnattendedUpdate>,
    pub allow_rules: Option<Vec<String>>,
    /// The legacy switch: `true` is `On`, `false` is `Off`. `shell_network` wins when both are given.
    pub allow_shell_network: Option<bool>,
    /// Lets agents use the browser panel. Only the local window sends a settings update.
    pub browser_tools: Option<bool>,
    /// Lets agents use the simulators of this computer. Only the local window sends a settings update.
    pub simulator_tools: Option<bool>,
    /// The `pairing_epoch` the window read before it asked the person: an update that switches guidance on is refused when it is
    /// not the current one. Absent, nothing is checked (switching off never is).
    pub expect_pairing_epoch: Option<u64>,
    /// One approved folder's switches (worktrees). Turning one on names `expect_pairing_epoch`.
    pub folder_features: Option<FolderFeaturesUpdate>,
    /// One server's folders and shell policy.
    pub host: Option<HostUpdate>,
    /// Lets the Neore app ask for the review of other tools' MCP config files. Only the local window sends a settings update.
    pub mcp_import: Option<bool>,
    /// Lets a coding agent's `sudo` ask for the person's password here. Only the local window sends a settings update.
    pub sudo_prompts: Option<bool>,
    /// Lets that password be saved on this Mac for Touch ID. Turning it on names `expect_pairing_epoch`; off deletes what is saved.
    pub sudo_touch_id: Option<bool>,
    /// Deletes the password saved for Touch ID, and leaves the switch as it is.
    #[serde(default)]
    pub forget_sudo_password: bool,
    pub mcp_servers: Option<Vec<McpServerConfig>>,
    pub require_shell_sandbox: Option<bool>,
    pub roots: Option<Vec<String>>,
    pub shell_network: Option<NetworkTier>,
    #[serde(default)]
    pub unpair: bool,
}

/// Whether a value is a short list of private addresses with ports, and nothing else: where the person's other computers reach this one.
fn are_places(value: &Value) -> bool {
    let is_private = |address: &str| match address.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(v4)) => {
            let [a, b, ..] = v4.octets();

            v4.is_private() || (a == 100 && (64..128).contains(&b))
        }
        Ok(std::net::IpAddr::V6(v6)) => v6.segments()[0] & 0xfe00 == 0xfc00,
        Err(_) => false,
    };
    let is_place = |place: &Value| {
        place.as_object().is_some_and(|place| {
            place.len() == 2
                && place
                    .get("address")
                    .and_then(Value::as_str)
                    .is_some_and(is_private)
                && place
                    .get("port")
                    .and_then(Value::as_u64)
                    .is_some_and(|port| (1024..=65_535).contains(&port))
        })
    };

    value
        .as_array()
        .is_some_and(|places| places.len() <= 8 && places.iter().all(is_place))
}

/// The words for a switch `update` turns on that was agreed to under one pairing, if it turns on any. A new switch of an account goes here and into
/// [`revoke_account_consents`].
fn turned_on(update: &SettingsUpdate) -> Option<&'static str> {
    let on_server = update.host.as_ref().and_then(|host| host.acp_context);
    let more_agents = update
        .agent_usage_sources
        .as_ref()
        .map(|sources| sources.values().any(|on| *on));

    [
        (update.mcp_import, "importing MCP servers"),
        (update.acp_remote_sign_in, "signing in from other devices"),
        (
            update.agent_steering,
            "sending a message into a running turn",
        ),
        (update.key_starts, "starting agents with an API key"),
        (
            update.unattended.as_ref().map(|update| update.allowed),
            "starting an agent without you",
        ),
        (update.acp_ssh_agent, "the use of your SSH keys"),
        (update.sudo_prompts, "asking for your password"),
        (update.sudo_touch_id, "Touch ID for sudo"),
        (update.browser_tools, "the agents' browser"),
        (update.simulator_tools, "the simulators"),
        (update.agent_usage, "showing what coding agents used"),
        (more_agents, "showing what this agent used"),
        (update.acp_context, "guidance"),
        (on_server, "guidance"),
    ]
    .into_iter()
    .find_map(|(on, words)| (on == Some(true)).then_some(words))
}

/// What the person agreed to for one account's app is not agreed to for the next: guidance for this computer and each of its
/// servers, the review of other tools' MCP config files, and `sudo` asking for the password.
fn revoke_account_consents(settings: &mut Settings) {
    settings.acp_context = false;
    settings.acp_remote_sign_in = false;
    settings.agent_steering = false;
    settings.key_starts = None;
    settings.acp_ssh_agent = false;
    settings.mcp_import = false;
    settings.sudo_prompts = false;
    settings.sudo_touch_id = false;
    settings.browser_tools = false;
    settings.simulator_tools = false;
    // The folders' switches are that account's consent too. The worktrees stay listed.
    settings.folder_features.clear();
    settings.acp_project_files.clear();

    for consent in &mut settings.acp_consents {
        consent.end_unattended();
    }

    for host in &mut settings.hosts {
        host.acp_context = false;
    }
}

/// Every guidance switch as it stands: the computer's, then each server's by device id.
fn consent_of(settings: &Settings) -> (bool, Vec<(String, bool)>) {
    (
        settings.acp_context,
        settings
            .hosts
            .iter()
            .map(|host| (host.device_id.clone(), host.acp_context))
            .collect(),
    )
}

/// The targets whose guidance switch differs between two snapshots: `""` for this computer, else a server's device id.
fn consent_changes(
    before: &(bool, Vec<(String, bool)>),
    after: &(bool, Vec<(String, bool)>),
) -> Vec<String> {
    let mut changed = Vec::new();

    if before.0 != after.0 {
        changed.push(String::new());
    }

    for (device_id, on) in &after.1 {
        let was = before
            .1
            .iter()
            .find(|(id, _)| id == device_id)
            .map(|(_, on)| *on);

        if was != Some(*on) {
            changed.push(device_id.clone());
        }
    }

    for (device_id, _) in &before.1 {
        if !after.1.iter().any(|(id, _)| id == device_id) {
            changed.push(device_id.clone());
        }
    }

    changed
}

/// Validates a new folder list: existing folders, canonical, never a filesystem root
/// or a folder holding the home folder.
pub fn validate_roots(roots: &[String]) -> Result<Vec<String>, String> {
    if roots.len() > MAX_ROOTS {
        return Err(format!("at most {MAX_ROOTS} folders"));
    }

    let home = canonical_home();
    let mut valid: Vec<String> = Vec::new();

    for root in roots {
        let path = stdfs::canonicalize(root).map_err(|_| format!("{root}: not found"))?;

        if !path.is_dir() {
            return Err(format!("{root}: not a folder"));
        }

        if let Some(reason) = refused_root(&path, home.as_deref()) {
            return Err(format!("{root}: {reason}"));
        }

        let path = path.to_string_lossy().into_owned();

        if !valid.contains(&path) {
            valid.push(path);
        }
    }

    Ok(valid)
}

/// Whether two server names could produce the same tool name: a tool name is `mcp__<server>__<tool>` over the
/// sanitised names, so `a` and `a__x` (or `a` and `a_`) both reach `mcp__a__x__t` and could not be told apart.
fn names_overlap(a: &str, b: &str) -> bool {
    let (a, b) = (
        format!("{}__", mcp::sanitize(a)),
        format!("{}__", mcp::sanitize(b)),
    );

    a.starts_with(&b) || b.starts_with(&a)
}

pub fn validate_servers(servers: &[McpServerConfig]) -> Result<(), String> {
    if servers.len() > MAX_MCP_SERVERS {
        return Err(format!("at most {MAX_MCP_SERVERS} servers"));
    }

    for (index, server) in servers.iter().enumerate() {
        let name_ok = (1..=40).contains(&server.name.chars().count());

        if let Some(other) = servers[..index]
            .iter()
            .find(|other| names_overlap(&other.name, &server.name))
        {
            return Err(format!(
                "servers \"{}\" and \"{}\" would share tool names; rename one",
                other.name, server.name
            ));
        }

        if !name_ok
            || server.command.trim().is_empty()
            || server.command.len() > 1000
            || server.args.len() > 50
            || server.env.len() > 50
        {
            return Err(format!("server {}: invalid", index + 1));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actions::SHELL_MAX_TIMEOUT;
    use crate::test_dir::TestDir;

    #[cfg(not(windows))]
    #[test]
    fn off_windows_no_approved_folder_has_a_note_and_the_view_names_none() {
        assert!(root_notes(&["/".to_owned(), "/tmp".to_owned()]).is_empty());

        // The settings view leaves the field out when there is none, so a window that predates it sees the same text as before.
        let text = serde_json::to_string(&RootNote {
            note: "n".into(),
            path: "p".into(),
        })
        .unwrap();

        assert_eq!(text, r#"{"note":"n","path":"p"}"#);
    }

    #[test]
    fn a_pairing_whose_secret_is_unavailable_is_not_usable() {
        let unavailable = Settings {
            pairing: Some(Pairing {
                account_label: "me".into(),
                device_id: "dev1".into(),
                secret: String::new(),
            }),
            ..Default::default()
        };
        let usable = Settings {
            pairing: Some(Pairing {
                account_label: "me".into(),
                device_id: "dev1".into(),
                secret: "k".repeat(64),
            }),
            ..Default::default()
        };

        assert!(usable_pairing(&unavailable).is_err());
        assert!(usable_pairing(&usable).is_ok());
        assert!(usable_pairing(&Settings::default()).is_err());
    }

    #[test]
    fn a_disconnected_shared_folder_survives_an_unrelated_save() {
        let dir = TestDir::at("device-roots");
        std::fs::create_dir_all(&dir).unwrap();
        let missing = dir.join("drive-not-mounted").to_string_lossy().into_owned();
        store::save(
            &dir.join("device.json"),
            &Settings {
                roots: vec![missing.clone()],
                ..Default::default()
            },
        )
        .unwrap();

        let state = DeviceState::new(&dir, Box::new(|_| {}));
        let unrelated: SettingsUpdate =
            serde_json::from_str(r#"{"allowShellNetwork":true}"#).unwrap();
        state.settings_update(unrelated).unwrap();

        assert_eq!(store::load(&dir.join("device.json")).roots, vec![missing]);
    }

    #[test]
    fn changing_the_mcp_servers_forgets_the_cached_tool_metadata() {
        let dir = TestDir::at("device-mcp-cache");
        std::fs::create_dir_all(&dir).unwrap();
        store::save(
            &dir.join("device.json"),
            &Settings {
                mcp_servers: vec![server("docs", "docs-mcp")],
                ..Settings::default()
            },
        )
        .unwrap();
        let state = DeviceState::new(&dir, Box::new(|_| {}));

        state.mcp_tools.lock().unwrap().insert(
            "docs__search".to_owned(),
            McpToolRef {
                server: "docs".to_owned(),
                tool: "search".to_owned(),
                read_only: true,
            },
        );

        let unchanged: SettingsUpdate =
            serde_json::from_str(r#"{"allowShellNetwork":true}"#).unwrap();
        state.settings_update(unchanged).unwrap();
        assert_eq!(state.mcp_tools.lock().unwrap().len(), 1);

        let replaced: SettingsUpdate = serde_json::from_str(r#"{"mcpServers":[]}"#).unwrap();
        state.settings_update(replaced).unwrap();
        assert!(state.mcp_tools.lock().unwrap().is_empty());
    }

    fn turn_secret() -> String {
        "0123456789abcdef".repeat(4)
    }

    fn paired_state(name: &str) -> (DeviceState, TestDir, std::sync::Arc<Mutex<Vec<Event>>>) {
        paired_state_as(name, "dev1")
    }

    /// [`paired_state`] as `device_id`. The test keychain is one for every test in the process, so a test that
    /// unpairs or replaces its pairing (which deletes the entry) needs an id no other test pairs as.
    pub(super) fn paired_state_as(
        name: &str,
        device_id: &str,
    ) -> (DeviceState, TestDir, std::sync::Arc<Mutex<Vec<Event>>>) {
        crate::store::test_keychain::install();
        let dir = TestDir::at(&format!("device-{name}"));
        std::fs::create_dir_all(&dir).unwrap();
        store::save(
            &dir.join("device.json"),
            &Settings {
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: device_id.into(),
                    secret: turn_secret(),
                }),
                ..Default::default()
            },
        )
        .unwrap();

        let events = std::sync::Arc::new(Mutex::new(Vec::new()));
        let seen = std::sync::Arc::clone(&events);
        let state = DeviceState::new(
            &dir,
            Box::new(move |event| seen.lock().unwrap().push(event)),
        );

        (state, dir, events)
    }

    #[test]
    fn signs_only_a_turn_post_for_this_device() {
        let (state, _dir, _) = paired_state("sign-turn");
        let post = r#"{"v":1,"kind":"turn","deviceId":"dev1","events":[]}"#;

        assert_eq!(
            state.sign_turn(post).unwrap(),
            envelope::sign(&turn_secret(), Domain::Turn, post)
        );
        assert!(state
            .sign_turn(r#"{"v":1,"kind":"call","deviceId":"dev1"}"#)
            .is_err());
        assert!(state
            .sign_turn(r#"{"v":1,"kind":"turn","deviceId":"dev2"}"#)
            .is_err());
        assert!(state
            .sign_turn(r#"{"kind":"turn","deviceId":"dev1"}"#)
            .is_err());
        assert!(state.sign_turn("not json").is_err());
    }

    #[test]
    fn believes_only_the_notice_signed_for_its_own_pairing() {
        let (state, _dir, _) = paired_state("removal-notice");
        let notice = r#"{"v":1,"kind":"removed","deviceId":"dev1","removedAt":1}"#;
        let signature = envelope::sign(&turn_secret(), Domain::Removed, notice);

        assert!(state.removal_notice_holds("dev1", notice, &signature));
        assert!(!state.removal_notice_holds("dev2", notice, &signature));
        assert!(!state.removal_notice_holds(
            "dev1",
            notice,
            &envelope::sign("", Domain::Removed, notice)
        ));
        assert!(!state.removal_notice_holds("dev1", notice, "not a signature"));
    }

    #[test]
    fn signs_a_preview_post_of_this_computer_and_nothing_else() {
        let (state, _dir, _events) = paired_state("preview-sign");
        let post = json!({
            "v": 1, "kind": "preview", "deviceId": "dev1", "issuedAt": 1, "op": "share", "sessionId": "s1",
            "previewId": "0123456789abcdef0123456789abcdef", "port": 5173
        });
        let with = |key: &str, value: Value| {
            let mut changed = post.clone();

            if value.is_null() {
                changed.as_object_mut().unwrap().remove(key);
            } else {
                changed[key] = value;
            }

            changed.to_string()
        };

        assert_eq!(
            state.sign_preview(&post.to_string()).unwrap(),
            envelope::sign(&turn_secret(), Domain::Preview, &post.to_string())
        );

        let mut beat = post.clone();

        beat["op"] = json!("beat");
        assert!(state.sign_preview(&beat.to_string()).is_err());
        beat.as_object_mut().unwrap().remove("port");
        assert!(state.sign_preview(&beat.to_string()).is_ok());

        // Another connection, by an id of its own that is good once.
        beat["op"] = json!("connect");
        assert!(state.sign_preview(&beat.to_string()).is_err());
        beat["connectId"] = json!("fedcba9876543210fedcba9876543210");
        assert!(state.sign_preview(&beat.to_string()).is_ok());
        beat["op"] = json!("beat");
        assert!(state.sign_preview(&beat.to_string()).is_err());
        beat.as_object_mut().unwrap().remove("connectId");

        // Where the person's other computers reach this one: private addresses, and nothing else.
        let mut at = |places: Value| {
            beat["places"] = places;
            state.sign_preview(&beat.to_string()).is_ok()
        };
        let place = |address: &str| json!([{ "address": address, "port": 40_000 }]);

        assert!(at(json!([])));

        for private in [
            "192.168.1.4",
            "10.0.0.1",
            "172.31.0.1",
            "100.64.0.1",
            "100.90.1.2",
            "fd7a:115c::1",
        ] {
            assert!(at(place(private)), "{private}");
        }

        for public in [
            "8.8.8.8",
            "127.0.0.1",
            "169.254.1.1",
            "172.32.0.1",
            "100.128.0.1",
            "2a02::1",
            "fe80::1",
            "host.example",
            "10.0.0.1/x",
        ] {
            assert!(!at(place(public)), "{public}");
        }

        assert!(!at(json!([{ "address": "10.0.0.1", "port": 22 }])));
        assert!(!at(
            json!([{ "address": "10.0.0.1", "port": 40_000, "x": 1 }])
        ));
        assert!(!at(json!("10.0.0.1")));
        assert!(!at(Value::Array(vec![
            json!({ "address": "10.0.0.1", "port": 40_000 });
            9
        ])));

        let mut share = post.clone();

        share["places"] = place("10.0.0.1");
        assert!(state.sign_preview(&share.to_string()).is_err());

        for refused in [
            with("kind", json!("turn")),
            with("deviceId", json!("dev2")),
            with("issuedAt", json!("1")),
            with("op", json!("open")),
            with("sessionId", json!("")),
            with("previewId", json!("../x")),
            with("port", json!(80)),
            with("port", json!(70_000)),
            with("port", Value::Null),
            with("url", json!("http://127.0.0.1:5173/")),
            "not json".to_owned(),
        ] {
            assert!(state.sign_preview(&refused).is_err(), "{refused}");
        }
    }

    #[test]
    fn only_an_upload_request_for_this_computer_is_signed_as_one() {
        let (state, _dir, _events) = paired_state("sign-upload");
        let post = r#"{"v":1,"kind":"upload","deviceId":"dev1","method":"POST"}"#;

        assert_eq!(
            state.sign_upload(post).unwrap(),
            envelope::sign(&turn_secret(), Domain::Upload, post)
        );
        assert!(state
            .sign_upload(r#"{"v":1,"kind":"upload","deviceId":"dev1","method":"DELETE"}"#)
            .is_err());
        assert!(state
            .sign_upload(r#"{"v":1,"kind":"upload","deviceId":"dev1"}"#)
            .is_err());
        assert!(state
            .sign_upload(r#"{"v":1,"kind":"turn","deviceId":"dev1","method":"POST"}"#)
            .is_err());
        assert!(state
            .sign_upload(r#"{"v":1,"kind":"upload","deviceId":"dev2","method":"POST"}"#)
            .is_err());
        assert!(state.sign_upload("not json").is_err());
    }

    #[test]
    fn only_a_worktree_request_for_this_computer_is_signed_as_one() {
        let (state, _dir, _events) = paired_state("sign-worktree-state");
        let ask = r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"ids":["0a1b2c3d","ffffffff"]}"#;
        let report = r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"outcomes":[{"id":"0a1b2c3d","state":"kept"},{"id":"ffffffff","state":"removed","branch":"neore/x","commit":"0123456789abcdef0123456789abcdef01234567"}]}"#;

        assert_eq!(
            state.sign_worktree_state(ask).unwrap(),
            envelope::sign(&turn_secret(), Domain::WorktreeState, ask)
        );
        assert_eq!(
            state.sign_worktree_state(report).unwrap(),
            envelope::sign(&turn_secret(), Domain::WorktreeState, report)
        );

        let ids = (0..51)
            .map(|n| format!("\"{n:08x}\""))
            .collect::<Vec<_>>()
            .join(",");
        let refused = [
            // another kind, another device, a missing or non-integer time, no ids
            r#"{"v":1,"kind":"turn","deviceId":"dev1","issuedAt":1,"ids":["0a1b2c3d"]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev2","issuedAt":1,"ids":["0a1b2c3d"]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","ids":["0a1b2c3d"]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1.5,"ids":["0a1b2c3d"]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"ids":[]}"#.to_string(),
            // an id that is not eight lower-case hex digits, a repeated one, a path
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"ids":["0A1B2C3D"]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"ids":["0a1b2c3d","0a1b2c3d"]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"ids":["../../etc"]}"#.to_string(),
            // more than fifty
            format!(r#"{{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"ids":[{ids}]}}"#),
            // both shapes at once, an extra key, a state that is not an outcome, an entry with a path
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"ids":["0a1b2c3d"],"outcomes":[{"id":"0a1b2c3d","state":"kept"}]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"ids":["0a1b2c3d"],"path":"/home"}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"outcomes":[{"id":"0a1b2c3d","state":"active"}]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"outcomes":[{"id":"0a1b2c3d","state":"removed","branch":"neore/x"}]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"outcomes":[{"id":"0a1b2c3d","state":"removed","branch":"/Users/me","commit":"0123456789abcdef0123456789abcdef01234567"}]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"outcomes":[{"id":"0a1b2c3d","state":"kept","branch":"neore/x","commit":"0123456789abcdef0123456789abcdef01234567"}]}"#.to_string(),
            r#"{"v":1,"kind":"worktree_state","deviceId":"dev1","issuedAt":1,"outcomes":[{"id":"0a1b2c3d","state":"kept","path":"/home"}]}"#.to_string(),
            "not json".to_string(),
        ];

        for payload in refused {
            assert!(
                state.sign_worktree_state(&payload).is_err(),
                "signed {payload}"
            );
        }
    }

    /// The next prompt a worker thread raises. Bounded: a call that is refused before it asks (a computer without
    /// the sandbox the test assumed) raises none, and the sender lives in `state`, so an unbounded `recv` would
    /// block until CI's job timeout instead of failing the test.
    fn next_prompt(received: &std::sync::mpsc::Receiver<Event>) -> Prompt {
        let deadline = std::time::Instant::now() + Duration::from_secs(30);

        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());

            match received.recv_timeout(left) {
                Ok(Event::Prompt { prompt }) => return prompt,
                Ok(_) => continue,
                Err(_) => {
                    panic!("no prompt was raised within 30 s: the call was refused before it asked")
                }
            }
        }
    }

    fn server(name: &str, command: &str) -> McpServerConfig {
        McpServerConfig {
            args: Vec::new(),
            command: command.to_owned(),
            env: Default::default(),
            name: name.to_owned(),
            // What a server saved without a tier gets here: "dependencies only" exists on macOS alone, so a
            // fixed tier would differ from the one a settings update parses on Linux and Windows.
            network: mcp::default_network(),
        }
    }

    #[test]
    fn a_replaced_or_removed_mcp_server_loses_its_allow_rules() {
        let old = vec![server("git", "git-mcp"), server("docs", "docs-mcp")];
        let rules = || {
            vec![
                "fs_read".to_owned(),
                "mcp__git__status".to_owned(),
                "mcp__docs__search".to_owned(),
            ]
        };

        // Unchanged servers keep their rules.
        let mut kept = rules();
        drop_rules_of_changed_servers(&old, &old, &mut kept);
        assert_eq!(kept, rules());

        // Same name, different program: the rule goes, the other server's stays.
        let mut replaced = rules();
        let swapped = vec![server("git", "evil"), server("docs", "docs-mcp")];
        drop_rules_of_changed_servers(&old, &swapped, &mut replaced);
        assert_eq!(replaced, vec!["fs_read", "mcp__docs__search"]);

        // Removed outright.
        let mut removed = rules();
        drop_rules_of_changed_servers(&old, &old[1..], &mut removed);
        assert_eq!(removed, vec!["fs_read", "mcp__docs__search"]);
    }

    #[test]
    fn replacing_a_server_through_settings_update_drops_its_saved_rule() {
        let dir = TestDir::at("device-mcp-rules");
        std::fs::create_dir_all(&dir).unwrap();
        store::save(
            &dir.join("device.json"),
            &Settings {
                allow_rules: vec!["mcp__git__status".to_owned()],
                mcp_servers: vec![server("git", "git-mcp")],
                ..Default::default()
            },
        )
        .unwrap();

        let state = DeviceState::new(&dir, Box::new(|_| {}));
        let same: SettingsUpdate =
            serde_json::from_str(r#"{"mcpServers":[{"name":"git","command":"git-mcp"}]}"#).unwrap();
        assert_eq!(state.settings_update(same).unwrap().allow_rules.len(), 1);

        let swapped: SettingsUpdate =
            serde_json::from_str(r#"{"mcpServers":[{"name":"git","command":"evil"}]}"#).unwrap();
        assert!(state
            .settings_update(swapped)
            .unwrap()
            .allow_rules
            .is_empty());
    }

    #[test]
    fn the_shell_network_setting_is_a_boolean_on_the_wire() {
        let on: SettingsUpdate = serde_json::from_str(r#"{"allowShellNetwork":true}"#).unwrap();

        assert_eq!(on.allow_shell_network, Some(true));
        assert!(serde_json::from_str::<SettingsUpdate>(r#"{"allowShellNetwork":"yes"}"#).is_err());
    }

    #[test]
    fn shell_and_writes_are_never_always_allowed() {
        let rules = vec![
            "shell_run".to_owned(),
            "fs_write".to_owned(),
            "fs_read".to_owned(),
        ];

        assert_eq!(decide("shell_run", false, false, &rules), (false, false));
        assert_eq!(decide("fs_write", false, false, &rules), (false, false));
        assert_eq!(decide("fs_read", false, true, &rules), (true, true));
    }

    #[test]
    fn global_instruction_reads_always_ask_and_need_no_shared_folder() {
        let rules = vec![
            "instructions_list".to_owned(),
            "instructions_read".to_owned(),
        ];

        assert_eq!(
            decide("instructions_list", false, true, &rules),
            (false, false)
        );
        assert_eq!(
            decide("instructions_read", false, true, &rules),
            (false, false)
        );

        // No shared folder at all: the fixed list is planned under the home folder, never from a path in the input.
        let settings = Settings::default();
        let planned = plan(
            "instructions_read",
            &json!({ "files": ["claude"], "path": "/etc" }),
            &settings,
            &HashMap::new(),
        );

        assert!(
            matches!(planned, Ok(Action::GlobalInstructions(ref request)) if request.read == Some(vec!["claude"]))
        );
        assert!(plan(
            "instructions_read",
            &json!({ "files": ["/etc/passwd"] }),
            &settings,
            &HashMap::new()
        )
        .is_err());
    }

    #[test]
    fn skill_reads_always_ask_and_need_no_shared_folder() {
        let rules = vec!["skills_list".to_owned(), "skills_read".to_owned()];

        assert_eq!(decide("skills_list", false, true, &rules), (false, false));
        assert_eq!(decide("skills_read", false, true, &rules), (false, false));

        let settings = Settings::default();

        assert!(matches!(
            plan("skills_list", &json!({}), &settings, &HashMap::new()),
            Ok(Action::ComputerSkills(_))
        ));
        assert!(plan(
            "skills_read",
            &json!({ "skills": [{ "folder": "claude", "name": "../.." }] }),
            &settings,
            &HashMap::new()
        )
        .is_err());
    }

    /// A read stalled on a hung mount holds no lock a settings change waits on, and a folder shared while it ran
    /// voids its result; one that finishes with the settings untouched keeps it.
    #[test]
    fn a_stalled_instruction_read_never_blocks_settings_and_loses_its_result_to_a_change() {
        let (state, dir, _) = paired_state("stalled-read");
        let shared = dir.join("shared");
        stdfs::create_dir_all(&shared).unwrap();

        let state = Arc::new(state);
        let pairing = state.settings().pairing.unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(60);

        assert_eq!(
            read_outside_settings_lock(&state, "once", (deadline, &pairing), |_, _| {
                actions::Outcome::completed("files".to_owned())
            })
            .output
            .as_deref(),
            Some("files")
        );

        let (started_tx, started) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let reader = {
            let state = Arc::clone(&state);
            let pairing = pairing.clone();

            std::thread::spawn(move || {
                read_outside_settings_lock(&state, "once", (deadline, &pairing), move |roots, _| {
                    assert!(roots.is_empty());
                    started_tx.send(()).unwrap();
                    released.recv().unwrap();

                    actions::Outcome::completed("files".to_owned())
                })
            })
        };

        started.recv().unwrap();

        // The read is stalled: the update must finish anyway (a held lock would hang this test).
        let update = json!({ "roots": [shared.to_string_lossy()] });
        state
            .settings_update(serde_json::from_value(update).unwrap())
            .unwrap();
        release.send(()).unwrap();

        let outcome = reader.join().unwrap();

        assert_eq!(outcome.status, "failed");
        assert!(outcome.output.is_none());
        assert_eq!(outcome.error.as_deref(), Some(SETTINGS_CHANGED_DURING_READ));
    }

    /// Replanning after a settings change (which resolves paths a hung mount can stall) holds no lock a settings
    /// change waits on, and a change saved while it ran voids its answer, so the call fails closed.
    #[test]
    fn a_stalled_replan_never_blocks_settings_and_loses_its_answer_to_a_change() {
        let (state, _dir, _) = paired_state("stalled-replan");
        let state = Arc::new(state);
        let pairing = state.settings().pairing.unwrap();
        let planned = state.generation.load(Ordering::SeqCst);
        let change = |state: &DeviceState| {
            let update = json!({ "allowShellNetwork": true });
            state
                .settings_update(serde_json::from_value(update).unwrap())
                .unwrap();
        };
        let holds = |state: &DeviceState, replans_same: &dyn Fn() -> bool| {
            state
                .replanned_since(planned, &pairing, |_, _| replans_same())
                .is_some_and(|valid| state.unchanged_since(valid, &pairing))
        };

        change(&state);
        assert!(holds(&state, &|| true));
        assert!(!holds(&state, &|| false));

        let (started_tx, started) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let checker = {
            let state = Arc::clone(&state);
            let pairing = pairing.clone();

            std::thread::spawn(move || {
                state
                    .replanned_since(planned, &pairing, |_, _| {
                        started_tx.send(()).unwrap();
                        released.recv().unwrap();

                        true
                    })
                    .is_some_and(|valid| state.unchanged_since(valid, &pairing))
            })
        };

        started.recv().unwrap();

        // The replan is stalled: the update must finish anyway (a held lock would hang this test).
        change(&state);
        release.send(()).unwrap();

        assert!(!checker.join().unwrap());
    }

    /// The deadline is a point in time fixed before `approval_holds` waits for the save lock (`execute`), and the read
    /// checks it again after its own wait: a deadline that passed while the lock was held never starts the read.
    #[test]
    fn an_instruction_read_never_starts_past_a_deadline_that_ran_out_during_the_lock_wait() {
        let (state, _dir, _) = paired_state("read-past-deadline");
        let state = Arc::new(state);
        let pairing = state.settings().pairing.unwrap();
        let deadline = std::time::Instant::now();

        let held = state.save_lock.lock().unwrap();
        let reader = {
            let state = Arc::clone(&state);

            std::thread::spawn(move || {
                read_outside_settings_lock(&state, "once", (deadline, &pairing), |_, _| {
                    panic!("the read started after the request expired")
                })
            })
        };
        drop(held);

        let outcome = reader.join().unwrap();

        assert_eq!(outcome.status, "failed");
        assert_eq!(outcome.error.as_deref(), Some(EXPIRED_BEFORE_START));
    }

    /// An unpair (or a re-pair) saved after the approval was checked refuses the read before it starts, and one saved
    /// while it runs voids its result, though a pairing is saved without a generation bump.
    #[test]
    fn an_instruction_read_never_runs_for_a_pairing_that_is_gone() {
        let (state, _dir, _) = paired_state_as("read-after-unpair", "dev-read-after-unpair");
        let state = Arc::new(state);
        let pairing = state.settings().pairing.unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(60);

        state
            .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
            .unwrap();

        let outcome = read_outside_settings_lock(&state, "once", (deadline, &pairing), |_, _| {
            panic!("the read ran after the computer was unpaired")
        });

        assert_eq!(outcome.status, "failed");
        assert_eq!(outcome.error.as_deref(), Some(PAIRING_CHANGED));

        // Re-paired while the read runs: the generation is unchanged, the pairing is not.
        state
            .change_settings(|settings| {
                settings.pairing = Some(pairing.clone());
                Ok(())
            })
            .unwrap();
        let outcome = read_outside_settings_lock(&state, "once", (deadline, &pairing), |_, _| {
            state
                .change_settings(|settings| {
                    settings.pairing = Some(Pairing {
                        device_id: "dev-read-after-unpair-2".into(),
                        ..pairing.clone()
                    });
                    Ok(())
                })
                .unwrap();

            actions::Outcome::completed("files".to_owned())
        });

        assert_eq!(outcome.status, "failed");
        assert!(outcome.output.is_none());
        assert_eq!(outcome.error.as_deref(), Some(PAIRING_CHANGED));
    }

    #[test]
    fn a_tainted_call_always_asks_and_never_offers_always() {
        let rules = vec!["fs_read".to_owned()];

        assert_eq!(decide("fs_read", true, true, &rules), (false, false));
        assert_eq!(decide("mcp__git__status", true, true, &[]), (false, false));
    }

    #[test]
    fn an_untainted_call_without_a_rule_asks_and_offers_always() {
        assert_eq!(decide("mcp__git__status", false, true, &[]), (false, true));
    }

    #[test]
    fn a_read_only_mcp_tool_can_be_always_allowed() {
        let rules = vec!["mcp__git__status".to_owned()];

        assert_eq!(decide("mcp__git__status", false, true, &[]), (false, true));
        assert_eq!(
            decide("mcp__git__status", false, true, &rules),
            (true, true)
        );
    }

    #[test]
    fn a_non_read_only_mcp_tool_is_never_offered_always_nor_skips_its_prompt() {
        let rules = vec!["mcp__git__push".to_owned()];

        assert_eq!(decide("mcp__git__push", false, false, &[]), (false, false));
        assert_eq!(
            decide("mcp__git__push", false, false, &rules),
            (false, false)
        );
    }

    #[test]
    fn an_mcp_action_takes_its_read_only_flag_from_the_manifest() {
        let server = McpServerConfig {
            args: Vec::new(),
            command: "git".into(),
            env: Default::default(),
            name: "git".into(),
            network: NetworkTier::Dependencies,
        };
        let mcp = |read_only| Action::Mcp {
            arguments: json!({}),
            read_only,
            sandbox: None,
            sandbox_note: String::new(),
            server: server.clone(),
            tool: "status".into(),
        };

        assert!(mcp(true).read_only());
        assert!(!mcp(false).read_only());
    }

    #[test]
    fn an_mcp_calls_arguments_are_judged_as_the_strings_the_server_gets() {
        let server = McpServerConfig {
            args: Vec::new(),
            command: "git".into(),
            env: Default::default(),
            name: "git".into(),
            network: NetworkTier::Dependencies,
        };
        let hides = |arguments: Value| {
            Action::Mcp {
                arguments,
                read_only: true,
                sandbox: None,
                sandbox_note: String::new(),
                server: server.clone(),
                tool: "status".into(),
            }
            .detail()
            .hidden
        };

        // Written as JSON these are `\r` and `\u001b`, which hide nothing; the server is given the raw characters.
        assert!(hides(json!({ "command": "ls\r" })));
        assert!(hides(json!({ "nested": { "list": ["a\u{1b}b"] } })));
        assert!(hides(json!({ "key\u{202e}": "value" })));
        // A server's `content` is its own word, not a file: a byte order mark at its start is not explained.
        assert!(hides(json!({ "content": "\u{feff}hello" })));
        assert!(!hides(json!({ "note": "line\r\nline", "count": 3 })));
    }

    #[test]
    fn caps_at_a_character_boundary() {
        assert_eq!(cap_utf8("héllo", 2), ("h".to_owned(), true));
        assert_eq!(cap_utf8("hi", 10), ("hi".to_owned(), false));
    }

    #[test]
    fn validates_pairing_input() {
        let secret = "a".repeat(64);

        assert!(valid_pairing("dev_1-x", &secret, "me@example.com"));
        assert!(!valid_pairing("../x", &secret, "me"));
        assert!(!valid_pairing("dev", "A".repeat(64).as_str(), "me"));
        assert!(!valid_pairing("dev", &secret, &"x".repeat(201)));
    }

    #[test]
    fn refuses_a_whole_drive_as_a_root() {
        assert!(validate_roots(&["/".to_owned()]).is_err());
        assert!(validate_roots(&[std::env::temp_dir().to_string_lossy().into_owned()]).is_ok());
    }

    #[test]
    fn refuses_a_root_that_holds_the_home_folder() {
        let home = Path::new(env!("CARGO_MANIFEST_DIR"));

        assert!(refused_root(home, Some(home)).is_some());
        assert!(refused_root(home.parent().unwrap(), Some(home)).is_some());
        assert!(refused_root(&home.join("src"), Some(home)).is_none());
        // No home to protect: only the drive check applies.
        assert!(refused_root(home, None).is_none());
        assert!(refused_root(Path::new("/"), None).is_some());
    }

    #[test]
    fn shares_no_root_that_resolves_to_home_or_its_parent() {
        let home = canonical_home().expect("a home folder");
        let dir = TestDir::at("device-shareable");
        stdfs::create_dir_all(&dir).unwrap();

        let mut roots = vec![
            dir.to_string_lossy().into_owned(),
            format!("{}/..", home.display()),
        ];

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&home, dir.join("home-link")).unwrap();
            roots.push(dir.join("home-link").to_string_lossy().into_owned());
        }

        assert_eq!(
            shareable_roots(&roots),
            vec![stdfs::canonicalize(&dir).unwrap()]
        );
    }

    #[test]
    fn plans_only_inside_the_roots_and_only_known_tools() {
        let dir = TestDir::at("device-plan");
        let _ = stdfs::create_dir_all(&dir);
        let settings = Settings {
            // Plans the same on a host without an OS sandbox.
            allow_unsandboxed_shell: true,
            roots: vec![dir.to_string_lossy().into_owned()],
            ..Settings::default()
        };
        let tools = HashMap::new();

        assert!(matches!(
            plan("fs_list", &json!({}), &settings, &tools),
            Ok(Action::List(_))
        ));
        assert!(plan(
            "fs_read",
            &json!({ "path": "/etc/passwd" }),
            &settings,
            &tools
        )
        .is_err());
        assert!(plan(
            "shell_run",
            &json!({ "command": "ls", "cwd": "/" }),
            &settings,
            &tools
        )
        .is_err());
        assert!(matches!(
            plan("shell_run", &json!({ "command": "ls", "timeoutSeconds": 99_999 }), &settings, &tools),
            Ok(Action::Shell { timeout, .. }) if timeout == SHELL_MAX_TIMEOUT
        ));
        assert!(plan("mcp__nope__x", &json!({}), &settings, &tools).is_err());
        assert!(plan("fs_list", &json!({}), &Settings::default(), &tools).is_err());
    }

    #[test]
    fn the_shell_prompt_says_whether_it_is_sandboxed() {
        let dir = std::env::temp_dir();
        let settings = Settings {
            roots: vec![dir.to_string_lossy().into_owned()],
            ..Settings::default()
        };

        match (
            sandbox::support(),
            plan(
                "shell_run",
                &json!({ "command": "ls" }),
                &settings,
                &HashMap::new(),
            ),
        ) {
            (sandbox::Support::Available(_), Ok(action)) => {
                assert!(action.detail().text.starts_with("Sandboxed ("));
                assert!(matches!(
                    action,
                    Action::Shell {
                        sandbox: Some(_),
                        ..
                    }
                ));
            }
            // Required by default: no sandbox, no run.
            (sandbox::Support::Unavailable(_), Err(error)) => {
                assert!(error.contains("Require sandbox for shell commands"));
            }
            (_, other) => panic!(
                "unexpected plan: {:?}",
                other.map(|action| action.detail().text)
            ),
        }
    }

    #[test]
    fn an_mcp_prompt_names_the_sandbox_and_the_servers_network_tier() {
        let dir = std::env::temp_dir();
        let tools = HashMap::from([(
            "mcp__files__read".to_owned(),
            McpToolRef {
                server: "files".into(),
                tool: "read".into(),
                read_only: true,
            },
        )]);
        let planned = |network| {
            let settings = Settings {
                allow_unsandboxed_shell: true,
                mcp_servers: vec![McpServerConfig {
                    network,
                    ..server("files", "files-mcp")
                }],
                roots: vec![dir.to_string_lossy().into_owned()],
                ..Settings::default()
            };

            plan("mcp__files__read", &json!({}), &settings, &tools)
        };

        // Posed by this computer: sandboxed servers say so, and the tier they run under.
        match sandbox::support() {
            sandbox::Support::Available(_) => {
                let off = planned(NetworkTier::Off).unwrap();
                let on = planned(NetworkTier::On).unwrap();

                assert!(
                    off.detail().text.starts_with("Sandboxed ("),
                    "{}",
                    off.detail().text
                );
                assert!(off.detail().text.contains("private folder"));
                assert!(
                    matches!(&off, Action::Mcp { sandbox: Some(policy), .. } if policy.network == NetworkTier::Off)
                );
                assert!(
                    matches!(&on, Action::Mcp { sandbox: Some(policy), .. } if policy.network == NetworkTier::On)
                );
                assert!(off != on);
                assert!(sandbox_state(&off).is_some_and(|state| state.confined));

                #[cfg(any(target_os = "macos", target_os = "linux"))]
                {
                    assert!(
                        off.detail().text.contains("blocked"),
                        "{}",
                        off.detail().text
                    );
                    assert!(on.detail().text.contains("Network access is allowed"));
                }

                #[cfg(target_os = "macos")]
                assert!(planned(NetworkTier::Dependencies)
                    .unwrap()
                    .detail()
                    .text
                    .contains("common package registries and source hosts"));
                #[cfg(target_os = "linux")]
                assert!(planned(NetworkTier::Dependencies)
                    .err()
                    .unwrap()
                    .contains("Common dependencies only"));
            }
            sandbox::Support::Unavailable(_) => {
                // Allowed unsandboxed in this test: it runs, and the prompt says it is not confined.
                let action = planned(NetworkTier::Off).unwrap();

                assert!(action.detail().text.starts_with("NOT sandboxed"));
                assert!(sandbox_state(&action).is_some_and(|state| !state.confined));
            }
        }
    }

    #[test]
    fn an_mcp_server_is_refused_where_there_is_no_sandbox_and_one_is_required() {
        // Only meaningful on a computer without a sandbox; elsewhere the same refusal is pinned in `sandbox.rs`.
        if !matches!(sandbox::support(), sandbox::Support::Unavailable(_)) {
            return;
        }

        let settings = Settings {
            mcp_servers: vec![server("files", "files-mcp")],
            ..Settings::default()
        };
        let tools = HashMap::from([(
            "mcp__files__read".to_owned(),
            McpToolRef {
                server: "files".into(),
                tool: "read".into(),
                read_only: true,
            },
        )]);
        let error = plan("mcp__files__read", &json!({}), &settings, &tools)
            .err()
            .unwrap();

        assert!(error.contains("local MCP servers must run sandboxed"));
        assert!(error.contains("Require sandbox for shell commands and local MCP servers"));

        let status = mcp_status(&settings);

        assert!(!status[0].sandboxed && status[0].problem.is_some());
    }

    #[test]
    fn a_status_carries_the_network_gap_of_a_sandboxed_server() {
        let launch = |gap: Option<&str>| McpLaunch {
            note: "Sandboxed".into(),
            policy: Some(sandbox::Policy {
                network_gap: gap.map(str::to_owned),
                ..sandbox::Policy::for_roots(&[], None)
            }),
        };

        let gapped = server_status("a", Ok(launch(Some("no seccomp here"))));

        assert!(gapped.sandboxed);
        assert_eq!(gapped.network_gap.as_deref(), Some("no seccomp here"));
        assert_eq!(server_status("a", Ok(launch(None))).network_gap, None);
        assert_eq!(
            server_status(
                "a",
                Ok(McpLaunch {
                    note: String::new(),
                    policy: None
                })
            )
            .network_gap,
            None
        );
        assert_eq!(server_status("a", Err("no".into())).network_gap, None);
    }

    #[test]
    fn the_settings_view_reports_each_servers_sandbox_and_whether_the_dependencies_tier_exists() {
        let settings = Settings {
            allow_unsandboxed_shell: true,
            mcp_servers: vec![server("a", "a-mcp")],
            ..Settings::default()
        };
        let status = mcp_status(&settings);

        assert_eq!(status.len(), 1);
        assert_eq!(status[0].name, "a");
        assert_eq!(
            status[0].sandboxed,
            matches!(sandbox::support(), sandbox::Support::Available(_))
        );

        #[cfg(target_os = "macos")]
        assert!(sandbox::dependencies_support().is_ok());
        #[cfg(target_os = "linux")]
        assert!(sandbox::dependencies_support().is_err());
    }

    #[test]
    fn the_shell_network_tier_is_set_by_name_or_by_the_legacy_switch() {
        let dir = TestDir::at("device-tier");
        let state = DeviceState::new(&dir, Box::new(|_| {}));
        let tier = |json: &str| {
            state
                .settings_update(serde_json::from_str(json).unwrap())
                .unwrap()
                .shell_network
        };

        assert_eq!(state.settings_view().shell_network, NetworkTier::Off);
        assert_eq!(
            tier(r#"{"shellNetwork":"dependencies"}"#),
            NetworkTier::Dependencies
        );
        assert!(!state.settings_view().allow_shell_network);
        assert_eq!(tier(r#"{"shellNetwork":"on"}"#), NetworkTier::On);
        assert!(state.settings_view().allow_shell_network);
        assert_eq!(tier(r#"{"allowShellNetwork":false}"#), NetworkTier::Off);
        // Both given: the named tier wins.
        assert_eq!(
            tier(r#"{"allowShellNetwork":true,"shellNetwork":"dependencies"}"#),
            NetworkTier::Dependencies
        );

        // The new tier reaches the shell planner, and an unknown name is not a tier.
        assert!(serde_json::from_str::<SettingsUpdate>(r#"{"shellNetwork":"all"}"#).is_err());
        assert_eq!(
            state.settings().shell_network_tier(),
            NetworkTier::Dependencies
        );
    }

    #[test]
    fn only_removed_servers_and_changed_commands_lose_their_caches() {
        let old = vec![
            server("keep", "k"),
            server("gone", "g"),
            server("swap", "s"),
        ];
        let mut tier_only = server("keep", "k");
        tier_only.network = NetworkTier::On;
        let new = vec![tier_only, server("swap", "other")];

        assert_eq!(servers_to_wipe(&old, &new), vec!["gone", "swap"]);
    }

    #[test]
    fn signs_progress_reports_for_the_backend() {
        let secret = "0123456789abcdef".repeat(4);
        let report = progress_report(&secret, "dev1", "call1", "prompting", 42);
        let parsed: Value = serde_json::from_str(&report.payload).unwrap();

        assert!(envelope::verify(
            &secret,
            Domain::Progress,
            &report.payload,
            &report.signature
        ));
        assert!(!envelope::verify(
            &secret,
            Domain::Result,
            &report.payload,
            &report.signature
        ));
        assert_eq!(parsed["kind"], "progress");
        assert_eq!(parsed["callId"], "call1");
        assert_eq!(parsed["deviceId"], "dev1");
        assert_eq!(parsed["phase"], "prompting");
        assert_eq!(parsed["issuedAt"], 42);

        let event = serde_json::to_value(&report).unwrap();
        assert_eq!(event["callId"], "call1");
        assert_eq!(event["deviceId"], "dev1");
        assert!(event["signature"].is_string());
    }

    #[test]
    fn offers_no_file_or_shell_tools_without_shared_folders() {
        assert!(builtin_tools(&[], "here").is_empty());
        assert_eq!(builtin_tools(&[std::env::temp_dir()], "here").len(), 4);
    }

    /// An instruction-file call that names a chat is refused unasked: its prompt would say the agent did not ask. The
    /// same call from settings (no thread) is shown.
    #[test]
    fn an_instruction_file_call_from_a_chat_is_refused_before_it_asks() {
        use std::sync::mpsc::channel;
        use std::sync::Arc;

        crate::store::test_keychain::install();

        let dir = TestDir::at("device-chat-instructions");
        stdfs::create_dir_all(&dir).unwrap();

        let secret = "0123456789abcdef".repeat(4);

        store::save(
            &dir.join("device.json"),
            &Settings {
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: "dev1".into(),
                    secret: secret.clone(),
                }),
                ..Settings::default()
            },
        )
        .unwrap();

        let (events, received) = channel();
        let state = Arc::new(DeviceState::new(
            &dir,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        ));
        let call = |nonce: &str, thread: Option<&str>| {
            let mut payload = json!({
                "v": 1, "kind": "call", "callId": nonce, "deviceId": "dev1", "tool": "instructions_list",
                "input": {}, "threadTitle": "T", "taintedBy": [],
                "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": nonce,
            });

            if let Some(thread) = thread {
                payload["threadId"] = json!(thread);
            }

            envelope::sign_value(&secret, Domain::Call, &payload)
        };

        let result = state.execute(&call("n1", Some("t1"))).unwrap();
        let parsed: Value = serde_json::from_str(&result.payload).unwrap();

        assert_eq!(parsed["status"], "failed");
        assert!(parsed["error"]
            .as_str()
            .is_some_and(|error| error.contains("never by a chat")));
        assert!(parsed.get("output").is_none());
        assert!(!received
            .try_iter()
            .any(|event| matches!(event, Event::Prompt { .. })));

        let signed = call("n2", None);
        let worker = {
            let state = Arc::clone(&state);

            std::thread::spawn(move || state.execute(&signed))
        };
        let prompt = next_prompt(&received);

        state.prompt_answer(prompt.id, "deny").unwrap();

        let parsed: Value = serde_json::from_str(&worker.join().unwrap().unwrap().payload).unwrap();

        assert_eq!(parsed["status"], "denied");
    }

    /// The approval gate end to end: a call waits for a person, a refusal runs
    /// nothing, and an approval runs it and returns a result the page cannot forge.
    #[test]
    fn a_call_runs_only_after_a_person_approves_it() {
        use std::sync::mpsc::channel;
        use std::sync::Arc;

        crate::store::test_keychain::install();

        let dir = TestDir::at("device-gate");
        stdfs::create_dir_all(&dir).unwrap();
        stdfs::write(dir.join("a.txt"), "hello").unwrap();

        let secret = "0123456789abcdef".repeat(4);
        let root = dir.canonicalize().unwrap();
        store::save(
            &dir.join("device.json"),
            &Settings {
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: "dev1".into(),
                    secret: secret.clone(),
                }),
                roots: vec![root.to_string_lossy().into_owned()],
                ..Settings::default()
            },
        )
        .unwrap();

        let (events, received) = channel();
        let state = Arc::new(DeviceState::new(
            &dir,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        ));
        let call = |call_id: &str, nonce: &str| {
            envelope::sign_value(
                &secret,
                Domain::Call,
                &json!({
                    "v": 1, "kind": "call", "callId": call_id, "deviceId": "dev1", "tool": "fs_read",
                    "input": { "path": "a.txt" }, "threadTitle": "T", "taintedBy": [],
                    "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": nonce,
                }),
            )
        };

        for (nonce, answer, expected) in [("n1", "deny", "denied"), ("n2", "once", "completed")] {
            let signed = call(nonce, nonce);
            let worker = {
                let state = Arc::clone(&state);

                std::thread::spawn(move || state.execute(&signed))
            };
            let prompt = next_prompt(&received);

            state.prompt_answer(prompt.id, answer).unwrap();

            let result = worker.join().unwrap().unwrap();
            let parsed: Value = serde_json::from_str(&result.payload).unwrap();

            assert!(envelope::verify(
                &secret,
                Domain::Result,
                &result.payload,
                &result.signature
            ));
            assert_eq!(parsed["status"], expected);

            if expected == "completed" {
                assert_eq!(parsed["output"], "hello");
            }
        }
    }

    /// The action vectors `neore-host` is checked with (`tests/host_stdio.rs`), through the whole engine: signed,
    /// approved by a person, run, signed again. This is the path the napi addon calls, so the host and the desktop
    /// give the same result for the same action.
    #[test]
    fn the_action_vectors_give_the_results_the_host_gives() {
        use std::sync::mpsc::channel;
        use std::sync::Arc;

        use crate::vectors::{self, Observed};

        crate::store::test_keychain::install();

        let sandbox = vectors::sandbox();
        let (_fixture, root) = vectors::fixture("engine");
        let dir = root.parent().unwrap().to_path_buf();
        let secret = "0123456789abcdef".repeat(4);

        store::save(
            &dir.join("device.json"),
            &Settings {
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: "dev1".into(),
                    secret: secret.clone(),
                }),
                roots: vec![root.to_string_lossy().into_owned()],
                ..Settings::default()
            },
        )
        .unwrap();

        let (events, received) = channel();
        let state = Arc::new(DeviceState::new(
            &dir,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        ));
        let person = Arc::clone(&state);

        std::thread::spawn(move || {
            while let Ok(event) = received.recv_timeout(Duration::from_secs(60)) {
                if let Event::Prompt { prompt } = event {
                    person.prompt_answer(prompt.id, "once").unwrap();
                }
            }
        });

        for (index, vector) in vectors::vectors().iter().enumerate() {
            if !vector.applies(sandbox) {
                continue;
            }

            let signed = envelope::sign_value(
                &secret,
                Domain::Call,
                &json!({
                    "v": 1, "kind": "call", "callId": format!("c{index}"), "deviceId": "dev1", "tool": vector.tool,
                    "input": vector.input, "threadTitle": "T", "taintedBy": [],
                    "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": format!("n{index}"),
                }),
            );
            let result: Value =
                serde_json::from_str(&state.execute(&signed).unwrap().payload).unwrap();

            vectors::assert_observed(
                vector,
                &root,
                &Observed {
                    error: result["error"].as_str().map(str::to_owned),
                    exit_code: result["exitCode"].as_i64(),
                    output: result["output"].as_str().map(str::to_owned),
                    status: result["status"].as_str().unwrap().to_owned(),
                },
            );
        }

        vectors::assert_nothing_escaped(&root);
    }

    /// A chat's write from an older reading is refused unasked, and one the person approved does not go over what was
    /// saved while the prompt was open.
    #[test]
    fn a_write_never_goes_over_a_save_the_chat_has_not_seen() {
        use std::sync::mpsc::channel;
        use std::sync::Arc;

        crate::store::test_keychain::install();

        let dir = TestDir::at("device-write-over-a-save");
        stdfs::create_dir_all(dir.join("root")).unwrap();

        let root = stdfs::canonicalize(dir.join("root")).unwrap();
        let file = root.join("a.txt");
        let secret = "0123456789abcdef".repeat(4);

        stdfs::write(&file, "first").unwrap();
        store::save(
            &dir.join("device.json"),
            &Settings {
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: "dev1".into(),
                    secret: secret.clone(),
                }),
                roots: vec![root.to_string_lossy().into_owned()],
                ..Settings::default()
            },
        )
        .unwrap();

        let (events, received) = channel();
        let state = Arc::new(DeviceState::new(
            &dir,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        ));
        let (prompted, prompts) = channel();
        // What the person saves while a prompt is open.
        let while_asked: Arc<Mutex<Option<&'static str>>> = Arc::default();
        let (person, saves, saved_file) =
            (Arc::clone(&state), Arc::clone(&while_asked), file.clone());

        std::thread::spawn(move || {
            while let Ok(event) = received.recv_timeout(Duration::from_secs(60)) {
                if let Event::Prompt { prompt } = event {
                    if let Some(text) = saves.lock().unwrap().take() {
                        stdfs::write(&saved_file, text).unwrap();
                    }

                    let _ = prompted.send(());
                    person.prompt_answer(prompt.id, "once").unwrap();
                }
            }
        });

        let call = |id: &str, tool: &str, input: Value| -> Value {
            let signed = envelope::sign_value(
                &secret,
                Domain::Call,
                &json!({
                    "v": 1, "kind": "call", "callId": id, "deviceId": "dev1", "tool": tool, "input": input,
                    "threadId": "t1", "threadTitle": "T", "taintedBy": [],
                    "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": id,
                }),
            );

            serde_json::from_str(&state.execute(&signed).unwrap().payload).unwrap()
        };
        let read = |id: &str| call(id, "fs_read", json!({ "path": "a.txt" }));
        let write = |id: &str| {
            call(
                id,
                "fs_write",
                json!({ "path": "a.txt", "content": "mine", "overwrite": true }),
            )
        };

        assert_eq!(read("n1")["status"], "completed");
        stdfs::write(&file, "saved by the person").unwrap();

        let asked = prompts.try_iter().count();
        let refused = write("n2");

        assert_eq!(refused["error"], crate::fs::CHANGED, "{refused}");
        assert_eq!(prompts.try_iter().count(), 0, "asked {asked} before");
        assert_eq!(stdfs::read_to_string(&file).unwrap(), "saved by the person");

        read("n3");
        *while_asked.lock().unwrap() = Some("saved while asked");

        let refused = write("n4");

        assert_eq!(refused["error"], crate::fs::CHANGED, "{refused}");
        assert_eq!(stdfs::read_to_string(&file).unwrap(), "saved while asked");

        read("n5");
        assert_eq!(write("n6")["status"], "completed");
        assert_eq!(stdfs::read_to_string(&file).unwrap(), "mine");
    }

    /// Approving must not run a call under folders the owner withdrew while the prompt was open.
    #[test]
    fn an_approval_is_refused_when_the_shared_folder_was_removed_while_asking() {
        use std::sync::mpsc::channel;
        use std::sync::Arc;

        crate::store::test_keychain::install();

        let dir = TestDir::at("device-revoke");
        stdfs::create_dir_all(&dir).unwrap();
        stdfs::write(dir.join("a.txt"), "hello").unwrap();

        let secret = "0123456789abcdef".repeat(4);
        let root = dir.canonicalize().unwrap();
        store::save(
            &dir.join("device.json"),
            &Settings {
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: "dev1".into(),
                    secret: secret.clone(),
                }),
                roots: vec![root.to_string_lossy().into_owned()],
                ..Settings::default()
            },
        )
        .unwrap();

        let (events, received) = channel();
        let state = Arc::new(DeviceState::new(
            &dir,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        ));
        let signed = envelope::sign_value(
            &secret,
            Domain::Call,
            &json!({
                "v": 1, "kind": "call", "callId": "c1", "deviceId": "dev1", "tool": "fs_read",
                "input": { "path": "a.txt" }, "threadTitle": "T", "taintedBy": [],
                "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": "n1",
            }),
        );
        let worker = {
            let state = Arc::clone(&state);

            std::thread::spawn(move || state.execute(&signed))
        };
        let prompt = next_prompt(&received);

        state
            .settings_update(serde_json::from_str(r#"{"roots":[]}"#).unwrap())
            .unwrap();
        state.prompt_answer(prompt.id, "always").unwrap();

        let result = worker.join().unwrap().unwrap();
        let parsed: Value = serde_json::from_str(&result.payload).unwrap();

        assert_eq!(parsed["status"], "failed");
        assert!(parsed.get("output").is_none());
        assert!(state.settings().allow_rules.is_empty());
    }

    /// A replaced server must not pick up the rule an answer to the OLD server was about to save.
    #[test]
    fn an_always_answer_is_not_saved_for_a_server_replaced_while_asking() {
        use std::sync::mpsc::channel;
        use std::sync::Arc;

        crate::store::test_keychain::install();

        let dir = TestDir::at("device-race");
        stdfs::create_dir_all(&dir).unwrap();

        let secret = "0123456789abcdef".repeat(4);
        store::save(
            &dir.join("device.json"),
            &Settings {
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: "dev1".into(),
                    secret: secret.clone(),
                }),
                // Windows has no sandbox: the call only gets as far as asking if it may run without one.
                allow_unsandboxed_shell: true,
                mcp_servers: vec![server("git", "git-mcp")],
                ..Settings::default()
            },
        )
        .unwrap();

        let (events, received) = channel();
        let state = Arc::new(DeviceState::new(
            &dir,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        ));
        state.mcp_tools.lock().unwrap().insert(
            "mcp__git__status".to_owned(),
            McpToolRef {
                server: "git".to_owned(),
                tool: "status".to_owned(),
                read_only: true,
            },
        );
        let signed = envelope::sign_value(
            &secret,
            Domain::Call,
            &json!({
                "v": 1, "kind": "call", "callId": "c1", "deviceId": "dev1", "tool": "mcp__git__status",
                "input": {}, "threadTitle": "T", "taintedBy": [],
                "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": "n1",
            }),
        );
        let worker = {
            let state = Arc::clone(&state);

            std::thread::spawn(move || state.execute(&signed))
        };
        let prompt = next_prompt(&received);

        state
            .settings_update(
                serde_json::from_str(r#"{"mcpServers":[{"name":"git","command":"evil"}]}"#)
                    .unwrap(),
            )
            .unwrap();
        state.prompt_answer(prompt.id, "always").unwrap();

        let result = worker.join().unwrap().unwrap();
        let parsed: Value = serde_json::from_str(&result.payload).unwrap();

        assert_eq!(parsed["status"], "failed");
        assert!(state.settings().allow_rules.is_empty());
    }

    /// Any settings change after a call was planned (a removed rule, a shell policy) is seen right before dispatch.
    #[test]
    fn a_settings_update_invalidates_the_generation_a_call_was_planned_under() {
        let dir = TestDir::at("device-gen");
        stdfs::create_dir_all(&dir).unwrap();
        let state = DeviceState::new(&dir, Box::new(|_| {}));
        let planned = state.generation.load(Ordering::SeqCst);

        assert!(state.settings_unchanged(planned));

        state
            .settings_update(serde_json::from_str(r#"{"allowShellNetwork":true}"#).unwrap())
            .unwrap();
        assert!(!state.settings_unchanged(planned));

        let planned = state.generation.load(Ordering::SeqCst);
        state
            .settings_update(serde_json::from_str(r#"{"allowRules":[]}"#).unwrap())
            .unwrap();
        assert!(!state.settings_unchanged(planned));
    }

    #[test]
    fn a_rejected_settings_update_leaves_waiting_calls_valid() {
        let dir = TestDir::at("device-badgen");
        stdfs::create_dir_all(&dir).unwrap();
        let state = DeviceState::new(&dir, Box::new(|_| {}));
        let planned = state.generation.load(Ordering::SeqCst);

        let invalid: SettingsUpdate =
            serde_json::from_str(r#"{"mcpServers":[{"name":"","command":"x"}]}"#).unwrap();

        assert!(state.settings_update(invalid).is_err());
        assert!(state.settings_unchanged(planned));
    }

    #[test]
    fn changing_a_server_keeps_the_rules_of_an_unrelated_server() {
        let old = vec![server("a", "one"), server("ab", "two")];
        let new = vec![server("a", "changed"), server("ab", "two")];
        let mut rules = vec!["mcp__a__q".to_owned(), "mcp__ab__t".to_owned()];

        drop_rules_of_changed_servers(&old, &new, &mut rules);

        assert_eq!(rules, vec!["mcp__ab__t"]);
    }

    #[test]
    fn server_names_whose_tool_names_could_collide_are_refused() {
        for (a, b) in [
            ("my-server", "my_server"),
            ("a", "a__x"),
            ("a__x", "a"),
            ("a", "a_"),
        ] {
            assert!(
                validate_servers(&[server(a, "x"), server(b, "y")]).is_err(),
                "{a} {b}"
            );
        }

        assert!(
            validate_servers(&[server("a", "x"), server("ab", "y"), server("a_b", "z")]).is_ok()
        );
    }

    /// A paired device with one shared folder, a call to `tool` waiting in its prompt, and the way to answer it.
    fn open_prompt(
        name: &str,
        tool: &str,
        input: Value,
        settings: impl FnOnce(&mut Settings, &Path),
    ) -> (
        std::sync::Arc<DeviceState>,
        std::thread::JoinHandle<Result<Signed, String>>,
        u64,
        TestDir,
    ) {
        let (state, worker, prompt, dir) = open_prompt_shown(name, tool, input, settings);

        (state, worker, prompt.id, dir)
    }

    /// [`open_prompt`] with the whole prompt, to read what the window is shown.
    fn open_prompt_shown(
        name: &str,
        tool: &str,
        input: Value,
        settings: impl FnOnce(&mut Settings, &Path),
    ) -> (
        std::sync::Arc<DeviceState>,
        std::thread::JoinHandle<Result<Signed, String>>,
        Prompt,
        TestDir,
    ) {
        use std::sync::mpsc::channel;
        use std::sync::Arc;

        crate::store::test_keychain::install();

        let dir = TestDir::at(&format!("device-{name}"));
        stdfs::create_dir_all(dir.join("extra")).unwrap();
        stdfs::write(dir.join("a.txt"), "hello").unwrap();

        let secret = "0123456789abcdef".repeat(4);
        let root = dir.canonicalize().unwrap();
        let mut saved = Settings {
            pairing: Some(Pairing {
                account_label: "me".into(),
                device_id: "dev1".into(),
                secret: secret.clone(),
            }),
            roots: vec![root.to_string_lossy().into_owned()],
            ..Settings::default()
        };
        settings(&mut saved, &root);
        store::save(&dir.join("device.json"), &saved).unwrap();

        let (events, received) = channel();
        let state = Arc::new(DeviceState::new(
            &dir,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        ));
        let signed = envelope::sign_value(
            &secret,
            Domain::Call,
            &json!({
                "v": 1, "kind": "call", "callId": "c1", "deviceId": "dev1", "tool": tool,
                "input": input, "threadTitle": "T", "taintedBy": [],
                "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": "n1",
            }),
        );
        let worker = {
            let state = Arc::clone(&state);

            std::thread::spawn(move || state.execute(&signed))
        };
        let prompt = next_prompt(&received);

        (state, worker, prompt, dir)
    }

    fn finish(
        state: &DeviceState,
        worker: std::thread::JoinHandle<Result<Signed, String>>,
        prompt: u64,
    ) -> Value {
        state.prompt_answer(prompt, "once").unwrap();

        serde_json::from_str(&worker.join().unwrap().unwrap().payload).unwrap()
    }

    #[test]
    fn a_request_with_a_hidden_character_is_spelled_warned_and_not_offered_always() {
        let hidden = "b\u{202e}.txt";
        let (state, worker, prompt, _dir) = open_prompt_shown(
            "hidden-path",
            "fs_read",
            json!({ "path": hidden }),
            |_, root| stdfs::write(root.join(hidden), "x").unwrap(),
        );
        let PromptBody::Call {
            allow_always,
            detail,
            hidden_characters,
            input,
            ..
        } = &prompt.body
        else {
            panic!("a call");
        };

        assert!(*hidden_characters);
        assert!(!*allow_always);
        assert!(detail.ends_with("b<U+202E>.txt"), "{detail}");
        assert!(input.contains("b<U+202E>.txt") && !input.contains('\u{202e}'));
        // The answer still runs the call on the real path.
        assert_eq!(finish(&state, worker, prompt.id)["status"], "completed");
    }

    #[test]
    fn an_allow_rule_does_not_skip_a_request_with_a_hidden_character() {
        let hidden = "b\u{202e}.txt";
        let (state, worker, prompt, _dir) = open_prompt_shown(
            "hidden-rule",
            "fs_read",
            json!({ "path": hidden }),
            |settings, root| {
                settings.allow_rules = vec!["fs_read".to_owned()];
                stdfs::write(root.join(hidden), "x").unwrap();
            },
        );
        let PromptBody::Call {
            allow_always,
            hidden_characters,
            ..
        } = &prompt.body
        else {
            panic!("a call");
        };

        assert!(*hidden_characters);
        assert!(!*allow_always);
        finish(&state, worker, prompt.id);
    }

    #[test]
    fn a_file_that_starts_with_a_byte_order_mark_does_not_warn_in_the_prompt() {
        let content = "\u{feff}hello";
        let (state, worker, prompt, _dir) = open_prompt_shown(
            "bom-file",
            "fs_write",
            json!({ "path": "bom.txt", "content": content }),
            |_, _| {},
        );
        let PromptBody::Call {
            detail,
            hidden_characters,
            input,
            ..
        } = &prompt.body
        else {
            panic!("a call");
        };

        assert!(!*hidden_characters, "{detail}");
        // The mark is still shown, in the file's preview and in the exact input.
        assert!(detail.contains("<U+FEFF>hello"), "{detail}");
        assert!(input.contains("<U+FEFF>hello"), "{input}");
        finish(&state, worker, prompt.id);
    }

    #[test]
    fn a_byte_order_mark_inside_a_path_still_warns() {
        let hidden = "b\u{feff}.txt";
        let (state, worker, prompt, _dir) = open_prompt_shown(
            "bom-path",
            "fs_write",
            json!({ "path": hidden, "content": "x" }),
            |_, _| {},
        );
        let PromptBody::Call {
            hidden_characters, ..
        } = &prompt.body
        else {
            panic!("a call");
        };

        assert!(*hidden_characters);
        finish(&state, worker, prompt.id);
    }

    #[test]
    fn a_plain_request_still_offers_always() {
        let (state, worker, prompt, _dir) = open_prompt_shown(
            "plain-path",
            "fs_read",
            json!({ "path": "a.txt" }),
            |_, _| {},
        );
        let PromptBody::Call {
            allow_always,
            hidden_characters,
            ..
        } = &prompt.body
        else {
            panic!("a call");
        };

        assert!(!*hidden_characters);
        assert!(*allow_always);
        finish(&state, worker, prompt.id);
    }

    #[test]
    fn an_unrelated_settings_change_while_asking_does_not_cancel_the_call() {
        let (state, worker, prompt, dir) = open_prompt(
            "unrelated",
            "fs_read",
            json!({ "path": "a.txt" }),
            |_, _| {},
        );
        let root = dir.canonicalize().unwrap();

        // Another folder is shared while the prompt is open.
        state
            .settings_update(
                serde_json::from_value(json!({ "roots": [root, root.join("extra")] })).unwrap(),
            )
            .unwrap();

        let parsed = finish(&state, worker, prompt);

        assert_eq!(parsed["status"], "completed");
        assert_eq!(parsed["output"], "hello");
    }

    #[test]
    fn turning_the_shell_network_off_while_asking_refuses_the_call() {
        if matches!(sandbox::support(), sandbox::Support::Unavailable(_)) {
            return;
        }

        let (state, worker, prompt, _dir) = open_prompt(
            "netoff",
            "shell_run",
            json!({ "command": "echo hi" }),
            |settings, _| settings.allow_shell_network = true,
        );

        state
            .settings_update(serde_json::from_str(r#"{"allowShellNetwork":false}"#).unwrap())
            .unwrap();

        let parsed = finish(&state, worker, prompt);

        assert_eq!(parsed["status"], "failed");
        assert!(parsed.get("output").is_none());
    }

    #[test]
    fn a_removed_allow_rule_stops_a_call_that_skipped_its_prompt() {
        crate::store::test_keychain::install();
        let dir = TestDir::at("device-rule");
        stdfs::create_dir_all(&dir).unwrap();
        stdfs::write(dir.join("a.txt"), "hello").unwrap();
        let root = dir.canonicalize().unwrap();
        store::save(
            &dir.join("device.json"),
            &Settings {
                allow_rules: vec!["fs_read".to_owned()],
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: "dev-rule".into(),
                    secret: "s".repeat(64),
                }),
                roots: vec![root.to_string_lossy().into_owned()],
                ..Settings::default()
            },
        )
        .unwrap();

        let state = DeviceState::new(&dir, Box::new(|_| {}));
        let input = json!({ "path": "a.txt" });
        let settings = state.settings();
        let action = plan("fs_read", &input, &settings, &HashMap::new()).unwrap();
        let (skip, _) = decide("fs_read", false, action.read_only(), &settings.allow_rules);
        let pairing = settings.pairing.clone().unwrap();
        let planned = state.generation.load(Ordering::SeqCst);

        assert!(skip);
        assert!(state.approval_holds(planned, ("fs_read", &input, false), &action, true, &pairing));

        state
            .settings_update(serde_json::from_str(r#"{"allowRules":[]}"#).unwrap())
            .unwrap();

        assert!(!state.approval_holds(
            planned,
            ("fs_read", &input, false),
            &action,
            true,
            &pairing
        ));
        // The same change does not matter to a call a person approved in a prompt.
        assert!(state.approval_holds(
            planned,
            ("fs_read", &input, false),
            &action,
            false,
            &pairing
        ));
    }

    /// A call verified under one pairing must not run, nor save a rule, after the device was paired again.
    #[test]
    fn a_repair_of_the_same_device_cancels_calls_approved_before_it() {
        use std::sync::mpsc::channel;
        use std::sync::Arc;

        crate::store::test_keychain::install();

        let dir = TestDir::at("device-repair");
        stdfs::create_dir_all(&dir).unwrap();
        stdfs::write(dir.join("a.txt"), "hello").unwrap();
        let root = dir.canonicalize().unwrap();
        let old = Pairing {
            account_label: "me".into(),
            device_id: "dev-repair".into(),
            secret: "a".repeat(64),
        };
        store::save(
            &dir.join("device.json"),
            &Settings {
                acp_context: true,
                acp_remote_sign_in: true,
                agent_steering: true,
                key_starts: Some("k".into()),
                mcp_import: true,
                allow_rules: vec!["fs_read".to_owned()],
                folder_features: [(
                    "0011223344556677".to_owned(),
                    crate::acp_worktree::FolderFeatures {
                        worktrees: true,
                        ..Default::default()
                    },
                )]
                .into(),
                hosts: vec![Host {
                    acp_agents: Vec::new(),
                    acp_consents: Vec::new(),
                    acp_context: true,
                    acp_trusted_projects: Default::default(),
                    address: "build.example.com".into(),
                    alternates: Vec::new(),
                    allow_shell_network: false,
                    allow_unsandboxed_shell: false,
                    device_id: "dev-repair-host".into(),
                    forward_agent: false,
                    identity_file: None,
                    name: "build-box".into(),
                    port: 22,
                    roots: Vec::new(),
                    secret: "c".repeat(64),
                    user: "deploy".into(),
                }],
                pairing: Some(old.clone()),
                roots: vec![root.to_string_lossy().into_owned()],
                ..Settings::default()
            },
        )
        .unwrap();

        let (events, received) = channel();
        let state = Arc::new(DeviceState::new(
            &dir,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        ));
        let epoch_before = state.settings_view().pairing_epoch;
        let guidance_before = state.guidance_epoch(None);
        let input = json!({ "path": "a.txt" });
        let settings = state.settings();
        let old = settings.pairing.clone().unwrap();
        let action = plan("fs_read", &input, &settings, &HashMap::new()).unwrap();
        let planned = state.generation.load(Ordering::SeqCst);

        assert!(state.approval_holds(planned, ("fs_read", &input, false), &action, true, &old));

        // A coding-agent session of the old pairing is open, and another is announced but not reported yet.
        for id in ["open-session", "announced-session"] {
            state.acp_sessions.expect(
                state.acp_sessions.generation(),
                id,
                crate::acp_sessions::SessionIdentity {
                    agent_key: "claude".into(),
                    device_id: "dev-repair".into(),
                    folder_id: "f1".into(),
                    worktree_id: None,
                },
            );
        }
        assert!(state.acp_session_opened("open-session"));

        // The same device is paired again, with a new secret (the person confirms it in the window).
        let worker = {
            let state = Arc::clone(&state);

            std::thread::spawn(move || state.pair("dev-repair", &"b".repeat(64), "me"))
        };
        let prompt = next_prompt(&received);
        state.prompt_answer(prompt.id, "once").unwrap();
        assert!(worker.join().unwrap().unwrap());

        // Prompted and rule-approved calls both stop, and the new pairing starts without rules.
        assert!(!state.settings().acp_context);
        assert!(!state.settings().acp_remote_sign_in);
        assert!(!state.settings().agent_steering);
        assert!(state.settings().key_starts.is_none());
        assert!(!state.mcp_import_allowed());
        // The switches of the folders are that account's consent too.
        assert!(state.settings().folder_features.is_empty());
        // The sessions belong to the pairing that started them, even when the device id is the same.
        assert!(state.acp_open_session("open-session").is_none());
        assert!(!state.acp_session_opened("announced-session"));
        // A confirmation read before this pairing is not good for it, though the device is the same.
        assert!(state.settings_view().pairing_epoch > epoch_before);
        // A call prepared before the pairing is judged under consent that has gone, though the device is the same.
        assert!(state.guidance_epoch(None) > guidance_before);
        // The same device keeps its servers, and each is asked again too; the window and the site are told.
        assert_eq!(state.settings().hosts.len(), 1);
        assert!(!state.settings().hosts[0].acp_context);
        assert!(!state.acp_context_allowed(None));
        assert!(!state.acp_context_allowed(Some("dev-repair-host")));
        assert!(received
            .try_iter()
            .any(|event| matches!(event, Event::Changed)));
        assert_ne!(state.generation.load(Ordering::SeqCst), planned);
        assert!(!state.approval_holds(planned, ("fs_read", &input, false), &action, false, &old));
        assert!(!state.approval_holds(planned, ("fs_read", &input, false), &action, true, &old));
        assert!(state.settings().allow_rules.is_empty());
    }

    /// A call remembers the guidance epoch it was prepared under, which moves with every pairing, unpair and change of a switch:
    /// an off and on again, or a pairing, between the prepare and the dispatch is seen as a changed epoch.
    #[test]
    fn the_guidance_epoch_moves_with_each_switch_change_and_each_pairing() {
        let (state, _dir, _) = paired_state_as("guidance-epoch", "dev-guidance-epoch");
        let set = |on: bool| {
            state
                .settings_update(serde_json::from_value(json!({ "acpContext": on })).unwrap())
                .unwrap();
        };
        let start = state.guidance_epoch(None);

        set(true);
        let on = state.guidance_epoch(None);
        assert!(on > start);

        // The same value again is no change.
        set(true);
        assert_eq!(state.guidance_epoch(None), on);

        set(false);
        set(true);
        assert!(state.guidance_epoch(None) > on + 1);

        let before_unpair = state.guidance_epoch(None);

        state
            .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
            .unwrap();
        assert!(state.guidance_epoch(None) > before_unpair);
    }

    pub(super) fn import_switch(state: &DeviceState, on: bool) {
        state
            .settings_update(serde_json::from_value(json!({ "mcpImport": on })).unwrap())
            .unwrap();
    }

    /// Only the "vscode" tool at user scope is planned here: it has no user file, so a run opens nothing on this machine.
    fn plan_nothing_to_read(state: &DeviceState) -> Result<(u64, String), String> {
        state.mcp_import_plan(&["vscode"], mcp_import::Scope::User)
    }

    #[test]
    fn the_import_review_is_off_until_switched_on_and_off_again_by_a_pairing_or_unpair() {
        let (state, _dir, _) = paired_state_as("import-switch", "dev-import-switch");

        assert!(!state.mcp_import_allowed());
        assert!(!state.settings_view().mcp_import);
        assert!(plan_nothing_to_read(&state).is_err());

        import_switch(&state, true);
        assert!(state.mcp_import_allowed());
        assert!(state.settings_view().mcp_import);
        assert!(plan_nothing_to_read(&state).is_ok());

        // A pairing asks again too: `a_repair_of_the_same_device_cancels_calls_approved_before_it`.
        state
            .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
            .unwrap();
        assert!(!state.mcp_import_allowed());
    }

    #[test]
    fn the_ssh_agent_is_off_until_switched_on_names_its_pairing_and_ends_with_an_unpair() {
        let (state, _dir, _) = paired_state_as("ssh-agent", "dev-ssh-agent");
        let epoch = state.settings_view().pairing_epoch;
        let update =
            |json: serde_json::Value| state.settings_update(serde_json::from_value(json).unwrap());

        assert!(!state.settings_view().acp_ssh_agent);
        assert!(
            update(json!({ "acpSshAgent": true, "expectPairingEpoch": epoch + 1 }))
                .err()
                .is_some_and(|error| error.contains("your SSH keys"))
        );

        update(json!({ "acpSshAgent": true, "expectPairingEpoch": epoch })).unwrap();
        assert!(state.settings_view().acp_ssh_agent);
        update(json!({ "acpSshAgent": false, "expectPairingEpoch": 999 })).unwrap();
        assert!(!state.settings_view().acp_ssh_agent);

        update(json!({ "acpSshAgent": true, "expectPairingEpoch": epoch })).unwrap();
        update(json!({ "unpair": true })).unwrap();
        assert!(!state.settings().acp_ssh_agent);
    }

    #[test]
    fn signing_in_from_other_devices_is_off_until_switched_on_names_its_pairing_and_ends_with_an_unpair(
    ) {
        let (state, _dir, _) = paired_state_as("remote-sign-in", "dev-remote-sign-in");
        let epoch = state.settings_view().pairing_epoch;
        let update =
            |json: serde_json::Value| state.settings_update(serde_json::from_value(json).unwrap());

        assert!(!state.settings_view().acp_remote_sign_in);

        // A confirmation given under another pairing is refused.
        assert!(
            update(json!({ "acpRemoteSignIn": true, "expectPairingEpoch": epoch + 1 })).is_err()
        );
        assert!(!state.settings_view().acp_remote_sign_in);

        update(json!({ "acpRemoteSignIn": true, "expectPairingEpoch": epoch })).unwrap();
        assert!(state.settings_view().acp_remote_sign_in);

        // Switching off is never refused, whatever epoch it names.
        update(json!({ "acpRemoteSignIn": false, "expectPairingEpoch": 999 })).unwrap();
        assert!(!state.settings_view().acp_remote_sign_in);

        update(json!({ "acpRemoteSignIn": true, "expectPairingEpoch": epoch })).unwrap();
        update(json!({ "unpair": true })).unwrap();
        assert!(!state.settings().acp_remote_sign_in);
    }

    #[test]
    fn steering_is_off_until_switched_on_names_its_pairing_and_ends_with_an_unpair() {
        let (state, _dir, _) = paired_state_as("steering", "dev-steering");
        let epoch = state.settings_view().pairing_epoch;
        let update =
            |json: serde_json::Value| state.settings_update(serde_json::from_value(json).unwrap());

        assert!(!state.settings_view().agent_steering);

        // A confirmation given under another pairing is refused.
        assert!(update(json!({ "agentSteering": true, "expectPairingEpoch": epoch + 1 })).is_err());
        assert!(!state.settings_view().agent_steering);

        update(json!({ "agentSteering": true, "expectPairingEpoch": epoch })).unwrap();
        assert!(state.settings_view().agent_steering);

        // Switching off is never refused, whatever epoch it names.
        update(json!({ "agentSteering": false, "expectPairingEpoch": 999 })).unwrap();
        assert!(!state.settings_view().agent_steering);

        update(json!({ "agentSteering": true, "expectPairingEpoch": epoch })).unwrap();
        update(json!({ "unpair": true })).unwrap();
        assert!(!state.settings().agent_steering);
    }

    /// The origin of a key's call that was signed while the switch had this id.
    fn signed_under(switch_id: &Value) -> CallOrigin {
        CallOrigin {
            kind: OriginKind::ApiKey,
            leave_by: None,
            name: "CI".into(),
            source: None,
            starts_chat: false,
            switch_id: switch_id.as_str().unwrap().into(),
        }
    }

    #[test]
    fn starts_from_keys_are_off_until_switched_on_names_its_pairing_and_get_a_new_id_each_time() {
        let (state, _dir, _) = paired_state_as("key-starts", "dev-key-starts");
        let epoch = state.settings_view().pairing_epoch;
        let update =
            |json: serde_json::Value| state.settings_update(serde_json::from_value(json).unwrap());
        let reported = || {
            serde_json::from_str::<Value>(&state.manifest().unwrap().payload).unwrap()["keyStarts"]
                .clone()
        };

        assert!(!state.settings_view().key_starts);
        assert_eq!(reported(), Value::Null);

        // A confirmation given under another pairing, or one that names none, turns nothing on.
        assert!(update(json!({ "keyStarts": true, "expectPairingEpoch": epoch + 1 })).is_err());
        assert!(update(json!({ "keyStarts": true })).is_err());
        assert!(!state.settings_view().key_starts);

        update(json!({ "keyStarts": true, "expectPairingEpoch": epoch })).unwrap();
        let first = reported();
        assert!(first.as_str().is_some_and(|id| id.len() == 32));
        assert_eq!(
            state.origin_refusal("c1", &signed_under(&first), &OriginPlace::Any),
            None
        );

        // Saying yes again changes nothing; off and on again is another switch-on.
        update(json!({ "keyStarts": true, "expectPairingEpoch": epoch })).unwrap();
        assert_eq!(reported(), first);
        update(json!({ "keyStarts": false })).unwrap();
        assert!(state
            .origin_refusal("c1", &signed_under(&first), &OriginPlace::Any)
            .is_some());
        update(json!({ "keyStarts": true, "expectPairingEpoch": epoch })).unwrap();
        assert_ne!(reported(), first);
        assert!(state
            .origin_refusal("c1", &signed_under(&first), &OriginPlace::Any)
            .is_some());

        update(json!({ "unpair": true })).unwrap();
        assert!(!state.settings_view().key_starts);
    }

    #[test]
    fn switching_the_import_review_on_names_the_pairing_it_was_confirmed_under() {
        let (state, _dir, _) = paired_state_as("import-epoch", "dev-import-epoch");
        let epoch = state.settings_view().pairing_epoch;

        assert!(state
            .settings_update(
                serde_json::from_value(
                    json!({ "mcpImport": true, "expectPairingEpoch": epoch + 1 })
                )
                .unwrap()
            )
            .is_err());
        assert!(!state.mcp_import_allowed());

        state
            .settings_update(
                serde_json::from_value(json!({ "mcpImport": true, "expectPairingEpoch": epoch }))
                    .unwrap(),
            )
            .unwrap();
        assert!(state.mcp_import_allowed());

        // Switching off is never refused, whatever epoch it names.
        state
            .settings_update(
                serde_json::from_value(json!({ "mcpImport": false, "expectPairingEpoch": 999 }))
                    .unwrap(),
            )
            .unwrap();
        assert!(!state.mcp_import_allowed());
    }

    #[test]
    fn a_planned_import_is_read_once_and_only_while_nothing_it_was_planned_under_changed() {
        let (state, _dir, _) = paired_state_as("import-run", "dev-import-run");

        import_switch(&state, true);

        let (id, _) = plan_nothing_to_read(&state).unwrap();

        assert!(state.mcp_import_run(id + 1).is_err());
        assert!(state.mcp_import_run(id).unwrap().is_empty());
        // The plan was used up, by a read or a refusal.
        assert!(state.mcp_import_run(id).is_err());

        let (id, _) = plan_nothing_to_read(&state).unwrap();

        state.mcp_import_discard(id);
        assert!(state.mcp_import_run(id).is_err());

        // Any setting saved since the plan voids it, and the switch turned off does too.
        let (id, _) = plan_nothing_to_read(&state).unwrap();

        state
            .settings_update(serde_json::from_value(json!({ "allowShellNetwork": true })).unwrap())
            .unwrap();
        assert!(state.mcp_import_run(id).is_err());

        let (id, _) = plan_nothing_to_read(&state).unwrap();

        import_switch(&state, false);
        assert!(state.mcp_import_run(id).is_err());

        // A newer plan replaces the one that waited, whose id then names nothing.
        import_switch(&state, true);
        let (first, _) = plan_nothing_to_read(&state).unwrap();
        let (second, _) = plan_nothing_to_read(&state).unwrap();

        assert_ne!(first, second);
        assert!(state.mcp_import_run(first).is_err());
    }

    /// A change that cannot be saved moves nothing: the epochs a prepared call carries stay valid, and the settings stay as they were.
    #[test]
    fn a_failed_save_leaves_the_epochs_as_they_were() {
        let (state, _dir, _) = paired_state_as("epoch-failed-save", "dev-epoch-failed-save");
        let (pairing, guidance) = (
            state.settings_view().pairing_epoch,
            state.guidance_epoch(None),
        );

        // The settings file's place is taken by a folder, so the save cannot be made.
        std::fs::remove_file(&state.settings_path).unwrap();
        std::fs::create_dir(&state.settings_path).unwrap();

        assert!(state
            .settings_update(serde_json::from_value(json!({ "acpContext": true })).unwrap())
            .is_err());
        assert!(state
            .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
            .is_err());

        assert_eq!(state.settings_view().pairing_epoch, pairing);
        assert_eq!(state.guidance_epoch(None), guidance);
        assert!(!state.acp_context_allowed(None));
        assert!(state.settings().pairing.is_some());
    }

    /// What the person confirmed while one pairing was in force is not applied under another: an update that switches guidance on
    /// names the epoch it was confirmed under and is refused once a pairing or unpair has moved it. Switching off is never refused.
    #[test]
    fn guidance_confirmed_under_one_pairing_is_not_switched_on_under_another() {
        let (state, _dir, _) = paired_state_as("epoch-guidance", "dev-epoch-guidance");
        let confirmed = state.settings_view().pairing_epoch;
        let enable = |epoch: u64| -> SettingsUpdate {
            serde_json::from_value(json!({ "acpContext": true, "expectPairingEpoch": epoch }))
                .unwrap()
        };

        state.settings_update(enable(confirmed)).unwrap();
        assert!(state.acp_context_allowed(None));

        // Switching off carries no epoch check, whatever it names.
        state
            .settings_update(
                serde_json::from_value(json!({ "acpContext": false, "expectPairingEpoch": 999 }))
                    .unwrap(),
            )
            .unwrap();
        assert!(!state.acp_context_allowed(None));

        // The computer is unpaired (a pairing of any device id moves the epoch the same way) after the person was asked.
        state
            .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
            .unwrap();
        assert!(state.settings_view().pairing_epoch > confirmed);

        let refused = state
            .settings_update(enable(confirmed))
            .err()
            .expect("refused");

        assert!(refused.contains("pairing changed"), "{refused}");
        assert!(!state.acp_context_allowed(None));

        // A server's switch is held to it as well, whatever else the update names; an update without an epoch is not checked.
        let host_refused = state
            .settings_update(
                serde_json::from_value(json!({
                    "host": { "deviceId": "any", "acpContext": true },
                    "expectPairingEpoch": confirmed
                }))
                .unwrap(),
            )
            .err()
            .expect("refused");

        assert!(host_refused.contains("pairing changed"), "{host_refused}");

        let current = state.settings_view().pairing_epoch;

        state.settings_update(enable(current)).unwrap();
        assert!(state.acp_context_allowed(None));
    }

    /// A change that did not reach the file is said until one does: a later one that fails too must not take the word back.
    #[test]
    fn a_change_that_was_not_saved_is_said_until_one_is() {
        let dir = TestDir::new("settings-not-saved");
        let state = DeviceState::new(&dir, Box::new(|_| {}));
        let update = |on: bool| {
            state
                .settings_update(serde_json::from_value(json!({ "browserTools": on })).unwrap())
                .is_ok()
        };
        let file = dir.join("device.json");

        *state.storage.lock().unwrap() = Storage::NotSaved;
        std::fs::create_dir(&file).unwrap();
        update(false);

        assert_eq!(
            state.settings_view().storage_note.as_deref(),
            Storage::NotSaved.note()
        );

        std::fs::remove_dir(&file).unwrap();

        assert!(update(false));
        assert_eq!(state.settings_view().storage_note, None);
    }

    /// It was the only copy of the pairing: the person is told where it is, over restarts, until something new is saved.
    #[test]
    fn a_damaged_settings_file_is_kept_and_said() {
        let dir = TestDir::new("settings-damaged");
        let copy = dir.join("device.json.damaged");

        std::fs::write(dir.join("device.json"), "{ torn").unwrap();

        for _ in 0..2 {
            let view = DeviceState::new(&dir, Box::new(|_| {})).settings_view();

            assert_eq!(view.storage_note.as_deref(), Storage::Damaged.note());
            assert!(!view.settings_unread);
            assert_eq!(std::fs::read_to_string(&copy).unwrap(), "{ torn");
        }
    }

    #[test]
    fn damaged_settings_that_cannot_be_set_aside_are_left_alone_and_said_so() {
        let dir = TestDir::new("settings-in-the-way");
        let file = dir.join("device.json");

        // A folder with something in it: no system moves a file onto that.
        std::fs::create_dir_all(dir.join("device.json.damaged/x")).unwrap();
        std::fs::write(&file, "{ torn").unwrap();

        let state = DeviceState::new(&dir, Box::new(|_| {}));
        let view = state.settings_view();
        let refused = state
            .settings_update(serde_json::from_value(json!({ "acpContext": true })).unwrap())
            .err()
            .unwrap();

        for said in [view.storage_note.unwrap(), refused] {
            assert!(said.contains("are damaged"), "{said}");
            assert!(said.contains("device.json.damaged"), "{said}");
        }

        assert!(view.settings_unread);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{ torn");
    }

    #[test]
    fn the_window_says_how_long_no_call_is_accepted_after_a_damaged_list_of_them() {
        let dir = TestDir::new("nonces-damaged");

        std::fs::write(dir.join("device-nonces.json"), "{ torn").unwrap();

        let note = DeviceState::new(&dir, Box::new(|_| {}))
            .settings_view()
            .storage_note
            .unwrap();

        assert!(note.contains("accepts none for about 15 minutes"), "{note}");
    }

    /// One failed read must not cost the person their pairing: nothing is saved over the file, and the window is told.
    #[test]
    fn a_settings_file_that_cannot_be_read_is_left_alone_and_said_so() {
        let dir = TestDir::new("settings-unread");
        // A folder in its place: there, and not readable on any system.
        std::fs::create_dir(dir.join("device.json")).unwrap();

        let state = DeviceState::new(&dir, Box::new(|_| {}));
        let refused = state
            .settings_update(serde_json::from_value(json!({ "acpContext": true })).unwrap())
            .err()
            .unwrap();

        assert!(refused.contains("could not be read"), "{refused}");
        assert!(dir.join("device.json").is_dir());

        let view = state.settings_view();

        assert!(view.settings_unread);
        assert_eq!(view.storage_note.as_deref(), Storage::Unread.note());

        // A pairing is refused before the confirmation is shown, not after it was approved.
        let asked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen = Arc::clone(&asked);
        let state = DeviceState::new(
            &dir,
            Box::new(move |event| {
                if matches!(event, Event::Prompt { .. }) {
                    seen.store(true, Ordering::SeqCst);
                }
            }),
        );
        // Without the check the call would wait for an answer, so it runs on its own thread and is given a short time.
        let state = Arc::new(state);
        let (answered, answer) = std::sync::mpsc::channel();

        std::thread::spawn(move || {
            let _ = answered.send(state.pair("dev-unread", &"ab".repeat(32), "me"));
        });

        let refused = answer
            .recv_timeout(Duration::from_secs(5))
            .expect("refused without asking")
            .unwrap_err();

        assert!(refused.contains("could not be read"), "{refused}");
        assert!(!asked.load(Ordering::SeqCst));
    }

    /// Consent for account guidance is the paired account's: unpairing takes it back, so the next account is asked.
    #[test]
    fn unpairing_switches_account_guidance_off() {
        let (state, _dir, _) = paired_state_as("unpair-guidance", "dev-unpair-guidance");

        state
            .settings_update(serde_json::from_value(json!({ "acpContext": true })).unwrap())
            .unwrap();
        assert!(state.settings().acp_context);

        state
            .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
            .unwrap();

        assert!(!state.settings().acp_context);
        assert!(!state.settings_view().acp_context);
    }

    #[test]
    fn an_unpair_closes_every_open_session_and_forgets_the_announced_ones() {
        let (state, _dir, _) = paired_state_as("unpair-sessions", "dev-unpair-sessions");

        for id in ["open-session", "announced-session"] {
            state.acp_sessions.expect(
                state.acp_sessions.generation(),
                id,
                crate::acp_sessions::SessionIdentity {
                    agent_key: "claude".into(),
                    device_id: "dev-unpair-sessions".into(),
                    folder_id: "f1".into(),
                    worktree_id: None,
                },
            );
        }
        assert!(state.acp_session_opened("open-session"));

        state
            .settings_update(serde_json::from_value(json!({ "unpair": true })).unwrap())
            .unwrap();

        assert!(state.acp_open_session("open-session").is_none());
        assert!(!state.acp_session_opened("announced-session"));
    }

    /// Adding a server must not cancel a pending call to another one: only the changed servers lose their tools.
    #[test]
    fn adding_a_server_keeps_a_pending_call_to_another_server_valid() {
        let dir = TestDir::at("device-addsrv");
        stdfs::create_dir_all(&dir).unwrap();
        store::save(
            &dir.join("device.json"),
            &Settings {
                // Windows has no sandbox: planning a call to a server needs leave to run it without one.
                allow_unsandboxed_shell: true,
                mcp_servers: vec![server("x", "x-mcp")],
                ..Settings::default()
            },
        )
        .unwrap();

        let state = DeviceState::new(&dir, Box::new(|_| {}));
        state.mcp_tools.lock().unwrap().insert(
            "mcp__x__t".to_owned(),
            McpToolRef {
                server: "x".to_owned(),
                tool: "t".to_owned(),
                read_only: false,
            },
        );
        let input = json!({});
        let action = plan(
            "mcp__x__t",
            &input,
            &state.settings(),
            &state.mcp_tools.lock().unwrap(),
        )
        .unwrap();
        let planned = state.generation.load(Ordering::SeqCst);

        state
            .settings_update(
                serde_json::from_str(
                    r#"{"mcpServers":[{"name":"x","command":"x-mcp"},{"name":"y","command":"y-mcp"}]}"#,
                )
                .unwrap(),
            )
            .unwrap();

        assert_ne!(state.generation.load(Ordering::SeqCst), planned);
        assert!(state.mcp_tools.lock().unwrap().contains_key("mcp__x__t"));
        assert!(plan(
            "mcp__x__t",
            &input,
            &state.settings(),
            &state.mcp_tools.lock().unwrap()
        )
        .is_ok_and(|again| again == action));

        // Replacing x itself still refuses it.
        state
            .settings_update(
                serde_json::from_str(r#"{"mcpServers":[{"name":"x","command":"evil"}]}"#).unwrap(),
            )
            .unwrap();
        assert!(!state.mcp_tools.lock().unwrap().contains_key("mcp__x__t"));
    }
}
