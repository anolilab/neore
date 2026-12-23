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
use crate::origin;
use crate::sandbox::NetworkTier;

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

/// The variable the person sets, like any other, to ask for the gateway as the agent's model route. It is a setting, not
/// a secret: it stays in the agent's environment. Setting it gives the agent no route by itself; a minted token does.
pub const MODEL_ROUTE_NAME: &str = "NEORE_MODEL_ROUTE";

/// The value of [`MODEL_ROUTE_NAME`] that asks for the gateway.
pub const MODEL_ROUTE_GATEWAY: &str = "gateway";

/// The name the minted gateway token has on the first line of the agent's standard input. It ends in `_TOKEN`, so
/// [`is_secret_name`] covers it, and it is the only name a starter writes from a mint: a variable the person set under this
/// name is dropped by [`prepare`] (a token is a mint's, never the person's), in any letter case.
pub const GATEWAY_TOKEN_NAME: &str = "NEORE_GATEWAY_TOKEN";

/// The longest gateway token a starter accepts (a real one is about 50 characters).
const MAX_GATEWAY_TOKEN_BYTES: usize = 512;
const MAX_GATEWAY_URL_BYTES: usize = 200;

/// Whether a value of [`MODEL_ROUTE_NAME`] asks for the gateway (any letter case, trimmed). The one reading of it: the
/// starters judge the agent's variables with it and the agent judges its own.
pub fn asks_for_gateway(value: &str) -> bool {
    value.trim().eq_ignore_ascii_case(MODEL_ROUTE_GATEWAY)
}

/// The one rule of the gateway route for every starter, with the one refusal. Whether the route is chosen for a start of
/// `first_party` agent with `env`: it is Neore's own agent and the person asked. A token (`gateway`) is for that case alone
/// and for a start in a folder, never a probe: anything else is refused, never ignored, so a token cannot end up with an
/// agent that was not meant to have it. Names no value.
pub fn check_gateway_start(
    first_party: bool,
    in_folder: bool,
    env: &std::collections::BTreeMap<String, String>,
    gateway: Option<&GatewayStart>,
) -> Result<bool, String> {
    let chosen = first_party
        && env
            .get(MODEL_ROUTE_NAME)
            .is_some_and(|value| asks_for_gateway(value));

    if gateway.is_some() && !(chosen && in_folder) {
        return Err(
            "a gateway token is only for Neore's own agent in a folder, on the gateway route"
                .into(),
        );
    }

    Ok(chosen)
}

/// The gateway's origin as the agent may send a token to it: `https://host[:port]`, or `http://` for this machine only
/// (a development gateway); no user name, path, query or fragment. The normalised origin comes back without a trailing
/// slash. Judged by every starter and again by the agent, so a token never goes to an address a person's variable, a
/// folder or the page chose: the address is the starter's (the desktop's build), carried in the policy and the start request.
pub fn check_gateway_url(raw: &str) -> Result<String, String> {
    let refuse = || "the gateway address is not an origin the agent may send a token to".to_owned();

    if raw.len() > MAX_GATEWAY_URL_BYTES {
        return Err(refuse());
    }

    let (secure, rest) = match (raw.strip_prefix("https://"), raw.strip_prefix("http://")) {
        (Some(rest), _) => (true, rest),
        (None, Some(rest)) => (false, rest),
        _ => return Err(refuse()),
    };
    let authority = rest.strip_suffix('/').unwrap_or(rest);

    if !authority
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'))
    {
        return Err(refuse());
    }

    let (host, _) = origin::host_and_port(authority).ok_or_else(refuse)?;

    if !secure && !origin::is_loopback_host(host) {
        return Err(refuse());
    }

    Ok(format!(
        "{}://{authority}",
        if secure { "https" } else { "http" }
    ))
}

/// A minted gateway token and the address it is for: what a starter hands the first-party agent when the person chose the
/// gateway route and the backend gave this session a token. Never printed, never serialised.
#[derive(Clone, PartialEq, Eq)]
pub struct GatewayStart {
    pub token: String,
    pub url: String,
}

impl std::fmt::Debug for GatewayStart {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GatewayStart")
            .field("token_bytes", &self.token.len())
            .finish()
    }
}

