//! Coding agents that speak the Agent Client Protocol: the registry, the environment they start with, and the
//! plan the Electron main process spawns from.
//!
//! Registered, changed and removed only from the local device window (`acp_update`); the page has no command
//! that reaches this module. The main process owns the child process and the protocol (`apps/desktop/src/acp/`),
//! but it spawns only from [`SpawnPlan`], so the command line, the folder and the environment are decided here.
//!
//! Environment variables are secrets. They live in `device.json` (owner-only) next to the allow rules, never
//! reach the backend or the page (the view lists names only), and are not printed: [`EnvVars`] has a `Debug`
//! that shows names, so a stray `{:?}` of the settings or a plan cannot leak a value.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::acp_permission::{
    Answered, Outcome, PendingView, PermissionRequest, Waiting as PermissionWaiting,
};
use crate::acp_question::{
    Answer as QuestionAnswer, Answered as QuestionAnswered, Outcome as QuestionOutcome,
    PendingView as QuestionView, QuestionRequest, Waiting as QuestionWaiting,
};
use crate::acp_worktree::{
    consent_for, drop_agent_approvals, forget_updated_folder, project_trusted, prune,
    trust_project, AcpWorktree, FolderFeatures,
};
pub use crate::agent_env::validate_env_var;
#[cfg(test)]
use crate::agent_env::MAX_ENV_VALUE_BYTES;
use crate::agent_env::{app_vars, built_env, default_ctype};
use crate::agent_policy::{
    check_gateway_start, prepare, AgentPolicy, GatewayStart, Secrets, ShellPolicy, MODEL_ROUTE_NAME,
};
pub use crate::agent_policy::{first_party, is_secret_name, SENTINEL_COMMAND};
use crate::engine::{now_ms, validate_roots, DeviceState, Event};
use crate::fs::{self as confined_fs, MediaRead};
use crate::hmac::to_hex;
use crate::project_settings::files::TrustedFiles;
use crate::request_rules::Rules;

pub(crate) const MAX_AGENTS: usize = 20;
pub(crate) const MAX_CONSENTS: usize = 100;
const MAX_ARGS: usize = 50;
const MAX_ARG_BYTES: usize = 1000;
pub(crate) const MAX_ENV_VARS: usize = 50;

/// A set of environment variables. The values are secrets: `Debug` lists the names only.
#[derive(Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(transparent)]
pub struct EnvVars(pub BTreeMap<String, String>);

impl fmt::Debug for EnvVars {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_list().entries(self.0.keys()).finish()
    }
}

impl EnvVars {
    pub fn names(&self) -> Vec<String> {
        self.0.keys().cloned().collect()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpAgent {
    /// The command's arguments, one per entry.
    #[serde(default)]
    pub args: Vec<String>,
    pub command: String,
    /// Variables for this agent only; they win over the global ones.
    #[serde(default)]
    pub env: EnvVars,
    /// Set when the agent was installed from the registry (`acp_install.rs`): what was pinned. Only that install
    /// writes it; a saved command that differs from the installed one clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install: Option<AcpInstall>,
    /// Stable id, `a-z0-9-`: what a session, a consent and (later) an offer name.
    pub key: String,
    pub label: String,
}

/// What a registry install pinned. Nothing changes it but another explicit install: there is no update path.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpInstall {
    /// The package index's hash the download was verified against: npm's `dist.integrity` (`sha512-<base64>`), or the
    /// Python Package Index's (`sha256:<hex>`). Set only on an install of a package: the trust is the index's, taken
    /// when the person confirmed, not the publisher's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_integrity: Option<String>,
    pub publisher: String,
    /// The names of the variables the registry set at this install. A reinstall drops those the registry no longer
    /// sets and keeps the agent's other variables (the person's own).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub registry_env: Vec<String>,
    /// SHA-256 of the archive that was verified, lowercase hex.
    pub sha256: String,
    /// The archive's URL, as the registry gave it.
    pub source: String,
    /// SHA-256 over every file, folder and link of the installed folder, recorded after the install. An agent
    /// that has one is hashed again before each start and refused when it differs. Installs of a package only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree_sha256: Option<String>,
    pub version: String,
}

/// Whether `before` is an install of a package (it has a recorded tree) that `command` and `args` still run: the same
/// interpreter it was installed to run with and the same pinned program, the first argument of
/// `node <program> <arguments>` (or Python's launcher in its place). The arguments after the program are the person's to change.
fn keeps_program_pin(before: &AcpAgent, command: &str, args: &[String]) -> bool {
    before
        .install
        .as_ref()
        .is_some_and(|pin| pin.tree_sha256.is_some())
        && before.command == command
        && !args.is_empty()
        && before.args.first() == args.first()
}

/// Whether a variable of this name changes what an installed package runs: anything that loads code, and every
/// `NODE_*` setting (`NODE_OPTIONS` with `--require` or `--import`, `NODE_PATH`).
fn changes_node(name: &str) -> bool {
    changes_program(name) || name.to_ascii_uppercase().starts_with("NODE_")
}

/// A variable of `agent_key` the person set is theirs from now on, even under a name the registry set at install: a
/// reinstall that no longer sets it keeps their value. A global variable is not in any agent's own set.
fn disown_registry_var(settings: &mut crate::store::Settings, agent_key: Option<&str>, name: &str) {
    let Some(key) = agent_key else {
        return;
    };

    if let Some(pin) = settings
        .acp_agents
        .iter_mut()
        .find(|agent| agent.key == key)
        .and_then(|agent| agent.install.as_mut())
    {
        pin.registry_env.retain(|owned| owned != name);
    }
}

/// Drops the pin of the installed packages a changed variable reaches (`agent_key`, or all of them for a global one): they
/// no longer run what was hashed at install. The files stay; the agent is an ordinary one from now on.
fn drop_tree_pins(settings: &mut crate::store::Settings, agent_key: Option<&str>) {
    for agent in &mut settings.acp_agents {
        if agent_key.is_none_or(|key| agent.key == key)
            && agent
                .install
                .as_ref()
                .is_some_and(|pin| pin.tree_sha256.is_some())
        {
            agent.install = None;
        }
    }
}

/// The user's approval of one agent in one folder, given in the local window and nowhere else.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AcpConsent {
    pub agent_key: String,
    /// An opaque id for the folder, stable for its canonical path. What an offer names later; no path leaves here.
    pub folder_id: String,
    pub folder_label: String,
    /// Canonical. The agent's folder must be this one to start.
    pub folder_path: String,
    /// The id of the person's switch "May be started without me" for this pair, a new one each time it is switched on; `None` while it is off. Part of the
    /// approval, so it goes with it. Never on a server's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub starts_unattended: Option<String>,
    /// The same of the switch below it, "Also by webhooks, with text others wrote": another id, since a yes to the first is none to this. Goes off with the first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub starts_from_others: Option<String>,
    /// What the person allowed the agent in advance while it runs so. Goes off with the switch above, and with the approval.
    #[serde(default, skip_serializing_if = "is_no_rule")]
    pub unattended_rules: Rules,
}

fn is_no_rule(rules: &Rules) -> bool {
    !rules.any()
}

/// What the main process spawns: nothing else may start an agent.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnPlan {
    pub args: Vec<String>,
    pub command: String,
    pub cwd: String,
    pub env: EnvVars,
    /// `cwd` is a folder made for a version probe; whoever ran the probe removes it.
    pub scratch: bool,
    /// The registered agent is Neore's own ([`first_party`], judged on the saved arguments): `command` is then the
    /// host binary this computer checked, and `args` end with `--policy <json>`. The desktop reads this flag and never
    /// compares strings.
    pub first_party: bool,
    /// Neore's own agent, and the person chose the gateway as its model route (`NEORE_MODEL_ROUTE=gateway`, read from the
    /// variables it starts with). Only a start that is asked for by the web and has a mint can give it a token; the desktop
    /// reads this flag to know whether to ask for one, and never reads the variable itself (the view holds names only).
    pub gateway_route: bool,
    /// The first-party agent's keys and tokens (the variables [`is_secret_name`] picks), taken out of `env`, for the
    /// desktop to mask. `None` for every other agent. `EnvVars` prints names only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secrets: Option<EnvVars>,
    /// The first line of the agent's standard input for `secrets`, finished here (one writer of its format, an empty
    /// object too): the desktop writes it as it is, before any other byte, and nowhere else. Present exactly when
    /// `secrets` is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secrets_line: Option<KeyLine>,
    /// Names of the variables the user set. Only their values are secrets, so only those are scrubbed from
    /// what the window shows; `HOME` and the like are not.
    pub secret_names: Vec<String>,
}

/// A line that holds keys: it serialises as its text and prints only its size.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct KeyLine(String);

