//! The policy field of the first-party agent: what its tools may reach, as one value that every source of a start (the
//! core, which builds it from the person's settings, S1c, and a person's own launch, `agent/launch_policy.rs`) and the
//! agent (which reads it) share from this one definition.
//!
//! It is the only source of the agent's folders and shell settings. The model and the folder cannot influence it: it is
//! set by whoever starts the agent, either as an argument of the process (`neore-host agent --policy <json>`) or, for a
//! person's own launch, from their flags and their user-level config file. It holds no secret. **An invalid `--policy`
//! makes every tool refuse** (fail closed), and a launch that has no usable folder does not start:
//! [`AgentPolicy::parse`] refuses an unknown field, a missing `dataDir`, a wrong type, a name it does not know and an
//! empty list of folders, and [`resolve`] refuses a policy none of whose folders is shareable.
//!
//! [`resolve`]: AgentPolicy::resolve

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::actions::{self, Confinement, ShellSettings, MAX_ROOTS};
use crate::sandbox::NetworkTier;

mod gateway;

pub use self::gateway::{
    asks_for_gateway, check_gateway_start, check_gateway_url, GatewayStart, GATEWAY_TOKEN_NAME,
    MODEL_ROUTE_GATEWAY, MODEL_ROUTE_NAME,
};

/// The variable that names the arms of Neore's own agent (`agent::Arms::VARIABLE`; a test pins them equal). A person's own value never
/// reaches the agent (`validate_env_var` refuses every `NEORE_` name): the starter alone sets it, from a switch in the local window.
pub const ARMS_VARIABLE: &str = "NEORE_AGENT_ARMS";

/// The arm that lets a message reach a running turn at its next safe point.
pub const STEERING_ARM: &str = "s11";

/// The longest policy text the agent accepts.
pub const MAX_POLICY_BYTES: usize = 64 * 1024;

/// The longest first line of standard input (the keys): the agent reads at most this many bytes of it, so a starter
/// refuses a line that would be cut rather than send one.
pub const MAX_PREAMBLE_BYTES: usize = 64 * 1024;

/// The command Neore's own agent is registered under: a name, not a path. Whoever starts the agent (the core on a
/// computer, `neore-host` on a server) resolves it to the host binary it has just checked, and only when
/// [`first_party`] holds.
pub const SENTINEL_COMMAND: &str = "@neore-host";

/// The one argument the sentinel takes: the host binary's subcommand that is the agent.
pub const AGENT_SUBCOMMAND: &str = "agent";

/// Whether `command` and `args` are Neore's own agent as it is registered: the sentinel with exactly `["agent"]`. The
/// same binary has other subcommands, so the sentinel with anything else is not the agent and is never resolved.
/// This is judged on the **saved** arguments, before `--policy` is appended.
pub fn first_party(command: &str, args: &[String]) -> bool {
    command == SENTINEL_COMMAND && matches!(args, [only] if only == AGENT_SUBCOMMAND)
}

/// Refuses the sentinel with any arguments but `["agent"]`: the same binary has other subcommands, so the name is the
/// agent's and nothing else's. The one wording, for every writer of an agent and for a host that is asked to start one.
pub fn check_sentinel(command: &str, args: &[String]) -> Result<(), String> {
    if command == SENTINEL_COMMAND && !first_party(command, args) {
        return Err(format!(
            "{SENTINEL_COMMAND} is Neore's own agent and takes exactly the argument `{AGENT_SUBCOMMAND}`"
        ));
    }

    Ok(())
}