impl GatewayStart {
    /// Checks both parts, naming no value in a refusal.
    pub fn checked(token: &str, url: &str) -> Result<GatewayStart, String> {
        if token.len() < 8
            || token.len() > MAX_GATEWAY_TOKEN_BYTES
            || !token.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err("the gateway token is not one the agent accepts".into());
        }

        Ok(GatewayStart {
            token: token.to_owned(),
            url: check_gateway_url(url)?,
        })
    }

    /// The token and the address of a start, both or neither (a start from an older desktop sends neither): one half alone
    /// is refused, naming no value.
    pub fn from_parts(
        token: Option<&str>,
        url: Option<&str>,
    ) -> Result<Option<GatewayStart>, String> {
        match (token, url) {
            (None, None) => Ok(None),
            (Some(token), Some(url)) => GatewayStart::checked(token, url).map(Some),
            _ => Err("a gateway token needs the gateway's address, and the address a token".into()),
        }
    }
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
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    fn json(roots: &[&Path]) -> String {
        serde_json::json!({ "roots": roots, "dataDir": null }).to_string()
    }

    #[test]
    fn a_start_names_the_folder_of_saved_sessions_whatever_home_the_person_gives_the_agent() {
        let tmp = absolute("tmp");
        let policy = AgentPolicy {
            roots: vec![tmp],
            data_dir: None,
            ..AgentPolicy::default()
        };
        let chosen = crate::agent_sessions::Folder::at(
            std::path::Path::new(&absolute("chosen")).join("sessions"),
        );
        let mut env = std::collections::BTreeMap::from([
            ("HOME".to_owned(), "/Users/me/agent-home".to_owned()),
            (
                crate::agent_sessions::FOLDER_VARIABLE.to_owned(),
                "/Users/me/elsewhere".to_owned(),
            ),
        ]);

        prepare_with(&[], &mut env, policy.clone(), None, Some(&chosen)).unwrap();

        // The person's HOME stays for the agent's tools; the folder is the starter's, and a value that was already there is replaced.
        assert_eq!(env["HOME"], "/Users/me/agent-home");
        assert_eq!(
            env[crate::agent_sessions::FOLDER_VARIABLE],
            chosen.path().to_string_lossy()
        );

        // A machine that names no folder leaves none, and none left over from the person's list.
        prepare_with(&[], &mut env, policy, None, None).unwrap();

        assert!(!env.contains_key(crate::agent_sessions::FOLDER_VARIABLE));
    }

    #[test]
    fn a_missing_or_doubtful_policy_is_refused() {
        let tmp = absolute("tmp");
        let mut cases = vec![
            "".to_owned(),
            "{}".to_owned(),
            "not json".to_owned(),
            r#"{"roots":[],"dataDir":null}"#.to_owned(),
            r#"{"roots":["relative/dir"],"dataDir":null}"#.to_owned(),
            // A missing dataDir is an error, not a check switched off.
            serde_json::json!({ "roots": [&tmp] }).to_string(),
        ];

        for extra in [
            serde_json::json!({ "extra": 1 }),
            serde_json::json!({ "secrets": "env" }),
            serde_json::json!({ "shell": { "network": "everything" } }),
            serde_json::json!({ "shell": { "unknown": true } }),
        ] {
            let mut policy = serde_json::json!({ "roots": [&tmp], "dataDir": null });

            policy
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            cases.push(policy.to_string());
        }

        // The control: without the extra field the same policy is accepted, so each refusal above is for its extra.
        assert!(AgentPolicy::parse(
            &serde_json::json!({ "roots": [&tmp], "dataDir": null }).to_string()
        )
        .is_ok());

        for text in cases {
            assert!(AgentPolicy::parse(&text).is_err(), "{text}");
        }
    }

    #[test]
    fn the_error_never_quotes_the_policy() {
        let text = serde_json::json!({ "roots": [absolute("tmp")], "dataDir": null, "sk-secret-value": 1 }).to_string();
        let error = AgentPolicy::parse(&text).unwrap_err();

        assert!(
            error.contains("unknown"),
            "the refusal should be for the unknown field: {error}"
        );
        assert!(!error.contains("sk-secret"), "{error}");
    }

    /// An absolute path on this platform: `/a` on Unix, `C:\a` on Windows.
    fn absolute(name: &str) -> String {
        if cfg!(windows) {
            format!(r"C:\{name}")
        } else {
            format!("/{name}")
        }
    }

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|&text| text.to_owned()).collect()
    }

    #[test]
    fn only_the_sentinel_with_exactly_the_agent_argument_is_first_party() {
        assert!(first_party("@neore-host", &strings(&["agent"])));

        for (command, args) in [
            ("@neore-host", strings(&[])),
            ("@neore-host", strings(&["agent", "--policy", "{}"])),
            ("@neore-host", strings(&["agent", "x"])),
            ("@neore-host", strings(&["--stdio"])),
            ("@neore-host", strings(&["Agent"])),
            ("@NEORE-HOST", strings(&["agent"])),
            ("neore-host", strings(&["agent"])),
            ("/opt/neore/neore-host", strings(&["agent"])),
            ("claude", strings(&["agent"])),
        ] {
            assert!(!first_party(command, &args), "{command} {args:?}");
        }
    }

    #[test]
    fn the_secret_rule_names_keys_tokens_secrets_and_passwords_in_any_case() {
        for name in [
            "ANTHROPIC_API_KEY",
            "openai_api_key",
            "NEORE_GATEWAY_TOKEN",
            "My_Secret",
            "DB_PASSWORD",
        ] {
            assert!(is_secret_name(name), "{name}");
        }

        for name in [
            "KEY",
            "PATH",
            "HOME",
            "KEYBOARD",
            "ANTHROPIC_BASE_URL",
            "MODEL",
            "TOKEN_COUNT",
        ] {
            assert!(!is_secret_name(name), "{name}");
        }
    }

    #[test]
    fn the_first_line_is_always_written_and_never_over_the_limit() {
        let mut secrets = std::collections::BTreeMap::new();

        // An empty object is a line too: a start that promised one reads one.
        assert_eq!(preamble_line(&secrets).unwrap(), "{}\n");

        secrets.insert("A_KEY".to_owned(), "sk-test-planted".to_owned());
        assert_eq!(
            preamble_line(&secrets).unwrap(),
            "{\"A_KEY\":\"sk-test-planted\"}\n"
        );

        secrets.insert("B_KEY".to_owned(), "x".repeat(MAX_PREAMBLE_BYTES));

        let error = preamble_line(&secrets).unwrap_err();

        assert!(
            !error.contains("sk-test-planted") && !error.contains("xxxx"),
            "{error}"
        );
    }

    #[test]
    fn the_policy_is_appended_to_the_registered_arguments() {
        let policy = AgentPolicy::parse(&json(&[Path::new(&absolute("work"))])).unwrap();
        let args = with_policy(&strings(&["agent"]), &policy).unwrap();

        assert_eq!(args[..2], strings(&["agent", "--policy"]));
        assert_eq!(args.len(), 3);
        assert_eq!(AgentPolicy::parse(&args[2]).unwrap(), policy);
    }

    #[test]
    fn a_policy_reads_every_field() {
        let (a, b, d) = (absolute("a"), absolute("b"), absolute("d"));
        let login_path = absolute("bin");
        let text = serde_json::json!({
            "roots": [a, b],
            "shell": { "allowUnsandboxed": true, "network": "dependencies" },
            "loginPath": login_path,
            "secrets": "stdin",
            "dataDir": d,
        })
        .to_string();
        let policy = AgentPolicy::parse(&text).unwrap();

        assert_eq!(policy.roots, [a, b]);
        assert!(policy.shell.allow_unsandboxed);
        assert_eq!(policy.shell.network, NetworkTier::Dependencies);
        assert_eq!(policy.login_path.as_deref(), Some(login_path.as_str()));
        assert_eq!(policy.secrets, Some(Secrets::Stdin));
        assert_eq!(policy.data_dir.as_deref(), Some(d.as_str()));
    }

    #[test]
    fn the_agents_tools_ask_for_powershell_where_there_is_a_choice() {
        let dir = TestDir::new("policy-dialect").canonical();
        let resolved = AgentPolicy::parse(&json(&[&dir]))
            .unwrap()
            .resolve()
            .unwrap();

        assert_eq!(
            resolved.confinement.dialect,
            crate::shell::Dialect::PowerShell
        );
        assert_eq!(
            crate::actions::Confinement::default().dialect,
            crate::shell::Dialect::Native,
            "the chat-side tools keep `cmd`"
        );
    }

    /// `(text, accepted)`: a root or data folder is a whole path, or the policy is refused.
    #[cfg(windows)]
    #[test]
    fn a_policy_takes_whole_windows_paths_only() {
        for (path, accepted) in [
            (r"C:\work", true),
            (r"c:/work", true),
            (r"\\?\C:\work", true),
            (r"\work", false),
            ("C:work", false),
            ("work", false),
            (r"..\work", false),
        ] {
            let text = serde_json::json!({ "roots": [path], "dataDir": null }).to_string();

            assert_eq!(AgentPolicy::parse(&text).is_ok(), accepted, "{path}");
        }
    }

    /// The app's data folder is judged by its real path: in another letter case, with slashes, through a junction, or in
    /// its verbatim or ordinary form, a root that holds it is refused.
    #[cfg(windows)]
    #[test]
    fn every_spelling_of_a_data_folder_inside_a_root_is_refused() {
        let dir = TestDir::new("policy-userdata-windows").canonical();
        let work = dir.join("work");
        let data = work.join("userData");

        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("device.json"), "{}").unwrap();

        let junction = dir.join("jct");
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(crate::winpath::plain(&junction))
            .arg(crate::winpath::plain(&data))
            .output()
            .unwrap();

        assert!(made.status.success(), "mklink /J failed: {made:?}");

        let plain = crate::winpath::plain(&data).to_string_lossy().into_owned();

        for spelling in [
            data.to_string_lossy().into_owned(),
            plain.clone(),
            plain.to_uppercase(),
            plain.to_lowercase(),
            plain.replace('\\', "/"),
            junction.to_string_lossy().into_owned(),
        ] {
            let mut policy = AgentPolicy::parse(&json(&[&work])).unwrap();

            policy.data_dir = Some(spelling.clone());

            assert!(
                policy.resolve().is_err(),
                "a root that holds the data folder was accepted when the folder was spelled {spelling}"
            );
        }

        // A data folder elsewhere is fine, and its settings file is then protected.
        let elsewhere = TestDir::new("policy-userdata-windows-elsewhere").canonical();
        let mut policy = AgentPolicy::parse(&json(&[&work])).unwrap();

        policy.data_dir = Some(elsewhere.to_string_lossy().into_owned());
        assert!(policy.resolve().is_ok());
    }

    #[test]
    fn a_gateway_address_is_an_https_origin_or_this_machine() {
        for good in [
            "https://gateway.example",
            "https://gateway.example/",
            "https://gateway.example:8443",
            "http://localhost:8787",
            "http://127.0.0.1:8787/",
            "http://[::1]:8787",
        ] {
            let origin = check_gateway_url(good).unwrap();

            assert_eq!(origin, good.trim_end_matches('/'), "{good}");
        }

        for bad in [
            "",
            "gateway.example",
            "ftp://gateway.example",
            "http://gateway.example",
            "http://localhost.evil.example",
            "http://127.0.0.1.evil.example",
            "https://user:pw@gateway.example",
            "https://gateway.example/v1",
            "https://gateway.example?x=1",
            "https://gateway.example#x",
            "https://gateway example",
            "https://",
            "https://gateway.example\\evil.example",
            "http://[::1]evil.example",
            "http://[::1]:x",
            "http://[::1",
            "http://::1",
            "https://gateway.example:",
            "https://gateway.example:80:80",
            "https://gateway.example:123456",
            "https://[gateway].example",
            &format!("https://{}", "a".repeat(300)),
        ] {
            assert!(check_gateway_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_minted_token_goes_on_the_line_and_its_address_into_the_policy() {
        let mut env: std::collections::BTreeMap<String, String> = [
            ("ANTHROPIC_API_KEY", "sk-test-planted"),
            ("NEORE_MODEL_ROUTE", "gateway"),
            // Not a name a person can set (it is reserved), but the starter does not rely on that.
            ("NEORE_GATEWAY_TOKEN", "gk_test_person_set"),
            ("neore_gateway_token", "gk_test_person_lower"),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
        let policy = AgentPolicy::parse(&json(&[Path::new(&absolute("work"))])).unwrap();
        let gateway = GatewayStart::checked("gk_test_planted", "https://gateway.example").unwrap();
        let prepared = prepare(
            &strings(&["agent"]),
            &mut env,
            policy.clone(),
            Some(&gateway),
        )
        .unwrap();

        assert_eq!(
            prepared.secrets.get(GATEWAY_TOKEN_NAME).map(String::as_str),
            Some("gk_test_planted")
        );
        assert_eq!(prepared.secrets.len(), 2, "{:?}", prepared.secrets.keys());
        // Not one of the person's own values reached the line or stayed in the environment.
        assert!(!prepared.line.contains("gk_test_person"));
        // (The folder of saved sessions is the starter's own, set by `prepare` itself.)
        assert_eq!(
            env.keys()
                .filter(|name| *name != crate::agent_sessions::FOLDER_VARIABLE)
                .cloned()
                .collect::<Vec<_>>(),
            ["NEORE_MODEL_ROUTE"]
        );
        assert_eq!(
            AgentPolicy::parse(&prepared.args[2])
                .unwrap()
                .gateway_url
                .as_deref(),
            Some("https://gateway.example")
        );
        // Names and sizes only.
        assert!(!format!("{prepared:?}").contains("gk_test"));
        assert!(!format!("{gateway:?}").contains("gk_test"));
    }

    #[test]
    fn without_a_mint_no_token_is_written_and_a_mint_needs_the_route_chosen() {
        let policy = AgentPolicy::parse(&json(&[Path::new(&absolute("work"))])).unwrap();
        let gateway = GatewayStart::checked("gk_test_planted", "https://gateway.example").unwrap();
        let env_of = |pairs: &[(&str, &str)]| -> std::collections::BTreeMap<String, String> {
            pairs
                .iter()
                .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
                .collect()
        };

        // No mint: a variable under the token's name is dropped, so it cannot stand in for one, and there is no address.
        let mut env = env_of(&[
            ("NEORE_MODEL_ROUTE", "gateway"),
            ("NEORE_GATEWAY_TOKEN", "gk_test_person_set"),
        ]);
        let prepared = prepare(&strings(&["agent"]), &mut env, policy.clone(), None).unwrap();

        assert!(prepared.secrets.is_empty());
        assert_eq!(prepared.line, "{}\n");
        assert_eq!(
            AgentPolicy::parse(&prepared.args[2]).unwrap().gateway_url,
            None
        );

        // A mint for a start whose route was not chosen (or was asked for as anything else) is refused, naming nothing.
        for route in [None, Some("direct"), Some("")] {
            let mut env = env_of(&[]);

            if let Some(route) = route {
                env.insert("NEORE_MODEL_ROUTE".into(), route.into());
            }

            let error = prepare(
                &strings(&["agent"]),
                &mut env,
                policy.clone(),
                Some(&gateway),
            )
            .unwrap_err();

            assert!(!error.contains("gk_test"), "{error}");
        }

        // The control, and the value in any letter case.
        let mut env = env_of(&[("NEORE_MODEL_ROUTE", " Gateway ")]);

        assert!(prepare(
            &strings(&["agent"]),
            &mut env,
            policy.clone(),
            Some(&gateway)
        )
        .is_ok());
    }

    #[test]
    fn a_token_the_agent_would_not_accept_is_refused_whole() {
        for bad in [
            "",
            "short",
            "has space in it",
            "tab\there1",
            "new\nline11",
            "ünïcode-token",
            &"x".repeat(513),
        ] {
            let error = GatewayStart::checked(bad, "https://gateway.example").unwrap_err();

            assert!(!error.contains(bad) || bad.is_empty(), "{error}");
        }

        assert!(GatewayStart::checked("gk_test_planted", "https://gateway.example").is_ok());
        assert!(GatewayStart::checked("gk_test_planted", "http://gateway.example").is_err());
    }

    #[test]
    fn a_policy_with_an_address_the_check_would_refuse_is_invalid() {
        let tmp = absolute("tmp");
        let with = |url: &str| {
            serde_json::json!({ "roots": [&tmp], "dataDir": null, "gatewayUrl": url }).to_string()
        };

        assert_eq!(
            AgentPolicy::parse(&with("https://gateway.example"))
                .unwrap()
                .gateway_url
                .as_deref(),
            Some("https://gateway.example")
        );

        for bad in [
            "http://gateway.example",
            "https://gateway.example/",
            "https://a:b@gateway.example",
            "",
        ] {
            assert!(AgentPolicy::parse(&with(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_route_is_chosen_for_neores_own_agent_when_asked_and_a_token_needs_all_of_it() {
        let env = |route: Option<&str>| -> std::collections::BTreeMap<String, String> {
            route
                .map(|route| ("NEORE_MODEL_ROUTE".to_owned(), route.to_owned()))
                .into_iter()
                .collect()
        };
        let gateway = GatewayStart::checked("gk_test_planted", "https://gateway.example").unwrap();

        // The value: any letter case, trimmed; nothing else asks.
        for (route, chosen) in [
            (Some("gateway"), true),
            (Some(" Gateway "), true),
            (Some("direct"), false),
            (Some(""), false),
            (None, false),
        ] {
            assert_eq!(asks_for_gateway(route.unwrap_or("")), chosen, "{route:?}");
            assert_eq!(
                check_gateway_start(true, true, &env(route), None),
                Ok(chosen),
                "{route:?}"
            );
        }

        // Another agent has no route, whatever is set for it.
        assert_eq!(
            check_gateway_start(false, true, &env(Some("gateway")), None),
            Ok(false)
        );

        // A token: only Neore's own agent, in a folder, on the route; each of the three missing is a refusal.
        assert_eq!(
            check_gateway_start(true, true, &env(Some("gateway")), Some(&gateway)),
            Ok(true)
        );

        for (what, first_party, in_folder, route) in [
            ("another agent", false, true, Some("gateway")),
            ("a probe", true, false, Some("gateway")),
            ("the route not asked", true, true, None),
            ("another route", true, true, Some("direct")),
        ] {
            let error = check_gateway_start(first_party, in_folder, &env(route), Some(&gateway))
                .unwrap_err();

            assert!(!error.contains("gk_test"), "{what}: {error}");
        }
    }

    #[test]
    fn a_token_and_its_address_come_together_or_not_at_all() {
        assert_eq!(GatewayStart::from_parts(None, None), Ok(None));

        let both =
            GatewayStart::from_parts(Some("gk_test_planted"), Some("https://gateway.example/"))
                .unwrap()
                .unwrap();

        // The address comes back as the origin it was judged to be.
        assert_eq!(both.url, "https://gateway.example");

        for (token, url) in [
            (Some("gk_test_planted"), None),
            (None, Some("https://gateway.example")),
            (Some("short"), Some("https://gateway.example")),
            (Some("gk_test_planted"), Some("http://gateway.example")),
        ] {
            let error = GatewayStart::from_parts(token, url).unwrap_err();

            assert!(!error.contains("gk_test"), "{error}");
        }
    }

    #[test]
    fn a_folder_that_contains_the_apps_data_folder_is_refused() {
        let dir = TestDir::new("policy-userdata");
        let work = dir.join("work");
        let data = work.join("userData");

        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("device.json"), "{}").unwrap();

        let with_data = |roots: &[&Path], data: &Path| {
            let mut policy = AgentPolicy::parse(&json(roots)).unwrap();

            policy.data_dir = Some(data.to_string_lossy().into_owned());
            policy.resolve()
        };

        // The shared folder holds the data folder: refused. A link to it counts, and so does the folder itself.
        assert!(with_data(&[&work], &data)
            .unwrap_err()
            .contains("data folder"));
        assert!(with_data(&[&data], &data).is_err());

        #[cfg(unix)]
        {
            let link = dir.join("link");

            std::os::unix::fs::symlink(&data, &link).unwrap();
            assert!(with_data(&[&work], &link).is_err());
        }

        // A data folder elsewhere is fine, and its settings file is then protected.
        let elsewhere = TestDir::new("policy-userdata-elsewhere");
        let resolved = with_data(&[&work], &elsewhere.join("")).unwrap();

        assert!(resolved
            .confinement
            .protect_files
            .unwrap()
            .iter()
            .any(|file| file.ends_with("device.json")));
    }
}