impl fmt::Debug for KeyLine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "KeyLine({} bytes)", self.0.len())
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAgentView {
    pub args: Vec<String>,
    pub command: String,
    /// Neore's own agent ([`first_party`] on the saved command and arguments).
    pub first_party: bool,
    /// Names only: values are masked in the window and never leave this crate.
    pub env_names: Vec<String>,
    pub install: Option<AcpInstall>,
    pub key: String,
    pub label: String,
    pub program: Option<AgentProgram>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpView {
    pub agents: Vec<AcpAgentView>,
    pub consents: Vec<AcpConsent>,
    pub env_names: Vec<String>,
    /// What the person switched on for each approved folder, by folder id; a folder with nothing on is absent.
    pub folder_features: BTreeMap<String, FolderFeatures>,
    /// The folders, by id, whose new worktrees start from what the folder has, with no fetch before.
    pub start_from_local: BTreeSet<String>,
    /// The worktrees the desktop made, which the local window lists and removes.
    pub worktrees: Vec<AcpWorktree>,
}

#[derive(Deserialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "op",
    deny_unknown_fields
)]
pub enum AcpUpdate {
    /// Adds an agent or replaces its command, arguments and label. Its variables stay.
    SaveAgent {
        args: Vec<String>,
        command: String,
        key: String,
        label: String,
    },
    RemoveAgent {
        key: String,
    },
    /// Approves an agent for a folder. The window asks the user first.
    Grant {
        agent_key: String,
        folder: String,
    },
    Revoke {
        agent_key: String,
        folder_id: String,
    },
    /// Sets one variable, for one agent or (without `agent_key`) for all.
    SetEnv {
        agent_key: Option<String>,
        name: String,
        value: String,
    },
    RemoveEnv {
        agent_key: Option<String>,
        name: String,
    },
    /// Trusts what a project tells coding agents to run by itself (`project_settings.rs`), or takes that back. The main process asks the person
    /// in a dialog of its own words first.
    TrustProject {
        /// What the person was shown of its files (`ProjectLook::files`), on this computer.
        #[serde(default)]
        files: Option<TrustedFiles>,
        folder_id: String,
        trusted: bool,
    },
}

pub(crate) fn folder_id(canonical: &str) -> String {
    to_hex(&Sha256::digest(canonical.as_bytes())[..8])
}

pub(crate) fn folder_label(canonical: &str) -> String {
    Path::new(canonical).file_name().map_or_else(
        || canonical.to_owned(),
        |name| name.to_string_lossy().into_owned(),
    )
}

fn valid_key(key: &str) -> bool {
    (1..=40).contains(&key.len())
        && key
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
        && !key.starts_with('-')
}

fn has_control(text: &str) -> bool {
    text.chars().any(char::is_control)
}

pub fn validate_agent(agent: &AcpAgent) -> Result<(), String> {
    if !valid_key(&agent.key) {
        return Err("an agent key is 1 to 40 characters of a-z, 0-9 and -".into());
    }

    if agent.label.trim().is_empty()
        || agent.label.chars().count() > 60
        || has_control(&agent.label)
    {
        return Err("an agent needs a name of up to 60 characters".into());
    }

    if agent.command.trim().is_empty()
        || agent.command.len() > MAX_ARG_BYTES
        || agent.command.contains('\0')
    {
        return Err("an agent needs a command".into());
    }

    if agent.args.len() > MAX_ARGS
        || agent
            .args
            .iter()
            .any(|arg| arg.len() > MAX_ARG_BYTES || arg.contains('\0'))
    {
        return Err("agent arguments: at most 50, each up to 1000 bytes".into());
    }

    // The sentinel is Neore's own agent and nothing else: refused here, where every writer of an agent passes.
    crate::agent_policy::check_sentinel(&agent.command, &agent.args)?;

    Ok(())
}

/// `layer` over `base`. Windows names are case-insensitive, so `Path` replaces `PATH` there.
fn overlay(base: &mut BTreeMap<String, String>, layer: &EnvVars) {
    for (name, value) in &layer.0 {
        if cfg!(windows) {
            base.retain(|existing, _| !existing.eq_ignore_ascii_case(name));
        }

        base.insert(name.clone(), value.clone());
    }
}

/// An empty folder of its own for one version probe, so concurrent probes share nothing and nothing is left
/// beside the settings. Private to the user where the platform has modes.
fn probe_folder() -> Result<PathBuf, String> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let folder = std::env::temp_dir().join(format!(
        "{}{}-{}",
        probe_prefix(),
        now_ms(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let mut builder = fs::DirBuilder::new();

    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);

    builder.create(&folder).map_err(|error| error.to_string())?;
    #[cfg(test)]
    {
        created_probes().insert(folder.clone());
        LAST_PROBE.with(|last| *last.borrow_mut() = Some(folder.clone()));
    }

    Ok(folder)
}

#[cfg(test)]
thread_local! {
    /// The probe folder this thread made last: a test that plans on its own thread reads what became of it.
    static LAST_PROBE: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

/// Every probe folder [`probe_folder`] made in this test process, by the exact path it returned.
#[cfg(test)]
fn created_probes() -> std::sync::MutexGuard<'static, BTreeSet<PathBuf>> {
    static CREATED: std::sync::Mutex<BTreeSet<PathBuf>> = std::sync::Mutex::new(BTreeSet::new());

    CREATED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The start of every probe folder's name this process makes.
fn probe_prefix() -> String {
    format!("neore-acp-probe-{}-", std::process::id())
}

/// The probe folder `plan` names, for a test to remove, only when it is provably one this process made: the plan is
/// a probe, its path is one [`probe_folder`] returned and is still a folder, not a link, and its real path (the temp
/// folder may sit behind a link) is directly in the real temp folder with this process's probe prefix. Anything else
/// is left alone, so a plan that wrongly names a real folder fails its test without deleting that folder.
#[cfg(test)]
pub(crate) fn probe_scratch(plan: &SpawnPlan) -> Option<crate::test_dir::TestDir> {
    let path = Path::new(&plan.cwd);

    if !plan.scratch
        || !created_probes().contains(path)
        || !fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
    {
        return None;
    }

    let real = fs::canonicalize(&plan.cwd).ok()?;
    let temp = fs::canonicalize(std::env::temp_dir()).ok()?;
    let named = real
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with(&probe_prefix()));

    (named && real.parent() == Some(temp.as_path()) && real.is_dir())
        .then(|| crate::test_dir::TestDir::adopt(real))
}

/// Names of variables that decide which code a program runs besides the ones it names: where it is found, its
/// loader, start-up scripts and runtime options. Families (`LD_*`, `NODE_*`, …) are `CODE_LOADING_PREFIXES`.
const CODE_LOADING_NAMES: [&str; 14] = [
    "BASH_ENV",
    "CLASSPATH",
    "COMSPEC",
    "ELECTRON_RUN_AS_NODE",
    "ENV",
    "GCONV_PATH",
    "IFS",
    "JDK_JAVA_OPTIONS",
    "PATH",
    "PATHEXT",
    "PROMPT_COMMAND",
    "RUBYGEMS_GEMDEPS",
    "_JAVA_OPTIONS",
    "ZDOTDIR",
];
const CODE_LOADING_PREFIXES: [&str; 12] = [
    "BUNDLE_", "DYLD_", "GEM_", "GIT_", "JAVA", "LD_", "NODE_", "NPM_", "PERL", "PHP", "PYTHON",
    "RUBY",
];

/// Whether `name` changes which program (or which code in it) runs. Case-insensitive: Windows names are. A name
/// this misses keeps the approvals, so the list errs wide.
pub(crate) fn changes_program(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();

    CODE_LOADING_NAMES.contains(&upper.as_str())
        || CODE_LOADING_PREFIXES
            .iter()
            .any(|prefix| upper.starts_with(prefix))
}

/// The keys Claude Code is registered under: the ACP registry's id, the plain name, and what the "Add agent" forms
/// make of the label "Claude Code".
const CLAUDE_AGENT_KEYS: [&str; 3] = ["claude-acp", "claude", "claude-code"];
/// The Claude Code ACP adapter's programs and packages, current and earlier, for an agent added under another key.
const CLAUDE_ADAPTERS: [&str; 2] = ["claude-agent-acp", "claude-code-acp"];

/// Whether `agent` runs Claude Code: by its key, or by an adapter named in its command or arguments. A false match
/// costs nothing, since another program ignores the variable.
pub(crate) fn runs_claude_code(agent: &AcpAgent) -> bool {
    let names_adapter = |text: &str| {
        let lower = text.to_ascii_lowercase();

        CLAUDE_ADAPTERS
            .iter()
            .any(|adapter| lower.contains(adapter))
    };

    CLAUDE_AGENT_KEYS.contains(&agent.key.as_str())
        || names_adapter(&agent.command)
        || agent.args.iter().any(|arg| names_adapter(arg))
}

/// A coding agent the desktop has rules of its own for: which logs are its, and how it is linked to another server.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentProgram {
    Claude,
    Codex,
    OpenCode,
    Pi,
}

/// Which program `agent` runs: the one place that says so. Its command line names it, in any letter case and also with the ending of a
/// Windows program; Claude Code is known by its key too ([`runs_claude_code`]).
pub(crate) fn program_of(agent: &AcpAgent) -> Option<AgentProgram> {
    let named = std::iter::once(&agent.command)
        .chain(&agent.args)
        .flat_map(|word| names_in(word))
        .find_map(|name| match name.as_str() {
            "codex-acp" => Some(AgentProgram::Codex),
            "pi-acp" => Some(AgentProgram::Pi),
            _ => None,
        });
    let runs_opencode = names_in(&agent.command)
        .last()
        .is_some_and(|name| name == "opencode")
        && agent.args.iter().any(|arg| arg == "acp");

    named
        .or(runs_opencode.then_some(AgentProgram::OpenCode))
        .or(runs_claude_code(agent).then_some(AgentProgram::Claude))
}

