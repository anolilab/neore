//! What the host starts for an agent request: the program, its arguments and environment, and for Neore's own agent the
//! first line of its standard input.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::AgentParams;
use crate::agent_policy::{
    check_gateway_start, check_sentinel, first_party, prepare, AgentPolicy, GatewayStart, Secrets,
    ShellPolicy,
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

    // Both fields or neither: the host judges the token and the address itself, whatever the desktop checked.
    let gateway = GatewayStart::from_parts(
        params.gateway_token.as_deref(),
        params.gateway_url.as_deref(),
    )?;

    if !first_party(&params.command, &params.args) {
        // A token is Neore's own agent's: handing one to any other program would put a credential in its hands.
        check_gateway_start(false, true, &env, gateway.as_ref())?;
        // Here and not on the desktop: only this machine has the files.
        crate::project_settings::check(cwd, params.trusts_project)?;

        // A host that `sshd` started has a short `PATH`, as an app from the Dock has.
        if !params.env.contains_key("PATH") {
            crate::login_path::extend_path(&mut env, cwd, login_path());
        }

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
        gateway_url: None,
    };
    let prepared = prepare(&params.args, &mut env, policy, gateway.as_ref())?;

    Ok(Launch {
        args: prepared.args,
        env,
        preamble: Some(prepared.line),
        program,
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::tests::params;
    use super::*;
    use crate::agent_policy::SENTINEL_COMMAND;
    use crate::test_dir::TestDir;

    /// A request for `command` with `args` in a shared folder of its own.
    fn request(name: &str, command: &str, args: &[&str]) -> (TestDir, PathBuf, AgentParams) {
        let base = TestDir::at(&format!("agent-launch-{name}"));
        let root = base.join("shared");

        std::fs::create_dir_all(&root).unwrap();

        let params = params(
            command,
            args,
            &root.to_string_lossy(),
            &root.to_string_lossy(),
        );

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

        // Another command is what it was: a program started as sent, with the `PATH` of the person's terminal.
        let (_dir, root, mut other) = request("other", "/opt/agent/bin/agent", &["--acp"]);
        let login = || Some("/opt/person/bin:/usr/bin".to_owned());
        let launch = plan_launch(&other, &root, person_env(), login).unwrap();

        assert_eq!(launch.env["PATH"], "/opt/person/bin:/usr/bin");

        // The person's own setting is the last word, and the shell is not asked.
        other.env.insert("PATH".to_owned(), "/opt/mine".to_owned());

        let mut env = person_env();

        env.insert("PATH".to_owned(), "/opt/mine".to_owned());

        let launch = plan_launch(&other, &root, env, || panic!("not asked")).unwrap();

        assert_eq!(launch.env["PATH"], "/opt/mine");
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

    const MINTED: &str = "gk_test_planted";
    const GATEWAY: &str = "https://gateway.example";

    fn route_env() -> BTreeMap<String, String> {
        let mut env = person_env();

        env.insert("NEORE_MODEL_ROUTE".into(), "gateway".into());
        env
    }

    #[cfg(feature = "agent")]
    #[test]
    fn a_gateway_token_goes_on_the_line_and_its_address_into_the_policy_never_into_the_environment()
    {
        let (_dir, root, mut params) = request("gateway", SENTINEL_COMMAND, &["agent"]);

        params.gateway_token = Some(MINTED.into());
        params.gateway_url = Some(GATEWAY.into());

        let launch = plan_launch(&params, &root, route_env(), || None).unwrap();

        // On the first line with the person's keys, under the one name the agent reads.
        let line: serde_json::Value =
            serde_json::from_str(launch.preamble.as_deref().unwrap()).unwrap();

        assert_eq!(line["NEORE_GATEWAY_TOKEN"], MINTED);
        assert_eq!(line["ANTHROPIC_API_KEY"], "sk-test-planted");

        // Nowhere else: not the environment, not the arguments (the policy holds the address), not a Debug.
        assert!(launch.env.values().all(|value| !value.contains(MINTED)));
        assert!(launch
            .env
            .keys()
            .all(|name| !name.eq_ignore_ascii_case("NEORE_GATEWAY_TOKEN")));
        assert!(launch.args.iter().all(|arg| !arg.contains(MINTED)));
        assert!(!format!("{launch:?}").contains(MINTED));
        assert_eq!(
            AgentPolicy::parse(&launch.args[2])
                .unwrap()
                .gateway_url
                .as_deref(),
            Some(GATEWAY)
        );
        // The route variable is a setting: it stays.
        assert_eq!(
            launch.env.get("NEORE_MODEL_ROUTE").map(String::as_str),
            Some("gateway")
        );
    }

    #[cfg(feature = "agent")]
    #[test]
    fn a_gateway_token_the_host_cannot_vouch_for_is_refused_naming_nothing() {
        let own = |token: Option<&str>, url: Option<&str>, env: BTreeMap<String, String>| {
            let (_dir, root, mut params) = request("gateway-refused", SENTINEL_COMMAND, &["agent"]);

            params.gateway_token = token.map(str::to_owned);
            params.gateway_url = url.map(str::to_owned);

            plan_launch(&params, &root, env, || None)
        };

        // The control: both, and the route chosen, is a launch.
        assert!(own(Some(MINTED), Some(GATEWAY), route_env()).is_ok());

        for (what, result) in [
            (
                "a token with no address",
                own(Some(MINTED), None, route_env()),
            ),
            (
                "an address with no token",
                own(None, Some(GATEWAY), route_env()),
            ),
            (
                "the route not chosen",
                own(Some(MINTED), Some(GATEWAY), person_env()),
            ),
            (
                "an address that is not https",
                own(Some(MINTED), Some("http://gateway.example"), route_env()),
            ),
            (
                "an address with a path",
                own(
                    Some(MINTED),
                    Some("https://gateway.example/v1"),
                    route_env(),
                ),
            ),
            (
                "a token with a space",
                own(Some("gk_test planted"), Some(GATEWAY), route_env()),
            ),
            (
                "a token too short",
                own(Some("gk"), Some(GATEWAY), route_env()),
            ),
        ] {
            let error = result.unwrap_err();

            assert!(
                !error.contains(MINTED) && !error.contains("gk_test"),
                "{what}: {error}"
            );
        }
    }

    #[test]
    fn a_gateway_token_is_refused_for_any_program_but_neores_own_agent() {
        let (_dir, root, mut params) = request("gateway-other", "/opt/agent/bin/agent", &["--acp"]);

        params.gateway_token = Some(MINTED.into());
        params.gateway_url = Some(GATEWAY.into());

        let error = plan_launch(&params, &root, route_env(), || panic!("not asked")).unwrap_err();

        assert!(error.contains("only for Neore's own agent"), "{error}");
        assert!(!error.contains(MINTED));

        // Either half alone is refused too: nothing of it is quietly dropped.
        params.gateway_url = None;
        assert!(plan_launch(&params, &root, route_env(), || panic!("not asked")).is_err());
    }

    #[test]
    fn the_start_request_carries_the_token_in_fields_of_its_own() {
        let params: AgentParams = serde_json::from_value(serde_json::json!({
            "args": ["agent"], "command": SENTINEL_COMMAND, "cwd": "/srv/app", "env": {}, "roots": ["/srv"],
            "gatewayToken": MINTED, "gatewayUrl": GATEWAY,
        }))
        .unwrap();

        assert_eq!(params.gateway_token.as_deref(), Some(MINTED));
        assert_eq!(params.gateway_url.as_deref(), Some(GATEWAY));
        // A request from an older desktop has neither.
        let older: AgentParams = serde_json::from_value(serde_json::json!({
            "args": ["agent"], "command": SENTINEL_COMMAND, "cwd": "/srv/app", "roots": ["/srv"],
        }))
        .unwrap();

        assert!(older.gateway_token.is_none() && older.gateway_url.is_none());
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