/// Whether a variable's value is a key or a token: a name that ends in `_KEY`, `_TOKEN`, `_SECRET` or `_PASSWORD`
/// (`ANTHROPIC_API_KEY`, a gateway token), in any letter case. This is the one rule: a starter uses it to move such
/// variables out of the agent's environment onto the first line of its standard input, and the agent uses it to scrub
/// what it holds. Every other name is a setting and stays in the environment.
/// `neore code` keeps a copy of this rule (`isSecretName`, `apps/cli/src/code/process.ts`): change both together.
pub fn is_secret_name(name: &str) -> bool {
    let name = name.to_ascii_uppercase();

    ["_KEY", "_TOKEN", "_SECRET", "_PASSWORD"]
        .iter()
        .any(|ending| name.ends_with(ending))
}

/// The first line of the agent's standard input for `secrets`: one JSON object of names and values and a newline. It is
/// written even when `secrets` is empty, because a start that says `secrets: "stdin"` reads a first line and refuses
/// to go on without one. Refused when it would not fit [`MAX_PREAMBLE_BYTES`]; the message names no value.
pub fn preamble_line(
    secrets: &std::collections::BTreeMap<String, String>,
) -> Result<String, String> {
    let mut line =
        serde_json::to_string(secrets).map_err(|_| "the keys could not be written".to_owned())?;

    if line.len() + 1 > MAX_PREAMBLE_BYTES {
        return Err("the keys and tokens are too large to hand to the agent".into());
    }

    line.push('\n');

    Ok(line)
}

/// `args` (the registered arguments) with the policy appended as `--policy <json>`: how a starter hands the agent its
/// launch policy. The policy holds no secret.
pub fn with_policy(args: &[String], policy: &AgentPolicy) -> Result<Vec<String>, String> {
    let text =
        serde_json::to_string(policy).map_err(|_| "the policy could not be written".to_owned())?;

    if text.len() > MAX_POLICY_BYTES {
        return Err("the policy is too large".into());
    }

    let mut all = args.to_vec();

    all.push("--policy".into());
    all.push(text);

    Ok(all)
}

/// What a starter hands the first-party agent: the arguments to run it with, and the keys that go on its first line.
pub struct Prepared {
    /// The saved arguments with `--policy <json>` appended.
    pub args: Vec<String>,
    /// The first line of its standard input ([`preamble_line`]), never in the environment.
    pub line: String,
    /// The variables moved out of the environment for that line, for the starter that masks them.
    pub secrets: std::collections::BTreeMap<String, String>,
}

/// Names and sizes only: the keys are in `secrets` and `line`.
impl std::fmt::Debug for Prepared {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Prepared")
            .field("args", &self.args)
            .field("secrets", &self.secrets.keys().collect::<Vec<_>>())
            .field("line_bytes", &self.line.len())
            .finish()
    }
}

/// The one assembly of a first-party start, the same for the computer's core and a server's host: the policy appended to
/// the saved arguments, the variables [`is_secret_name`] picks removed from `env` (what is left is the agent's
/// environment), and the first line they make. Refused, naming no value, when the policy or the line is too large.
///
/// **The gateway token** is `gateway`'s and nothing else's: a variable the person set under [`GATEWAY_TOKEN_NAME`] (in any
/// letter case) is dropped, so a person's own value neither stands in for a mint nor is written to the line; a `gateway`
/// is refused unless [`check_gateway_start`] allows it, and then its token goes on the line under that name. **`prepare`
/// alone sets the policy's address** (`policy.gateway_url`, whatever it held): the one place the agent takes it from.
pub fn prepare(
    saved_args: &[String],
    env: &mut std::collections::BTreeMap<String, String>,
    policy: AgentPolicy,
    gateway: Option<&GatewayStart>,
) -> Result<Prepared, String> {
    prepare_with(
        saved_args,
        env,
        policy,
        gateway,
        crate::agent_sessions::Folder::of_this_process()?.as_ref(),
    )
}