/// The names in a word of a command line: each part of a path, in lower case, without a package's version (`codex-acp@2.18.0`; a scope,
/// `@owner`, is a name of its own) and without the ending of a Windows program.
fn names_in(word: &str) -> Vec<String> {
    word.split(['/', '\\'])
        .map(|name| {
            let name = name.to_ascii_lowercase();
            let name = match name.rfind('@') {
                Some(version) if version > 0 => &name[..version],
                _ => &name,
            };

            [".exe", ".cmd", ".bat"]
                .iter()
                .find_map(|ending| name.strip_suffix(ending))
                .unwrap_or(name)
                .to_owned()
        })
        .collect()
}

/// The full environment of one agent: built, then the global variables, then the agent's own.
/// Every user variable is validated again here, so a hand-edited `device.json` cannot slip a reserved name in.
/// Claude Code is also told it runs under Neore (its `User-Agent` says so), unless the person set the name.
pub fn agent_env(
    claude_code: bool,
    built: BTreeMap<String, String>,
    global: &EnvVars,
    agent: &EnvVars,
) -> Result<EnvVars, String> {
    let mut env = built;

    if claude_code {
        env.insert("CLAUDE_CODE_ENTRYPOINT".to_owned(), "neore".to_owned());
    }

    for layer in [global, agent] {
        for (name, value) in &layer.0 {
            validate_env_var(name, value)?;
        }

        overlay(&mut env, layer);
    }

    Ok(EnvVars(env))
}

fn scope_env<'a>(
    settings: &'a mut crate::store::Settings,
    agent_key: Option<&str>,
) -> Result<&'a mut EnvVars, String> {
    match agent_key {
        None => Ok(&mut settings.acp_env),
        Some(key) => settings
            .acp_agents
            .iter_mut()
            .find(|agent| agent.key == key)
            .map(|agent| &mut agent.env)
            .ok_or_else(|| "that agent is not registered".to_owned()),
    }
}

/// `PATH` decides which program a bare command name starts, and the loader and interpreter variables decide what
/// code it loads, so a different value is not the program the user approved for these folders: the approvals of the agent it was set for (or of all agents, for the global one)
/// are dropped.
fn drop_path_consents(settings: &mut crate::store::Settings, agent_key: Option<&str>) {
    settings
        .acp_consents
        .retain(|consent| agent_key.is_some_and(|key| consent.agent_key != key));

    // The variables for every agent reach the agents of the servers too (`acp_host_spawn_plan`), so what the person
    // approved there was approved for a different program.
    if agent_key.is_none() {
        for host in &mut settings.hosts {
            host.acp_consents.clear();
            host.acp_trusted_projects.clear();
        }
    }
}

impl DeviceState {
    pub fn acp_view(&self) -> AcpView {
        let settings = self.settings();

        AcpView {
            agents: settings
                .acp_agents
                .iter()
                .map(|agent| AcpAgentView {
                    args: agent.args.clone(),
                    command: agent.command.clone(),
                    first_party: first_party(&agent.command, &agent.args),
                    env_names: agent.env.names(),
                    install: agent.install.clone(),
                    key: agent.key.clone(),
                    label: agent.label.clone(),
                    program: program_of(agent),
                })
                .collect(),
            env_names: settings.acp_env.names(),
            consents: settings.acp_consents,
            folder_features: settings.folder_features,
            start_from_local: settings.start_from_local,
            worktrees: settings.acp_worktrees,
        }
    }

    pub fn acp_update(&self, update: AcpUpdate) -> Result<AcpView, String> {
        let mut uninstall = None;
        let install_root = self.install_root();
        // Ordered against an install's commit and a prune: a removal never deletes the files of a reinstall that
        // was recorded after it, and the reverse.
        let committing = crate::acp_install::lock_installs();

        self.change_settings(|settings| {
            match update {
                AcpUpdate::SaveAgent {
                    args,
                    command,
                    key,
                    label,
                } => {
                    let existing = settings
                        .acp_agents
                        .iter()
                        .position(|agent| agent.key == key);

                    let agent = AcpAgent {
                        // The pin describes the installed command: a different one is no longer that.
                        install: existing
                            .filter(|&i| {
                                let before = &settings.acp_agents[i];

                                // An npm install may change the arguments after its pinned program, which is
                                // still hashed at every start; another interpreter is not what was installed.
                                (before.command == command && before.args == args)
                                    || keeps_program_pin(before, &command, &args)
                            })
                            .and_then(|i| settings.acp_agents[i].install.clone()),
                        args,
                        command,
                        env: existing
                            .map_or_else(EnvVars::default, |i| settings.acp_agents[i].env.clone()),
                        key,
                        label: label.trim().to_owned(),
                    };

                    validate_agent(&agent)?;

                    match existing {
                        Some(i) => {
                            // A different program is not the one the user approved for these folders.
                            if settings.acp_agents[i].command != agent.command
                                || settings.acp_agents[i].args != agent.args
                            {
                                drop_agent_approvals(settings, &agent.key);
                            }

                            // A command that is no longer the installed one leaves its files with no owner, unless it
                            // still points inside them (other arguments, or another program of the same download).
                            if settings.acp_agents[i].install.is_some()
                                && agent.install.is_none()
                                && !std::iter::once(&agent.command)
                                    .chain(&agent.args)
                                    .any(|part| {
                                        Path::new(part).starts_with(install_root.join(&agent.key))
                                    })
                            {
                                uninstall = Some(agent.key.clone());
                            }

                            settings.acp_agents[i] = agent;
                        }
                        None if settings.acp_agents.len() >= MAX_AGENTS => {
                            return Err(format!("at most {MAX_AGENTS} agents"));
                        }
                        None => settings.acp_agents.push(agent),
                    }
                }
                AcpUpdate::RemoveAgent { key } => {
                    // Pinned or not: an edit that moved the program but left a path into the folder in a later
                    // argument cleared the pin and kept the files, and nothing else would ever delete them.
                    if settings.acp_agents.iter().any(|agent| agent.key == key)
                        && fs::symlink_metadata(install_root.join(&key)).is_ok()
                    {
                        uninstall = Some(key.clone());
                    }

                    settings.acp_agents.retain(|agent| agent.key != key);
                    drop_agent_approvals(settings, &key);
                }
                AcpUpdate::Grant { agent_key, folder } => {
                    if !settings
                        .acp_agents
                        .iter()
                        .any(|agent| agent.key == agent_key)
                    {
                        return Err("that agent is not registered".into());
                    }

                    let canonical = validate_roots(&[folder])?.pop().ok_or("choose a folder")?;
                    let folder_id = folder_id(&canonical);

                    if settings.acp_consents.len() >= MAX_CONSENTS {
                        return Err(format!("at most {MAX_CONSENTS} approvals"));
                    }

                    if !settings
                        .acp_consents
                        .iter()
                        .any(|c| c.agent_key == agent_key && c.folder_id == folder_id)
                    {
                        settings.acp_consents.push(AcpConsent {
                            agent_key,
                            folder_id,
                            folder_label: folder_label(&canonical),
                            folder_path: canonical,
                            starts_from_others: None,
                            starts_unattended: None,
                            unattended_rules: Rules::default(),
                        });
                    }
                }
                AcpUpdate::Revoke {
                    agent_key,
                    folder_id,
                } => {
                    settings
                        .acp_consents
                        .retain(|c| !(c.agent_key == agent_key && c.folder_id == folder_id));
                    forget_updated_folder(settings, &agent_key, &folder_id);
                }
                AcpUpdate::SetEnv {
                    agent_key,
                    name,
                    value,
                } => {
                    validate_env_var(&name, &value)?;

                    let scope = scope_env(settings, agent_key.as_deref())?;

                    if !scope.0.contains_key(&name) && scope.0.len() >= MAX_ENV_VARS {
                        return Err(format!("at most {MAX_ENV_VARS} variables"));
                    }

                    let changed = scope.0.get(&name) != Some(&value);
                    let moved = changes_program(&name) && changed;
                    let node = changes_node(&name) && changed;

                    scope.0.insert(name.clone(), value);

                    if changed {
                        disown_registry_var(settings, agent_key.as_deref(), &name);
                    }

                    if moved {
                        drop_path_consents(settings, agent_key.as_deref());
                    }

                    if node {
                        drop_tree_pins(settings, agent_key.as_deref());
                    }
                }
                AcpUpdate::RemoveEnv { agent_key, name } => {
                    let removed = scope_env(settings, agent_key.as_deref())?
                        .0
                        .remove(&name)
                        .is_some();

                    if removed && changes_program(&name) {
                        drop_path_consents(settings, agent_key.as_deref());
                    }

                    if removed && changes_node(&name) {
                        drop_tree_pins(settings, agent_key.as_deref());
                    }
                }
                AcpUpdate::TrustProject {
                    files,
                    folder_id,
                    trusted,
                } => {
                    trust_project(settings, &folder_id, trusted, files)?;
                }
            }

            // Every way an approval goes through this update (revoked, its agent removed or re-pointed, a variable that moves
            // the program) ends here, and a reinstall does the same in `acp_install.rs`: the switches and worktrees of a folder
            // no agent is approved for go with it. Only a reinstall keeps the worktrees.
            prune(settings);

            Ok(())
        })?;

        if let Some(key) = uninstall {
            self.remove_installed_files(&key);
        }

        drop(committing);

        // The approved pairs are in the manifest: the page sends a fresh one.
        self.emit(Event::Changed);

        Ok(self.acp_view())
    }

