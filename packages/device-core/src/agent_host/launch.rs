//! What the host starts for an agent request: the program, its arguments and environment, and for Neore's own agent the
//! first line of its standard input.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::AgentParams;
use crate::agent_policy::{
    check_sentinel, first_party, prepare, AgentPolicy, Secrets, ShellPolicy,
};
use crate::sandbox::NetworkTier;

/// What the host starts: the program and its arguments (not the request's, for the first-party agent), the environment
/// and the line that goes first on standard input.
pub(super) struct Launch {
    pub(super) args: Vec<String>,
    pub(super) env: BTreeMap<String, String>,
    /// The first-party agent's first line of standard input: the person's key variables, moved out of `env`.
    pub(super) preamble: Option<String>,
    pub(super) program: PathBuf,
}

/// Names and sizes only: the environment holds the person's variables and the first line holds their keys, and a stray `{:?}`
/// (a failed `unwrap` in a test, a log line) must print neither.
impl std::fmt::Debug for Launch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Launch")
            .field("program", &self.program)
            .field("args", &self.args)
            .field("env", &self.env.keys().collect::<Vec<_>>())
            .field("preamble_bytes", &self.preamble.as_ref().map(String::len))
            .finish()
    }
}

/// Works out what to start for `params`, in `cwd` (the folder, resolved on this machine and inside the shared ones).
///
/// **The first-party agent** is the sentinel with exactly `["agent"]`. It is resolved to this process's own binary
/// (`current_exe`, the one that is serving the connection and that the desktop has just had checked), never to a path the
/// request sent; the host builds the launch policy itself and appends `--policy <json>`: the one root is the working folder
/// (the one the person approved for this agent), **not** every folder shared with the server (narrower, and the same as
/// on a computer), the shell settings are the server's, the login shell's `PATH` is read here, and there is no settings
/// file (`dataDir` is `null`). The variables the person set whose names are keys or tokens leave the environment and
/// become the first line of the agent's standard input ([`prepare`]). Any other use of the sentinel is refused, and so is
/// the sentinel on a host built without the agent.
pub(super) fn plan_launch(
    params: &AgentParams,
    cwd: &Path,
    mut env: BTreeMap<String, String>,
    login_path: impl FnOnce() -> Option<String>,
) -> Result<Launch, String> {
    check_sentinel(&params.command, &params.args)?;

    if !first_party(&params.command, &params.args) {
        return Ok(Launch {
            args: params.args.clone(),
            env,
            preamble: None,
            program: PathBuf::from(&params.command),
        });
    }

    if !cfg!(feature = "agent") {
        return Err("this host was built without Neore's own agent".into());
    }

    let program = std::env::current_exe()
        .map_err(|error| format!("could not find this host's own binary: {error}"))?;
    let policy = AgentPolicy {
        roots: vec![cwd.to_string_lossy().into_owned()],
        shell: ShellPolicy {
            allow_unsandboxed: params.allow_unsandboxed_shell,
            network: NetworkTier::from_allowed(params.allow_shell_network),
        },
        login_path: login_path(),
        secrets: Some(Secrets::Stdin),
        // A host has no settings file of the person's.
        data_dir: None,
    };
    let prepared = prepare(&params.args, &mut env, &policy)?;

    Ok(Launch {
        args: prepared.args,
        env,
        preamble: Some(prepared.line),
        program,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::agent_policy::SENTINEL_COMMAND;
    use crate::test_dir::TestDir;

    /// A request for `command` with `args` in a shared folder of its own.
    fn request(name: &str, command: &str, args: &[&str]) -> (TestDir, PathBuf, AgentParams) {
        let base = TestDir::at(&format!("agent-launch-{name}"));
        let root = base.join("shared");

        std::fs::create_dir_all(&root).unwrap();

        let params = AgentParams {
            allow_shell_network: false,
            allow_unsandboxed_shell: false,
            args: args.iter().map(|&arg| arg.to_owned()).collect(),
            command: command.into(),
            cwd: root.to_string_lossy().into_owned(),
            env: BTreeMap::new(),
            roots: vec![root.to_string_lossy().into_owned()],
        };

        (base, root, params)
    }

    fn person_env() -> BTreeMap<String, String> {
        [
            ("ANTHROPIC_API_KEY", "sk-test-planted"),
            ("GATEWAY_token", "tok-test-planted"),
            ("HTTPS_PROXY", "http://proxy:3128"),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect()
    }

    #[test]
    fn a_sentinel_with_other_arguments_is_refused_by_the_host_and_never_resolved() {
        for (index, args) in [
            vec![],
            vec!["agent", "--x"],
            vec!["--stdio"],
            vec!["agent", "--policy", "{}"],
        ]
        .into_iter()
        .enumerate()
        {
            let (_dir, root, params) = request(&format!("args-{index}"), SENTINEL_COMMAND, &args);
            let error = plan_launch(&params, &root, person_env(), || {
                panic!("the login shell was asked for a request that is not the agent")
            })
            .unwrap_err();

            assert!(
                error.contains("takes exactly the argument"),
                "{args:?}: {error}"
            );
        }

        // Another command is what it was: a program started as sent, with the variables as sent.
        let (_dir, root, other) = request("other", "/opt/agent/bin/agent", &["--acp"]);
        let launch = plan_launch(&other, &root, person_env(), || panic!("not asked")).unwrap();

        assert_eq!(launch.program, PathBuf::from("/opt/agent/bin/agent"));
        assert_eq!(launch.args, ["--acp"]);
        assert!(launch.preamble.is_none());
        assert!(launch.env.contains_key("ANTHROPIC_API_KEY"));
    }

    #[cfg(feature = "agent")]
    #[test]
    fn the_sentinel_is_this_hosts_own_binary_with_a_policy_the_host_builds() {
        crate::login_path::test_shell::use_fake_login_shell();

        let (_dir, root, mut params) = request("own", SENTINEL_COMMAND, &["agent"]);

        params.allow_unsandboxed_shell = true;
        params.allow_shell_network = true;

        let launch =
            plan_launch(&params, &root, person_env(), crate::login_path::login_path).unwrap();

        // The binary that serves the connection, never a path the request sent.
        assert_eq!(launch.program, std::env::current_exe().unwrap());
        assert_eq!(launch.args[..2], ["agent", "--policy"]);
        assert_eq!(launch.args.len(), 3);

        // A server has no settings file: `dataDir` is present and null, so the agent accepts it.
        assert!(
            launch.args[2].contains(r#""dataDir":null"#),
            "{}",
            launch.args[2]
        );

        let policy = AgentPolicy::parse(&launch.args[2]).unwrap();

        assert_eq!(policy.roots, [root.to_string_lossy()]);
        assert_eq!(policy.data_dir, None);
        assert_eq!(policy.secrets, Some(Secrets::Stdin));
        assert!(policy.shell.allow_unsandboxed);
        assert_eq!(policy.shell.network, NetworkTier::On);
        // The host read it from the account's shell: the person's tools are on it though the host started bare.
        assert!(policy.login_path.as_deref().is_some_and(|path| path
            .split(':')
            .any(|entry| entry == crate::login_path::test_shell::TOOLS_DIR)));

        // A stray `{:?}` of the launch prints no value of the person's.
        assert!(!format!("{launch:?}").contains("sk-test-planted"));

        // Keys and tokens left the environment for the first line; settings stayed.
        assert!(
            !launch.env.contains_key("ANTHROPIC_API_KEY")
                && !launch.env.contains_key("GATEWAY_token")
        );
        assert_eq!(
            launch.env.get("HTTPS_PROXY").map(String::as_str),
            Some("http://proxy:3128")
        );
        assert_eq!(
            launch.preamble.as_deref(),
            Some("{\"ANTHROPIC_API_KEY\":\"sk-test-planted\",\"GATEWAY_token\":\"tok-test-planted\"}\n")
        );

        // The request that leaves the shell settings out requires a sandbox and blocks the network.
        let (_dir, root, params) = request("bare", SENTINEL_COMMAND, &["agent"]);
        let launch = plan_launch(&params, &root, BTreeMap::new(), || None).unwrap();
        let policy = AgentPolicy::parse(&launch.args[2]).unwrap();

        assert!(!policy.shell.allow_unsandboxed);
        assert_eq!(policy.shell.network, NetworkTier::Off);
        assert_eq!(policy.login_path, None);
        assert_eq!(launch.preamble.as_deref(), Some("{}\n"));
    }

    /// A host built without the agent has no subcommand to start: it says so and starts nothing.
    #[cfg(not(feature = "agent"))]
    #[test]
    fn a_host_built_without_the_agent_refuses_the_sentinel() {
        let (_dir, root, params) = request("no-agent", SENTINEL_COMMAND, &["agent"]);
        let error = plan_launch(&params, &root, BTreeMap::new(), || None).unwrap_err();

        assert!(error.contains("built without"), "{error}");
    }
}