/// [`prepare`] with the folder of saved sessions chosen: it goes into the agent's environment as
/// `agent_sessions::FOLDER_VARIABLE`, set here and never by the person (a `NEORE_` name is reserved), so a `HOME` the person
/// gives the agent's tools does not move where it saves while a delete looks in the folder this process chose.
pub(crate) fn prepare_with(
    saved_args: &[String],
    env: &mut std::collections::BTreeMap<String, String>,
    mut policy: AgentPolicy,
    gateway: Option<&GatewayStart>,
    sessions: Option<&crate::agent_sessions::Folder>,
) -> Result<Prepared, String> {
    check_gateway_start(true, true, env, gateway)?;

    policy.gateway_url = gateway.map(|gateway| gateway.url.clone());

    let args = with_policy(saved_args, &policy)?;

    env.remove(crate::agent_sessions::FOLDER_VARIABLE);

    if let Some(folder) = sessions {
        env.insert(
            crate::agent_sessions::FOLDER_VARIABLE.to_owned(),
            folder.path().to_string_lossy().into_owned(),
        );
    }

    let names: Vec<String> = env
        .keys()
        .filter(|name| is_secret_name(name))
        .cloned()
        .collect();
    let mut secrets = std::collections::BTreeMap::new();

    for name in names {
        if let Some(value) = env.remove(&name) {
            if !name.eq_ignore_ascii_case(GATEWAY_TOKEN_NAME) {
                secrets.insert(name, value);
            }
        }
    }

    if let Some(gateway) = gateway {
        secrets.insert(GATEWAY_TOKEN_NAME.to_owned(), gateway.token.clone());
    }

    let line = preamble_line(&secrets)?;

    Ok(Prepared {
        args,
        line,
        secrets,
    })
}

/// How the agent gets its keys and tokens.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Secrets {
    /// The first line of standard input, one JSON object of names and values, read before any ACP frame.
    Stdin,
}

/// The shell settings of the person ([`ShellSettings`] in a form that can be sent).
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellPolicy {
    /// The person turned "Require sandbox" off.
    #[serde(default)]
    pub allow_unsandboxed: bool,
    #[serde(default)]
    pub network: NetworkTier,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentPolicy {
    /// The folders the person approved for this agent: the only places its tools reach.
    pub roots: Vec<String>,
    #[serde(default)]
    pub shell: ShellPolicy,
    /// The login shell's `PATH` as the starter read it (the Dock does not give an app the person's); the agent cleans it itself.
    #[serde(default)]
    pub login_path: Option<String>,
    /// Where the keys come from; absent means the agent's own environment (a person's own launch).
    #[serde(default)]
    pub secrets: Option<Secrets>,
    /// The app's data folder, which holds the settings file (`device.json`) with the person's variables: a shared folder
    /// that contains it is refused, and the file is protected from the file tools. **Required**: a start that has no
    /// such folder (a server's host has no `device.json`) says `null`, so that leaving the field out is an error and
    /// cannot switch the check off by accident.
    #[serde(deserialize_with = "required")]
    pub data_dir: Option<String>,
    /// The origin the agent may send its gateway token to ([`check_gateway_url`]), present only when the starter was given a
    /// minted token for this start. Without it the agent offers no gateway route, whatever the environment says; a policy
    /// that names an address the check refuses is invalid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_url: Option<String>,
}

/// A field that must be present, though its value may be `null`.
fn required<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    Option::deserialize(deserializer)
}

/// A policy turned into what the tools run with.
#[derive(Clone, Debug)]
pub struct Resolved {
    /// Canonical approved folders ([`actions::shareable_roots`]).
    pub roots: Vec<PathBuf>,
    pub shell: ShellSettings,
    pub confinement: Confinement,
}

impl AgentPolicy {
    /// The policy a starter wrote. Nothing is repaired: any doubt is a refusal, and the message names no value.
    pub fn parse(text: &str) -> Result<AgentPolicy, String> {
        if text.len() > MAX_POLICY_BYTES {
            return Err("the policy is too large".into());
        }

        let policy: AgentPolicy = serde_json::from_str(text)
            .map_err(|error| format!("the policy is not valid ({})", error_kind(&error)))?;

        policy.validate()
    }