    /// The environment the repository's setup script runs with in the new worktree `folder`: the built list an agent starts from, and
    /// nothing the person set for agents, which can hold keys, since the script is repository code. `PATH` alone is theirs when they set one
    /// for every agent, else the login shell's; either way it holds no relative entry and none inside the worktree.
    pub fn acp_setup_env(&self, folder: &str) -> Result<BTreeMap<String, String>, String> {
        let root = validate_roots(&[folder.to_owned()])?
            .pop()
            .ok_or("choose a folder")?;
        let cwd = PathBuf::from(&root);
        let mut env = built_env(app_vars(std::env::vars_os()));

        match self.settings().acp_env.0.get("PATH") {
            Some(path) => {
                env.insert("PATH".to_owned(), path.clone());
            }
            None => {
                crate::login_path::extend_path(&mut env, &cwd, crate::login_path::login_path());
            }
        }

        let path = std::ffi::OsString::from(env.get("PATH").cloned().unwrap_or_default());

        if let Ok(path) =
            crate::agent_policy::clean_path(&path, std::slice::from_ref(&cwd)).into_string()
        {
            env.insert("PATH".to_owned(), path);
        }

        // As for an agent on this computer: a script started from the Dock is not left with no character set.
        default_ctype(&mut env, cfg!(target_os = "macos"));

        for (name, value) in [
            ("NEORE", "1".to_owned()),
            ("NEORE_SETUP", "fresh".to_owned()),
            ("NEORE_REPO_DIR", root),
        ] {
            env.insert(name.to_owned(), value);
        }

        Ok(env)
    }

    /// What to spawn for `agent_key`. `folder` is the session's working folder; `None` is a version probe, which
    /// runs in an empty scratch folder and opens no session.
    pub fn acp_spawn_plan(
        &self,
        agent_key: &str,
        folder: Option<&str>,
    ) -> Result<SpawnPlan, String> {
        self.acp_spawn_plan_with(agent_key, folder, None)
    }

    /// [`Self::acp_spawn_plan`] with the gateway token a mint gave this session. A token is for Neore's own agent in a
    /// folder, when the person chose the gateway route: anything else is refused, never ignored, so a token cannot end up
    /// in the environment of an agent that was not meant to have it. The token travels in the plan's `secrets` and its
    /// first-line `secretsLine` like a key, and the gateway's address in the policy.
    pub fn acp_spawn_plan_with(
        &self,
        agent_key: &str,
        folder: Option<&str>,
        gateway: Option<&GatewayStart>,
    ) -> Result<SpawnPlan, String> {
        let before = self.settings();
        let hashed = before
            .acp_agents
            .iter()
            .find(|agent| agent.key == agent_key)
            .ok_or("that agent is not registered")?;

        // An agent run through a package manager is checked against what was recorded at install, every time. That
        // can take long, and the settings lock is not held for it: the person may change things meanwhile.
        if let Some(pin) = &hashed.install {
            self.verify_installed_tree(hashed, pin)?;
        }

        #[cfg(test)]
        crate::acp_install::tests_hook::after_hash(agent_key);

        // The plan is built from the settings as they are now, not as they were before the check: an agent that was
        // removed, re-pointed or re-pinned, or a folder whose approval was withdrawn, must not start from a copy
        // that has gone stale.
        let settings = self.settings();
        let changed = || "The agent's settings changed while it was being checked; start it again.";
        let agent = settings
            .acp_agents
            .iter()
            .find(|agent| agent.key == agent_key)
            .ok_or_else(changed)?;

        if agent.command != hashed.command
            || agent.args != hashed.args
            || agent.install != hashed.install
        {
            return Err(changed().into());
        }

        // Judged on the saved command and arguments, before `--policy` is appended to them.
        let own = first_party(&agent.command, &agent.args);
        // Resolved before a probe makes its folder: a start that cannot happen leaves nothing behind.
        let binary = if own {
            Some(self.host_binary_for_computer()?)
        } else {
            None
        };
        let mut probe = None;
        let cwd: PathBuf = match folder {
            Some(folder) => {
                let canonical = validate_roots(&[folder.to_owned()])?
                    .pop()
                    .ok_or("choose a folder")?;

                // Checked before anything starts: a valid request for a pair the user did not approve is refused. The
                // folder is an approved one, or a registered worktree of one whose switch is on.
                match consent_for(&settings, agent_key, &canonical) {
                    Some(root) => {
                        // The approval is for the agent. What the project tells it to run is somebody else's, and is asked about apart.
                        if !own {
                            crate::project_settings::check(
                                Path::new(root.path()),
                                project_trusted(&settings, &root.consent.folder_id),
                            )?;
                        }

                        PathBuf::from(root.path())
                    }
                    None => {
                        return Err(if consent_for(&before, agent_key, &canonical).is_some() {
                            changed().into()
                        } else {
                            format!(
                                "{} is not approved for that folder. Approve it in this window first",
                                agent.label
                            )
                        });
                    }
                }
            }
            None => {
                let scratch = probe_folder()?;

                probe = Some(ProbeFolder(Some(scratch.clone())));

                scratch
            }
        };
        let mut env = agent_env(
            runs_claude_code(agent),
            built_env(app_vars(std::env::vars_os())),
            &settings.acp_env,
            &agent.env,
        )?;

        // An agent on this computer only: `agent_env` also builds the variables sent to a server, whose host judges its own locale.
        default_ctype(&mut env.0, cfg!(target_os = "macos"));

        let secret_names: BTreeSet<String> = settings
            .acp_env
            .0
            .keys()
            .chain(agent.env.0.keys())
            .cloned()
            .collect();
        let gateway_route = check_gateway_start(own, folder.is_some(), &env.0, gateway)?;

        // The request is for Neore's own agent: a variable set for every agent must not reach the others (a server's older
        // host refuses the name outright).
        if !own {
            env.0.remove(MODEL_ROUTE_NAME);
        }

        // An app started from the Dock has a short `PATH`: without this an agent finds neither its own runtime nor the person's
        // tools. Neore's own agent gets it in its policy. The value changes, not the list of what an agent is given.
        if !own && !settings.acp_env.0.contains_key("PATH") && !agent.env.0.contains_key("PATH") {
            crate::login_path::extend_path(&mut env.0, &cwd, crate::login_path::login_path());
        }

        // The person's switch, and never on the list of what every agent gets (`agent_env.rs`): with it each command an agent runs can log in
        // with every key loaded in the person's ssh agent. Neore's own agent runs its commands in a sandbox that has none. One they set wins.
        if settings.acp_ssh_agent
            && !own
            && folder.is_some()
            && !env.0.contains_key("SSH_AUTH_SOCK")
        {
            if let Some(socket) = crate::login_path::agent_socket() {
                env.0.insert("SSH_AUTH_SOCK".to_owned(), socket);
            }
        }

        // Not for Neore's own agent, whose commands run in a sandbox that no `sudo` works in, nor for a version probe.
        if !own && folder.is_some() {
            self.sudo_environment(&mut env.0, &agent.label);
        }

        let (command, args, secrets, secrets_line) = match binary {
            Some(binary) => {
                let launch =
                    self.first_party_launch(&settings, &cwd, &agent.args, &mut env.0, gateway)?;

                (
                    binary.to_string_lossy().into_owned(),
                    launch.args,
                    Some(EnvVars(launch.secrets)),
                    Some(KeyLine(launch.line)),
                )
            }
            None => (agent.command.clone(), agent.args.clone(), None, None),
        };

        self.audit(json!({
            "at": now_ms(), "decision": "approved", "detail": format!("{} in {}", agent.label, cwd.display()),
            "status": if folder.is_some() { "started" } else { "probed" }, "tool": "acp_start",
        }));

        if let Some(probe) = probe {
            probe.keep();
        }

        Ok(SpawnPlan {
            args,
            command,
            cwd: cwd.to_string_lossy().into_owned(),
            env,
            first_party: own,
            gateway_route,
            scratch: folder.is_none(),
            secret_names: secret_names.into_iter().collect(),
            secrets,
            secrets_line,
        })
    }

    /// How Neore's own agent starts on this computer (the binary is resolved and hashed by the caller, who runs that same
    /// path): the launch policy built now from the person's settings and appended as `--policy <json>` to the registered
    /// arguments (the model and the folder cannot influence it), and the person's key variables moved out of `env` for the
    /// first line of standard input ([`prepare`], the assembly a server's host uses too).
    fn first_party_launch(
        &self,
        settings: &crate::store::Settings,
        cwd: &Path,
        saved_args: &[String],
        env: &mut BTreeMap<String, String>,
        gateway: Option<&GatewayStart>,
    ) -> Result<crate::agent_policy::Prepared, String> {
        let policy = AgentPolicy {
            roots: vec![cwd.to_string_lossy().into_owned()],
            shell: ShellPolicy {
                allow_unsandboxed: settings.allow_unsandboxed_shell,
                network: settings.shell_network_tier(),
            },
            // The Dock does not give an app the person's `PATH`; the agent's commands need it. None on Windows and
            // where the shell does not answer: the agent then keeps the `PATH` it was started with.
            login_path: crate::login_path::login_path(),
            secrets: Some(Secrets::Stdin),
            data_dir: Some(self.data_dir().to_string_lossy().into_owned()),
            gateway_url: None,
        };

        // The one place a start of the agent names an arm: the person's switch for steering. A variable of theirs never gets here
        // (`validate_env_var` refuses every `NEORE_` name), and one left from elsewhere is dropped so only the switch decides.
        env.remove(crate::agent_policy::ARMS_VARIABLE);

        if settings.agent_steering {
            env.insert(
                crate::agent_policy::ARMS_VARIABLE.to_owned(),
                crate::agent_policy::STEERING_ARM.to_owned(),
            );
        }

        prepare(saved_args, env, policy, gateway)
    }
}

/// A probe's scratch folder, removed again when the plan that made it fails: the error carries no plan, so nobody else
/// knows the folder.
struct ProbeFolder(Option<PathBuf>);

impl ProbeFolder {
    fn keep(mut self) {
        self.0 = None;
    }
}

impl Drop for ProbeFolder {
    fn drop(&mut self) {
        if let Some(folder) = self.0.take() {
            let _ = fs::remove_dir_all(folder);
        }
    }
}

impl DeviceState {
    /// Reads a file an agent's reply refers to, for attaching to it (`fs::read_media`). `folder` is the session's
    /// folder; the pair must be one the user approved, so nothing is read for a folder no agent was allowed in.
    /// Only that one folder is searched, not every folder shared with other tools.
    pub fn acp_read_media(&self, agent_key: &str, folder: &str, reference: &str) -> MediaRead {
        let Some(folder) = validate_roots(&[folder.to_owned()])
            .ok()
            .and_then(|mut canonical| canonical.pop())
        else {
            return MediaRead::Refused;
        };
        // The folder the session works in: the approved folder, or its worktree.
        let Some(root) = consent_for(&self.settings(), agent_key, &folder) else {
            return MediaRead::Refused;
        };
        let folder = root.path().to_owned();
        let roots = confined_fs::canonical_roots(std::slice::from_ref(&folder));

        // Resolved again here, so a folder swapped for a link since the consent check would resolve somewhere else:
        // only the very folder the user approved is a root.
        if roots.len() != 1 || roots[0].to_string_lossy() != folder.as_str() {
            return MediaRead::Refused;
        }

        confined_fs::read_media(&roots, reference)
    }

    /// Registers a request from a coding agent and blocks until it is answered, cancelled or times out.
    /// Run it on a worker thread. The outcome is exactly what the agent receives.
    pub fn acp_permission_ask(&self, request: PermissionRequest) -> Outcome {
        match self.acp_permission_start(request) {
            Ok(waiting) => self.acp_permission_wait(waiting),
            Err(outcome) => outcome,
        }
    }

    /// The first half of [`Self::acp_permission_ask`]: the request is in the queue, and visible to a cancel, when this
    /// returns, so a caller that must not lose a Stop in between runs it on its own thread and only the wait elsewhere.
    pub fn acp_permission_start(
        &self,
        request: PermissionRequest,
    ) -> Result<PermissionWaiting, Outcome> {
        let (agent, tool) = (request.agent_label.clone(), request.tool.clone());
        let waiting = self.acp_permissions.enqueue(request)?;

        self.emit(Event::AcpPermission { agent, tool });

        Ok(waiting)
    }

    /// The second half: blocks until the request is answered, cancelled or times out.
    pub fn acp_permission_wait(&self, waiting: PermissionWaiting) -> Outcome {
        self.acp_permissions.wait(waiting)
    }

    pub fn acp_permissions(&self) -> Vec<PendingView> {
        self.acp_permissions.view()
    }

    /// Answers one request with the agent's own option id. Only "allow once" and "reject once" are accepted.
    pub fn acp_permission_answer(&self, id: u64, option_id: &str) -> Result<(), String> {
        let answer = self.acp_permissions.answer(id, option_id)?;

        self.audit_acp_answers(&[answer], false);

        Ok(())
    }

    pub fn acp_permission_decline(&self, id: u64) -> Result<(), String> {
        let answer = self.acp_permissions.decline(id)?;

        self.audit_acp_answers(&[answer], false);

        Ok(())
    }

    /// Allows exactly the requests named, each once. Returns how many it answered.
    pub fn acp_permission_answer_batch(&self, ids: &[u64]) -> Result<usize, String> {
        let answers = self.acp_permissions.answer_batch(ids)?;

        self.audit_acp_answers(&answers, true);

        Ok(answers.len())
    }

    /// The turn ended, the host sent `session/cancel` or the agent ended: its waiting requests are answered cancelled, and no rule answers for the turn any more.
    pub fn acp_permission_cancel_session(&self, session_id: &str) {
        self.unattended_grants.end(session_id);
        self.acp_permissions.cancel_session(session_id);
    }

    /// The agent withdrew one request of a session: it can no longer be answered, here or from another device.
    pub fn acp_permission_cancel(&self, session_id: &str, request_id: &str) -> bool {
        let found = self.acp_permissions.cancel_request(session_id, request_id);

        if found {
            // The window still draws it: it reads the list again.
            self.emit(Event::AcpPermissionsChanged);
        }

        found
    }

    /// The desktop says the agent of a session a verified `acp_start` announced has started. `false` for any other id:
    /// a session the core was never told of cannot be opened by the report alone.
    pub fn acp_session_opened(&self, session_id: &str) -> bool {
        self.acp_sessions.opened(session_id)
    }

    /// The session ended, or its start failed. Idempotent.
    pub fn acp_session_closed(&self, session_id: &str) {
        self.unattended_grants.forget(session_id);
        self.acp_sessions.closed(session_id);
    }

    /// The open session of this id with its identity and serial, or `None`.
    pub fn acp_open_session(&self, session_id: &str) -> Option<crate::acp_sessions::OpenSession> {
        self.acp_sessions.get(session_id)
    }

    /// Whether the session is still the one `serial` named (see [`crate::acp_sessions`]).
    pub fn acp_session_still_open(&self, session_id: &str, serial: u64) -> bool {
        self.acp_sessions.still_open(session_id, serial)
    }

    pub(crate) fn acp_decline_all(&self) {
        let answers = self.acp_permissions.decline_all();

        self.audit_acp_answers(&answers, false);

        let questions = self.acp_questions.decline_all();

        self.audit_acp_questions(&questions, "answered");
    }

    /// Registers a form question from a coding agent and blocks until it is answered, declined, cancelled or expires.
    /// Run it on a worker thread. The outcome is what the desktop maps to the agent's `accept`, `decline` or `cancel`.
    pub fn acp_question_ask(&self, request: QuestionRequest) -> QuestionOutcome {
        self.acp_question_wait(self.acp_question_start(request))
    }

    /// The first half of [`Self::acp_question_ask`]: a question the core takes is in the queue, and visible to a cancel
    /// of its session or request, when this returns. `Err` is the outcome of one it will not ask.
    pub fn acp_question_start(
        &self,
        request: QuestionRequest,
    ) -> Result<QuestionWaiting, QuestionOutcome> {
        let agent = request.agent_label.clone();
        let waiting = self.acp_questions.enqueue(request)?;

        self.emit(Event::AcpQuestion { agent });

        Ok(waiting)
    }

    /// The second half: blocks until the question ends.
    pub fn acp_question_wait(
        &self,
        started: Result<QuestionWaiting, QuestionOutcome>,
    ) -> QuestionOutcome {
        let outcome = match started {
            Ok(waiting) => self.acp_questions.wait(waiting, crate::acp_question::WAIT),
            Err(outcome) => outcome,
        };

        // Whatever ended the wait, the window's list is stale now.
        self.emit(Event::AcpQuestionsChanged);

        outcome
    }

    pub fn acp_questions(&self) -> Vec<QuestionView> {
        self.acp_questions.view()
    }

    /// The window's answer to one question, checked against the question's own fields.
    pub fn acp_question_answer(&self, id: u64, answers: Vec<QuestionAnswer>) -> Result<(), String> {
        let answered = self.acp_questions.answer(id, answers)?;

        self.audit_acp_questions(&[answered], "answered");

        Ok(())
    }

    pub fn acp_question_decline(&self, id: u64) -> Result<(), String> {
        let answered = self.acp_questions.decline(id)?;

        self.audit_acp_questions(&[answered], "answered");

        Ok(())
    }

    /// The host sent `session/cancel` or the agent ended: its waiting questions are answered cancelled.
    pub fn acp_question_cancel_session(&self, session_id: &str) {
        self.acp_questions.cancel_session(session_id);
    }

    /// The agent withdrew one question of a session (its own cancel of the request).
    pub fn acp_question_cancel(&self, session_id: &str, request_id: &str) -> bool {
        self.acp_questions.cancel_request(session_id, request_id)
    }

    /// One line per settled question: the agent's label and the outcome. Never the message, a label or an answer.
    pub(crate) fn audit_acp_questions(&self, settled: &[QuestionAnswered], status: &str) {
        for question in settled {
            self.audit(json!({
                "at": now_ms(), "decision": question.decision, "detail": "",
                "status": status, "thread": question.agent_label, "tool": "acp: question",
            }));
        }
    }