    /// The checks every source of a policy goes through, whether it was parsed from text or built from a person's launch.
    pub fn validate(self) -> Result<AgentPolicy, String> {
        if self.roots.is_empty() || self.roots.len() > MAX_ROOTS {
            return Err("the policy names no approved folder, or too many".into());
        }

        if self
            .roots
            .iter()
            .chain(self.data_dir.iter())
            .any(|path| !Path::new(path).is_absolute() || path.contains('\0'))
        {
            return Err("the policy has a folder that is not an absolute path".into());
        }

        if let Some(url) = &self.gateway_url {
            if check_gateway_url(url).as_deref() != Ok(url.as_str()) {
                return Err("the policy's gateway address is not valid".into());
            }
        }

        Ok(self)
    }

    /// The folders and options the tools run with. `data_dir` is checked on the real path, so a link to it counts.
    pub fn resolve(&self) -> Result<Resolved, String> {
        let roots = actions::shareable_roots(&self.roots);

        if roots.is_empty() {
            return Err("none of the approved folders can be used".into());
        }

        let mut protect_files = Vec::new();

        if let Some(data_dir) = &self.data_dir {
            // A data folder that cannot be resolved cannot be told apart from a shared one: refuse.
            let data = std::fs::canonicalize(data_dir)
                .map_err(|_| "the app's data folder cannot be resolved".to_owned())?;

            if roots
                .iter()
                .any(|root| crate::protect::is_below(&data, root))
            {
                return Err(
                    "an approved folder contains the app's data folder, which holds the person's settings and keys"
                        .into(),
                );
            }

            protect_files.push(data.join("device.json"));
        }

        Ok(Resolved {
            roots,
            shell: ShellSettings {
                allow_unsandboxed: self.shell.allow_unsandboxed,
                network: self.shell.network,
            },
            // What only the first-party agent's tool path turns on (S1s).
            confinement: Confinement {
                clear_env: true,
                hide_processes: true,
                own_git_config: true,
                protect_files: Some(protect_files),
                refuse_hard_links: true,
                // PowerShell on Windows; `sh` elsewhere ignores it.
                dialect: crate::shell::Dialect::PowerShell,
                // A command that cannot be put in a job that ends it with its tree is not run (Windows).
                require_job: true,
                ..Confinement::default()
            },
        })
    }
}

/// `path` (a `PATH` value) without the entries a folder could use to put its own programs first: every relative entry
/// (an empty one means the current folder) and every entry inside an approved folder. What is left is absolute and
/// outside the folders the model can write, so the agent's own `git` and the tools' commands never start a program the
/// folder supplied. When nothing is left the system's own folders are used.
pub fn clean_path(path: &std::ffi::OsStr, roots: &[PathBuf]) -> std::ffi::OsString {
    let inside = |entry: &Path| {
        roots.iter().any(|root| {
            crate::protect::is_below(entry, root)
                || std::fs::canonicalize(entry)
                    .is_ok_and(|real| crate::protect::is_below(&real, root))
        })
    };
    let kept: Vec<PathBuf> = std::env::split_paths(path)
        .filter(|entry| entry.is_absolute() && !inside(entry))
        .collect();

    match std::env::join_paths(&kept) {
        Ok(joined) if !kept.is_empty() => joined,
        _ if cfg!(windows) => r"C:\Windows\System32;C:\Windows".into(),
        _ => "/usr/bin:/bin".into(),
    }
}

/// serde's error kind without its text, which could quote the policy.
pub(crate) fn error_kind(error: &serde_json::Error) -> &'static str {
    match error.classify() {
        serde_json::error::Category::Io => "unreadable",
        serde_json::error::Category::Syntax => "not JSON",
        serde_json::error::Category::Data => "a field is wrong or unknown",
        serde_json::error::Category::Eof => "cut short",
    }
}

#[cfg(test)]
mod tests;