    /// One line per answered request. The tool and its target only: the command may carry a secret.
    fn audit_acp_answers(&self, answers: &[Answered], batch: bool) {
        for answer in answers {
            self.audit(json!({
                "at": now_ms(), "decision": answer.decision, "detail": answer.target.clone().unwrap_or_default(),
                "status": if batch { "approved with others" } else { "answered" }, "thread": answer.agent_label,
                "tool": format!("acp: {}", answer.tool),
            }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Settings;
    use crate::test_dir::TestDir;

    fn state(name: &str) -> (DeviceState, TestDir) {
        let dir = TestDir::at(&format!("acp-{name}"));
        fs::create_dir_all(&dir).unwrap();

        (DeviceState::new(&dir, Box::new(|_| {})), dir)
    }

    fn update(json: &str) -> AcpUpdate {
        serde_json::from_str(json).unwrap()
    }

    fn save(state: &DeviceState, key: &str) {
        state
            .acp_update(update(&format!(
                r#"{{"op":"saveAgent","key":"{key}","label":"Agent {key}","command":"/bin/{key}","args":["--acp"]}}"#
            )))
            .unwrap();
    }

    fn grant(state: &DeviceState, agent: &str, folder: &Path) -> AcpView {
        state
            .acp_update(AcpUpdate::Grant {
                agent_key: agent.into(),
                folder: folder.to_string_lossy().into_owned(),
            })
            .unwrap()
    }

    fn set_env(
        state: &DeviceState,
        agent: Option<&str>,
        name: &str,
        value: &str,
    ) -> Result<AcpView, String> {
        state.acp_update(AcpUpdate::SetEnv {
            agent_key: agent.map(str::to_owned),
            name: name.into(),
            value: value.into(),
        })
    }

    fn vars(pairs: &[(&str, &str)]) -> impl Iterator<Item = (String, String)> {
        pairs
            .iter()
            .map(|(a, b)| ((*a).to_owned(), (*b).to_owned()))
            .collect::<Vec<_>>()
            .into_iter()
    }

    #[test]
    fn a_setup_script_gets_no_variable_a_person_set_for_agents_but_the_path() {
        let (state, dir) = state("setup-env");
        let work = dir.join("work");
        fs::create_dir_all(&work).unwrap();
        set_env(&state, None, "OPENAI_API_KEY", "sk-secret").unwrap();
        set_env(&state, None, "PATH", "/usr/bin:relative:/bin").unwrap();

        let env = state.acp_setup_env(work.to_str().unwrap()).unwrap();

        assert!(!env.contains_key("OPENAI_API_KEY"), "{env:?}");
        assert_eq!(env.get("NEORE").map(String::as_str), Some("1"));
        assert_eq!(env.get("NEORE_SETUP").map(String::as_str), Some("fresh"));
        assert!(env.contains_key("NEORE_REPO_DIR"));

        if cfg!(unix) {
            assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin:/bin"));
        }
    }

    #[test]
    fn the_built_environment_is_a_list_not_a_copy() {
        let env = built_env(vars(&[
            ("PATH", "/usr/bin"),
            ("HOME", "/home/me"),
            ("LC_ALL", "C"),
            ("path", "C:\\Windows"),
            ("NEORE_TOKEN", "nt"),
            ("ELECTRON_RUN_AS_NODE", "1"),
            ("NODE_OPTIONS", "--require x"),
            ("AWS_SECRET_ACCESS_KEY", "aws"),
        ]));

        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert!(env.contains_key("HOME") && env.contains_key("LC_ALL") && env.contains_key("path"));
        for dropped in [
            "NEORE_TOKEN",
            "ELECTRON_RUN_AS_NODE",
            "NODE_OPTIONS",
            "AWS_SECRET_ACCESS_KEY",
        ] {
            assert!(
                !env.contains_key(dropped),
                "{dropped} leaked into the agent"
            );
        }
    }

    #[test]
    fn reserved_names_are_refused_in_any_case() {
        for name in [
            "NEORE_X",
            "neore_x",
            "Electron_Run_As_Node",
            "NODE_OPTIONS",
            "node_options",
        ] {
            assert!(validate_env_var(name, "v").is_err(), "{name}");
        }
        for name in ["", "1A", "A=B", "A B", "A\0"] {
            assert!(validate_env_var(name, "v").is_err(), "{name:?}");
        }
        assert!(validate_env_var("HTTPS_PROXY", "http://proxy:3128").is_ok());
        assert!(validate_env_var("NODE_EXTRA_CA_CERTS", "/ca.pem").is_ok());
        assert!(validate_env_var("K", "a\0b").is_err());
        assert!(validate_env_var("K", &"x".repeat(MAX_ENV_VALUE_BYTES + 1)).is_err());
    }

    #[test]
    fn a_refused_variable_is_not_stored_and_its_error_has_no_value() {
        let (state, _dir) = state("refuse");

        save(&state, "alpha");
        let error =
            set_env(&state, Some("alpha"), "NEORE_TOKEN", "super-secret-value").unwrap_err();

        assert!(!error.contains("super-secret-value"));
        let error = set_env(&state, None, "OK_NAME", "bad\0super-secret-value").unwrap_err();
        assert!(!error.contains("super-secret-value"));
        assert!(state.acp_view().env_names.is_empty());
        assert!(state.acp_view().agents[0].env_names.is_empty());
    }

    #[test]
    fn a_variable_reaches_its_agent_and_no_other() {
        let (state, _dir) = state("scope");

        save(&state, "alpha");
        save(&state, "beta");
        set_env(&state, Some("alpha"), "ONLY_ALPHA", "a1").unwrap();
        set_env(&state, None, "FOR_ALL", "g1").unwrap();
        set_env(&state, Some("beta"), "FOR_ALL", "b-wins").unwrap();

        let (alpha_plan, beta_plan) = (
            state.acp_spawn_plan("alpha", None).unwrap(),
            state.acp_spawn_plan("beta", None).unwrap(),
        );
        let _probes = (probe_scratch(&alpha_plan), probe_scratch(&beta_plan));
        let (alpha, beta) = (alpha_plan.env.0.clone(), beta_plan.env.0.clone());

        assert_eq!(alpha.get("ONLY_ALPHA").map(String::as_str), Some("a1"));
        assert_eq!(alpha.get("FOR_ALL").map(String::as_str), Some("g1"));
        assert!(!beta.contains_key("ONLY_ALPHA"));
        assert_eq!(beta.get("FOR_ALL").map(String::as_str), Some("b-wins"));
    }

    #[test]
    fn values_never_reach_the_view_or_a_debug_print() {
        let (state, dir) = state("mask");

        save(&state, "alpha");
        set_env(&state, Some("alpha"), "API_KEY", "sentinel-value-1").unwrap();
        set_env(&state, None, "HTTPS_PROXY", "sentinel-value-2").unwrap();

        let view = serde_json::to_string(&state.acp_view()).unwrap();

        assert!(view.contains("API_KEY") && view.contains("HTTPS_PROXY"));
        assert!(!view.contains("sentinel-value"));
        assert!(!format!("{:?}", state.settings()).contains("sentinel-value"));
        let plan = state.acp_spawn_plan("alpha", None).unwrap();
        let _probe = probe_scratch(&plan);

        assert!(!format!("{plan:?}").contains("sentinel-value"));

        // The values are stored (owner-only, in device.json) so the next start still has them.
        let stored = crate::store::load(&dir.join("device.json"));
        assert_eq!(
            stored.acp_agents[0]
                .env
                .0
                .get("API_KEY")
                .map(String::as_str),
            Some("sentinel-value-1")
        );

        let audit = fs::read_to_string(dir.join("device-audit.jsonl")).unwrap_or_default();
        assert!(!audit.contains("sentinel-value"));
    }

    #[test]
    fn a_hand_edited_reserved_name_is_caught_at_spawn() {
        let mut stored = Settings::default();

        stored
            .acp_env
            .0
            .insert("ELECTRON_RUN_AS_NODE".into(), "1".into());

        assert!(agent_env(false, BTreeMap::new(), &stored.acp_env, &EnvVars::default()).is_err());
    }

    #[test]
    fn the_variables_for_a_server_get_no_locale_of_this_computer() {
        // `agent_env` also builds what is sent to a server's host, which sets a locale from its own. Meaningful on a Mac runner,
        // where this computer's default would otherwise ride along.
        let env = agent_env(
            false,
            BTreeMap::new(),
            &EnvVars::default(),
            &EnvVars::default(),
        )
        .unwrap();

        assert!(!env.0.contains_key("LC_CTYPE"));
    }

    #[test]
    fn an_agent_on_this_mac_gets_a_character_set_when_nothing_says_one() {
        let (state, _dir) = state("ctype");

        save(&state, "alpha");

        // Empty values say nothing, and the person's variables come after the app's: the runner's own locale is out of play.
        for name in ["LC_ALL", "LC_CTYPE", "LANG"] {
            set_env(&state, Some("alpha"), name, "").unwrap();
        }

        let plan = state.acp_spawn_plan("alpha", None).unwrap();
        let _probe = probe_scratch(&plan);

        // The rule is tested as data in `agent_env.rs`; this checks the wiring, on a Mac runner.
        assert_eq!(
            plan.env.0.get("LC_CTYPE").map(String::as_str),
            Some(if cfg!(target_os = "macos") {
                crate::agent_env::MAC_CTYPE
            } else {
                ""
            })
        );
    }

    #[test]
    fn claude_code_is_told_it_runs_under_neore_unless_the_person_says_otherwise() {
        let none = EnvVars::default();
        let entrypoint = |claude_code: bool, global: &EnvVars, agent: &EnvVars| {
            agent_env(claude_code, BTreeMap::new(), global, agent)
                .unwrap()
                .0
                .get("CLAUDE_CODE_ENTRYPOINT")
                .cloned()
        };
        let own = EnvVars(BTreeMap::from([(
            "CLAUDE_CODE_ENTRYPOINT".to_owned(),
            "mine".to_owned(),
        )]));

        assert_eq!(entrypoint(true, &none, &none).as_deref(), Some("neore"));
        assert_eq!(entrypoint(false, &none, &none), None);
        assert_eq!(entrypoint(true, &own, &none).as_deref(), Some("mine"));
        assert_eq!(entrypoint(true, &none, &own).as_deref(), Some("mine"));
    }

    #[test]
    fn claude_code_is_known_by_its_key_or_by_its_adapter() {
        let agent = |key: &str, command: &str, args: &[&str]| AcpAgent {
            args: args.iter().map(|arg| (*arg).to_owned()).collect(),
            command: command.to_owned(),
            env: EnvVars::default(),
            install: None,
            key: key.to_owned(),
            label: key.to_owned(),
        };

        for key in ["claude-acp", "claude", "claude-code"] {
            assert!(runs_claude_code(&agent(key, "/bin/x", &[])), "{key}");
        }

        // Added by hand under another name: the adapter's program, or the package it is run from.
        assert!(runs_claude_code(&agent(
            "mine",
            "/usr/local/bin/claude-agent-acp",
            &[]
        )));
        assert!(runs_claude_code(&agent(
            "mine",
            "npx",
            &["-y", "@zed-industries/claude-code-acp"]
        )));
        assert!(!runs_claude_code(&agent("codex-acp", "codex-acp", &[])));
        assert!(!runs_claude_code(&agent(
            "gemini",
            "gemini",
            &["--experimental-acp"]
        )));
    }

    #[test]
    fn a_program_is_known_by_its_command_line_in_any_letter_case_and_on_windows() {
        let program = |key: &str, command: &str, args: &[&str]| {
            program_of(&AcpAgent {
                args: args.iter().map(|arg| (*arg).to_owned()).collect(),
                command: command.to_owned(),
                env: EnvVars::default(),
                install: None,
                key: key.to_owned(),
                label: key.to_owned(),
            })
        };

        for (known, command, args) in [
            (
                Some(AgentProgram::Codex),
                "npx",
                &["-y", "@agentclientprotocol/codex-acp@2.18.0"] as &[&str],
            ),
            (Some(AgentProgram::Codex), "/usr/local/bin/codex-acp", &[]),
            (Some(AgentProgram::Codex), r"C:\Tools\Codex-ACP.exe", &[]),
            (Some(AgentProgram::Codex), r"C:\npm\codex-acp.CMD", &[]),
            (
                Some(AgentProgram::Pi),
                "/opt/node",
                &["/data/agents/pi-acp/node_modules/pi-acp/dist/index.js"],
            ),
            (
                Some(AgentProgram::OpenCode),
                "/data/agents/opencode/opencode",
                &["acp"],
            ),
            (
                Some(AgentProgram::OpenCode),
                r"C:\agents\OpenCode.exe",
                &["acp"],
            ),
            (None, "opencode", &["run"]),
            (
                Some(AgentProgram::Claude),
                r"C:\Tools\Claude-Agent-ACP.exe",
                &[],
            ),
            (None, "/opt/my-codex-acp-fork", &[]),
        ] {
            assert_eq!(program("mine", command, args), known, "{command} {args:?}");
        }

        assert_eq!(
            program("claude-acp", "/bin/x", &[]),
            Some(AgentProgram::Claude)
        );
    }

    #[test]
    fn a_test_removes_only_a_probe_folder_it_can_prove_is_one() {
        let (_state, dir) = state("probe-scratch");
        let plan = |cwd: &Path, scratch: bool| SpawnPlan {
            args: Vec::new(),
            command: String::new(),
            cwd: cwd.to_string_lossy().into_owned(),
            env: EnvVars::default(),
            first_party: false,
            gateway_route: false,
            scratch,
            secret_names: Vec::new(),
            secrets: None,
            secrets_line: None,
        };
        let probe = TestDir::adopt(probe_folder().unwrap());
        let escape = probe.join("..").join(dir.file_name().unwrap());

        assert!(
            probe_scratch(&plan(&dir, true)).is_none(),
            "not probe-named"
        );
        assert!(
            probe_scratch(&plan(&escape, true)).is_none(),
            "`..` out of a probe"
        );
        assert!(
            probe_scratch(&plan(&probe, false)).is_none(),
            "not a probe plan"
        );

        #[cfg(unix)]
        {
            let link = TestDir::adopt(std::env::temp_dir().join(format!("{}link", probe_prefix())));

            std::os::unix::fs::symlink(&*dir, &link).unwrap();
            assert!(
                probe_scratch(&plan(&link, true)).is_none(),
                "a probe-named link"
            );
        }

        #[cfg(unix)]
        {
            let other = TestDir::adopt(probe_folder().unwrap());
            let swapped = TestDir::adopt(probe_folder().unwrap());

            fs::remove_dir(&swapped).unwrap();
            std::os::unix::fs::symlink(&*other, &swapped).unwrap();
            assert!(
                probe_scratch(&plan(&swapped, true)).is_none(),
                "a link to another probe folder"
            );
            assert!(other.is_dir(), "the other probe folder stays");
        }

        assert!(dir.is_dir() && probe.is_dir(), "nothing was removed");
        drop(probe_scratch(&plan(&probe, true)).unwrap());
        assert!(!probe.exists(), "a real probe folder is removed");
    }

    #[test]
    fn a_probe_runs_in_a_scratch_folder_and_a_session_in_a_real_one() {
        let (state, dir) = state("plan");
        let work = dir.join("work");

        fs::create_dir_all(&work).unwrap();
        save(&state, "alpha");
        grant(&state, "alpha", &work);

        let probe = state.acp_spawn_plan("alpha", None).unwrap();
        let again = state.acp_spawn_plan("alpha", None).unwrap();
        let _probes = (probe_scratch(&probe), probe_scratch(&again));
        assert!(probe.scratch && !probe.cwd.starts_with(dir.to_str().unwrap()));
        assert!(Path::new(&probe.cwd).starts_with(std::env::temp_dir()));
        assert!(fs::read_dir(&probe.cwd).unwrap().next().is_none());
        assert_ne!(probe.cwd, again.cwd, "each probe has a folder of its own");
        assert!(!dir.join("acp-probe").exists());

        let session = state
            .acp_spawn_plan("alpha", Some(work.to_str().unwrap()))
            .unwrap();
        assert_eq!(
            PathBuf::from(&session.cwd),
            fs::canonicalize(&work).unwrap()
        );
        assert!(!session.scratch);
        assert_eq!(session.command, "/bin/alpha");
        assert_eq!(session.args, vec!["--acp".to_owned()]);

        assert!(state
            .acp_spawn_plan("alpha", Some("/nonexistent/neore"))
            .is_err());
        assert!(state.acp_spawn_plan("nobody", None).is_err());
    }

    #[test]
    fn only_the_variables_the_user_set_are_named_as_secrets() {
        let (state, _dir) = state("secrets");

        save(&state, "alpha");
        set_env(&state, Some("alpha"), "API_KEY", "k-1234").unwrap();
        set_env(&state, None, "HTTPS_PROXY", "http://proxy").unwrap();

        let plan = state.acp_spawn_plan("alpha", None).unwrap();
        let _probe = probe_scratch(&plan);

        assert_eq!(plan.secret_names, vec!["API_KEY", "HTTPS_PROXY"]);
        assert!(plan.env.0.contains_key("API_KEY"));
    }

    #[cfg(unix)]
    #[test]
    fn a_variable_that_is_not_utf8_is_skipped_rather_than_aborting_the_app() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let vars = vec![
            (OsString::from("PATH"), OsString::from("/usr/bin")),
            (
                OsString::from("HOME"),
                OsString::from_vec(vec![b'/', 0xFF, 0xFE]),
            ),
            (OsString::from_vec(vec![0xFF, b'X']), OsString::from("v")),
        ];
        let env = built_env(app_vars(vars.into_iter()));

        assert_eq!(env.len(), 1);
        assert_eq!(env.get("PATH").map(String::as_str), Some("/usr/bin"));
    }

    #[test]
    fn a_different_path_is_not_the_program_the_user_approved() {
        let (state, dir) = state("path");
        let work = dir.join("work");

        fs::create_dir_all(&work).unwrap();
        save(&state, "alpha");
        save(&state, "beta");
        grant(&state, "alpha", &work);
        grant(&state, "beta", &work);

        // Another variable changes nothing.
        set_env(&state, Some("alpha"), "HTTPS_PROXY", "http://proxy").unwrap();
        assert_eq!(state.acp_view().consents.len(), 2);

        set_env(&state, Some("alpha"), "PATH", "/opt/one").unwrap();
        assert_eq!(
            state.acp_view().consents.len(),
            1,
            "alpha lost its approval; beta kept it"
        );
        assert_eq!(state.acp_view().consents[0].agent_key, "beta");

        // Saving the same PATH again is not a change.
        grant(&state, "alpha", &work);
        set_env(&state, Some("alpha"), "PATH", "/opt/one").unwrap();
        assert_eq!(state.acp_view().consents.len(), 2);

        for change in [
            |state: &DeviceState| set_env(state, Some("alpha"), "path", "/opt/two").map(|_| ()),
            |state: &DeviceState| {
                state
                    .acp_update(AcpUpdate::RemoveEnv {
                        agent_key: Some("alpha".into()),
                        name: "path".into(),
                    })
                    .map(|_| ())
            },
        ] {
            grant(&state, "alpha", &work);
            change(&state).unwrap();
            assert!(state
                .acp_view()
                .consents
                .iter()
                .all(|consent| consent.agent_key != "alpha"));
        }

        // The global one is every agent's.
        grant(&state, "alpha", &work);
        set_env(&state, None, "PATH", "/opt/global").unwrap();
        assert!(state.acp_view().consents.is_empty());

        // So is a variable that loads other code into the program.
        for name in [
            "LD_PRELOAD",
            "dyld_insert_libraries",
            "NODE_PATH",
            "NODE_EXTRA_CA_CERTS",
            "PYTHONPATH",
            "JAVA_TOOL_OPTIONS",
            "GIT_SSH_COMMAND",
            "ZDOTDIR",
        ] {
            grant(&state, "alpha", &work);
            set_env(&state, Some("alpha"), name, "/tmp/x").unwrap();
            assert!(
                state.acp_view().consents.is_empty(),
                "{name} keeps an approval"
            );
        }
    }

    #[test]
    fn agents_are_validated_and_removal_takes_the_variables_along() {
        let (state, _dir) = state("agents");

        assert!(state
            .acp_update(update(
                r#"{"op":"saveAgent","key":"Bad Key","label":"x","command":"c","args":[]}"#
            ))
            .is_err());
        assert!(state
            .acp_update(update(
                r#"{"op":"saveAgent","key":"ok","label":"x","command":"  ","args":[]}"#
            ))
            .is_err());

        save(&state, "alpha");
        set_env(&state, Some("alpha"), "K", "v").unwrap();
        save(&state, "alpha");
        assert_eq!(
            state.acp_view().agents[0].env_names,
            vec!["K".to_owned()],
            "re-saving keeps the variables"
        );

        state
            .acp_update(update(r#"{"op":"removeAgent","key":"alpha"}"#))
            .unwrap();
        assert!(state.acp_view().agents.is_empty());
        assert!(set_env(&state, Some("alpha"), "K", "v").is_err());
    }

    #[test]
    fn an_unapproved_pair_is_refused_before_anything_is_planned() {
        let (state, dir) = state("consent");
        let (one, two) = (dir.join("one"), dir.join("two"));

        fs::create_dir_all(&one).unwrap();
        fs::create_dir_all(&two).unwrap();
        save(&state, "alpha");
        save(&state, "beta");

        let ask = |agent: &str, folder: &Path| {
            state.acp_spawn_plan(agent, Some(folder.to_str().unwrap()))
        };

        assert!(ask("alpha", &one).unwrap_err().contains("not approved"));

        grant(&state, "alpha", &one);

        assert!(ask("alpha", &one).is_ok());
        // Another folder, and another agent in the approved folder, are different pairs.
        assert!(ask("alpha", &two).is_err());
        assert!(ask("beta", &one).is_err());
        // A path that does not exist is refused too.
        assert!(ask("alpha", &dir.join("missing")).is_err());
    }

    #[test]
    fn a_file_is_read_for_an_approved_pair_only() {
        let (state, dir) = state("media");
        let (one, two) = (dir.join("one"), dir.join("two"));
        let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0];

        fs::create_dir_all(&one).unwrap();
        fs::create_dir_all(&two).unwrap();
        fs::write(one.join("chart.png"), png).unwrap();
        fs::write(two.join("chart.png"), png).unwrap();
        save(&state, "alpha");
        save(&state, "beta");
        grant(&state, "alpha", &one);

        let read = |agent: &str, folder: &Path| {
            state.acp_read_media(agent, folder.to_str().unwrap(), "chart.png")
        };

        assert!(matches!(read("alpha", &one), MediaRead::Read(_)));
        // Another folder, and another agent in the approved folder, are different pairs.
        assert!(matches!(read("alpha", &two), MediaRead::Refused));
        assert!(matches!(read("beta", &one), MediaRead::Refused));
        assert!(matches!(
            read("alpha", &dir.join("missing")),
            MediaRead::Refused
        ));
        // The folder's sibling is not reachable through the approved one.
        assert!(matches!(
            state.acp_read_media("alpha", one.to_str().unwrap(), "../two/chart.png"),
            MediaRead::Refused
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_replaced_by_a_link_after_approval_reads_nothing() {
        let (state, dir) = state("media-swap");
        let (one, two) = (dir.join("one"), dir.join("two"));
        let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0];

        fs::create_dir_all(&one).unwrap();
        fs::create_dir_all(&two).unwrap();
        fs::write(one.join("chart.png"), png).unwrap();
        fs::write(two.join("chart.png"), png).unwrap();
        save(&state, "alpha");
        grant(&state, "alpha", &one);
        assert!(matches!(
            state.acp_read_media("alpha", one.to_str().unwrap(), "chart.png"),
            MediaRead::Read(_)
        ));

        fs::remove_dir_all(&one).unwrap();
        std::os::unix::fs::symlink(&two, &one).unwrap();

        assert!(matches!(
            state.acp_read_media("alpha", one.to_str().unwrap(), "chart.png"),
            MediaRead::Refused
        ));
    }

    #[test]
    fn an_approval_is_stored_and_shows_no_path_in_its_id() {
        let (state, dir) = state("persist");
        let work = dir.join("project");

        fs::create_dir_all(&work).unwrap();
        save(&state, "alpha");

        let view = grant(&state, "alpha", &work);
        let consent = view.consents[0].clone();

        assert_eq!(consent.folder_label, "project");
        assert_eq!(consent.folder_id.len(), 16);
        assert!(!consent.folder_id.contains("project"));
        // Granting twice is one approval.
        assert_eq!(grant(&state, "alpha", &work).consents.len(), 1);

        let restarted = DeviceState::new(&dir, Box::new(|_| {}));

        assert!(restarted
            .acp_spawn_plan("alpha", Some(work.to_str().unwrap()))
            .is_ok());

        restarted
            .acp_update(AcpUpdate::Revoke {
                agent_key: "alpha".into(),
                folder_id: consent.folder_id,
            })
            .unwrap();
        assert!(restarted
            .acp_spawn_plan("alpha", Some(work.to_str().unwrap()))
            .is_err());
    }

    #[test]
    fn a_changed_program_or_a_removed_agent_loses_its_approvals() {
        let (state, dir) = state("drop");
        let work = dir.join("work");

        fs::create_dir_all(&work).unwrap();
        save(&state, "alpha");
        grant(&state, "alpha", &work);

        // The same program under a new name keeps them.
        state
            .acp_update(update(r#"{"op":"saveAgent","key":"alpha","label":"Renamed","command":"/bin/alpha","args":["--acp"]}"#))
            .unwrap();
        assert_eq!(state.acp_view().consents.len(), 1);

        for changed in [
            r#"{"op":"saveAgent","key":"alpha","label":"A","command":"/bin/other","args":["--acp"]}"#,
            r#"{"op":"saveAgent","key":"alpha","label":"A","command":"/bin/alpha","args":[]}"#,
        ] {
            state.acp_update(update(changed)).unwrap();
            assert!(state.acp_view().consents.is_empty(), "{changed}");
            grant(&state, "alpha", &work);
        }

        state
            .acp_update(update(r#"{"op":"removeAgent","key":"alpha"}"#))
            .unwrap();
        assert!(state.acp_view().consents.is_empty());
    }

    #[test]
    fn approvals_need_a_registered_agent_and_a_folder_that_may_be_shared() {
        let (state, dir) = state("grant");

        let unregistered = state.acp_update(AcpUpdate::Grant {
            agent_key: "nobody".into(),
            folder: dir.to_string_lossy().into_owned(),
        });

        assert!(unregistered.is_err());

        save(&state, "alpha");

        for folder in ["/", "/nonexistent/neore"] {
            assert!(
                state
                    .acp_update(AcpUpdate::Grant {
                        agent_key: "alpha".into(),
                        folder: folder.into(),
                    })
                    .is_err(),
                "{folder}"
            );
        }
    }

    #[test]
    fn a_decline_reaches_the_agent_and_the_audit_log_has_no_command() {
        use crate::acp_permission::{OfferedOption, PermissionRequest};

        let (state, dir) = state("audit");
        let state = std::sync::Arc::new(state);
        let request = PermissionRequest {
            agent_label: "Agent".into(),
            command: Some("curl --data sentinel-token x".into()),
            details: "{}".into(),
            details_complete: true,
            folder: "/work".into(),
            local_only: false,
            plan: None,
            request_id: "r1".into(),
            options: vec![
                OfferedOption {
                    kind: "allow_once".into(),
                    name: "Yes".into(),
                    option_id: "y".into(),
                },
                OfferedOption {
                    kind: "allow_always".into(),
                    name: "Always".into(),
                    option_id: "a".into(),
                },
                OfferedOption {
                    kind: "reject_once".into(),
                    name: "No".into(),
                    option_id: "n".into(),
                },
            ],
            session_id: "s1".into(),
            target: Some("/work/x".into()),
            terminal: false,
            tool: "Run curl".into(),
            tool_kind: "execute".into(),
        };
        let asking = state.clone();
        let waiting = std::thread::spawn(move || asking.acp_permission_ask(request));

        let id = loop {
            if let Some(pending) = state.acp_permissions().first() {
                break pending.id;
            }

            std::thread::sleep(std::time::Duration::from_millis(5));
        };

        assert!(state.acp_permission_answer(id, "a").is_err());
        state.acp_permission_decline(id).unwrap();
        assert_eq!(
            waiting.join().unwrap(),
            Outcome::Selected {
                option_id: "n".into()
            }
        );

        let audit = fs::read_to_string(dir.join("device-audit.jsonl")).unwrap();

        assert!(audit.contains("acp: Run curl") && audit.contains("deny"));
        assert!(!audit.contains("sentinel-token"));
    }
}

#[cfg(test)]
#[path = "acp_first_party_tests.rs"]
mod first_party_tests;
