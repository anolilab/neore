//! `neore-host agent`: Neore's own coding agent. It speaks ACP version 1 over standard input and output, as an agent,
//! so everything above it (the desktop manager, the permission window, the ingest) is the stack other agents use.
//! Standard output carries ACP frames and nothing else; diagnostics go to standard error.
//!
//! This module needs the `agent` feature and nothing of the paired half (`keychain`, `engine`, `store`): the build that
//! ships it still links no keyring.
//!
//! # How it starts
//!
//! `neore-host agent [--policy <json>]`. In this order, before any thread exists:
//!
//! 1. it hardens itself ([`harden`]): non-dumpable and no core dump on Linux, a debugger refused on macOS, the loader
//!    variables (`LD_*`, `DYLD_*`) removed from its environment;
//! 2. it reads the **policy** ([`crate::agent_policy`]): the approved folders, the shell policy and where its keys come
//!    from. The policy is an argument of the process, set by whoever starts it; the model and the folder cannot touch it.
//!    Without one, or with one that is not valid, the agent still talks but **every tool refuses**;
//! 3. when the policy says `secrets: "stdin"` it reads the first line of standard input, one JSON object of names and
//!    values ([`secrets::read_preamble`]), before its ACP reader starts. The keys are held in memory only: never in the
//!    environment, a log, a recording or a session record.
//!
//! # What it reads
//!
//! Each of these comes from that line first and from the agent's own environment second (a person's own launch of the
//! agent, with no policy, keeps using the environment it chose):
//!
//! | variable | meaning |
//! | --- | --- |
//! | `ANTHROPIC_API_KEY` | the Anthropic Messages API is offered |
//! | `ANTHROPIC_BASE_URL` | its address, default `https://api.anthropic.com` (with or without `/v1`) |
//! | `OPENAI_API_KEY` | an OpenAI-compatible Chat Completions API is offered |
//! | `OPENAI_BASE_URL` | its address, default `https://api.openai.com/v1`; set alone (no key) for a local or LAN server |
//! | `NEORE_AGENT_MODEL` | a model id, `anthropic:<id>` or `openai:<id>` (a bare id when one provider is set up), for a provider with no list-models call; it leads the list |
//! | `NEORE_AGENT_PRICE` | `<input>,<output>` US dollars per million tokens: the only price a cost is computed from when the provider's list gives none |
//! | `NEORE_AGENT_CONTEXT` | the context size in tokens reported when the provider's list gives none (default 128000) |
//! | `NEORE_MODEL_ROUTE` | `gateway` asks for Neore's gateway as a model route; it takes effect only with a minted token on the first line of standard input (`NEORE_GATEWAY_TOKEN`, never from the environment) and the gateway address of the policy (`gateway.rs`) |
//! | `NEORE_AGENT_RECORD` | a file to which every request and reply is written as JSON lines, scrubbed ([`replay`]) |
//! | `NEORE_AGENT_ARMS` | a comma list of arms (eval features) to switch on, none by default (`s4a`: `apply_patch`; `s2`: notes on tool results); an unknown name ends the start. Set by whoever starts the agent: the eval |
//!
//! Without a provider the handshake still works and `session/new` fails with the ACP code `-32000` (signed out). A base
//! URL with a login, a query or a fragment is refused at start, and its text is never printed. A provider's error
//! text is reduced to its own message, without the key, before it reaches a frame or standard error.
//!
//! # What it does not do yet
//!
//! No `loadSession` (S3b), and no notes on tool results (S2).

mod acp;
mod anthropic;
mod context;
mod gateway;
mod git;
mod harden;
mod locks;
mod openai;
mod provider;
mod replay;
mod secrets;
mod toolkit;
mod tools;
#[cfg(windows)]
mod winproc;

use std::fs::OpenOptions;
use std::io::{self, BufReader};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use crate::agent_policy::{clean_path, AgentPolicy, Secrets, GATEWAY_TOKEN_NAME};
use crate::launch;
use secrets::{read_preamble, Vars};

// What the binary and the tests use; the rest stays inside.
pub use acp::{read_outcome, run, Config, Outcome};
pub use anthropic::Anthropic;
pub use git::{branch as git_branch, hardened as git_hardened};
pub use locks::Footprint;
pub use openai::OpenAi;
pub use provider::{Limits, ToolSpec};
pub use replay::Recording;
#[cfg(any(test, feature = "test-support"))]
pub use replay::Replay;
pub use secrets::Scrubber;
pub use toolkit::{Arms, Toolkit};
pub use tools::{
    Ctx, PlanEntry, PlanPriority, PlanStatus, Preview, Shown, Tool, PLAN_MAX_CHARS,
    PLAN_MAX_ENTRIES,
};

/// The configuration the process's variables describe.
///
/// `gateway_url` is the policy's: the one address a gateway token may be sent to.
fn config_from(vars: &Vars, gateway_url: Option<&str>) -> Result<Config, String> {
    let variable = |name: &str| vars.get(name);
    let mut config = Config::new(Vec::new());
    let limits = Limits {
        connect: Duration::from_secs(10),
        // Longer than the agent's own first-byte and idle limits, which are what end a call and say why.
        read: config.idle.max(config.first_byte) + Duration::from_secs(10),
        total: config.total + Duration::from_secs(10),
    };

    // The gateway route leads the list (a session that has one starts on its models) and exists only with all of: the
    // person's request, a token from the first line of standard input and the starter's address for it.
    if gateway::requested(vars) {
        match (vars.line_secret(GATEWAY_TOKEN_NAME), gateway_url) {
            (Some(token), Some(url)) => {
                let route = gateway::Gateway::new(url, token, limits)
                    .map_err(|reason| format!("the gateway route: {reason}"))?;

                config.providers.push(Arc::new(route));
            }
            _ => eprintln!(
                "neore-host agent: the gateway route was asked for (NEORE_MODEL_ROUTE=gateway) but this session was not given \
                 one; using your own keys"
            ),
        }
    }

    if let Some(key) = variable("ANTHROPIC_API_KEY") {
        let base =
            variable("ANTHROPIC_BASE_URL").unwrap_or_else(|| anthropic::DEFAULT_BASE_URL.into());
        let provider = Anthropic::new(&base, key, limits)
            .map_err(|reason| format!("ANTHROPIC_BASE_URL: {reason}"))?;

        config.providers.push(Arc::new(provider));
    }

    let (key, base) = (variable("OPENAI_API_KEY"), variable("OPENAI_BASE_URL"));

    if key.is_some() || base.is_some() {
        let base = base.unwrap_or_else(|| openai::DEFAULT_BASE_URL.into());
        let provider = OpenAi::new(&base, key, limits)
            .map_err(|reason| format!("OPENAI_BASE_URL: {reason}"))?;

        config.providers.push(Arc::new(provider));
    }

    config.setup_hint = "set ANTHROPIC_API_KEY, or OPENAI_API_KEY (or OPENAI_BASE_URL for a local server) in this agent's variables (a session may also be given the gateway route, NEORE_MODEL_ROUTE=gateway, but only some are)".into();
    config.model_hint =
        "set NEORE_AGENT_MODEL to a model id such as anthropic:<id> or openai:<id>".into();
    config.typed_model = variable("NEORE_AGENT_MODEL");

    if let Some(price) = variable("NEORE_AGENT_PRICE") {
        let (input, output) = price
            .split_once(',')
            .ok_or("NEORE_AGENT_PRICE: expected <input>,<output>")?;
        let per_token = |text: &str| {
            text.trim()
                .parse::<f64>()
                .ok()
                .filter(|value| value.is_finite() && *value >= 0.0)
                .map(|value| value / 1_000_000.0)
                .ok_or("NEORE_AGENT_PRICE: expected two numbers")
        };

        config.price = Some((per_token(input)?, per_token(output)?));
    }

    if let Some(context) = variable("NEORE_AGENT_CONTEXT") {
        config.default_context = context
            .trim()
            .parse()
            .map_err(|_| "NEORE_AGENT_CONTEXT: expected a number")?;
    }

    Ok(config)
}

/// Writes every request and reply of every provider to the file named by `NEORE_AGENT_RECORD`, scrubbed. The file is
/// private to the person (mode 0600) and is added to, never read.
fn record(config: &mut Config, path: &str, scrubber: &Scrubber) -> Result<(), String> {
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;

    let mut options = OpenOptions::new();

    options.create(true).append(true);
    #[cfg(unix)]
    options.mode(0o600);

    let file = options
        .open(path)
        .map_err(|_| "NEORE_AGENT_RECORD: the file cannot be opened".to_owned())?;
    let sink = Arc::new(std::sync::Mutex::new(file));

    struct Shared(Arc<std::sync::Mutex<std::fs::File>>);

    impl io::Write for Shared {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().write(bytes)
        }

        fn flush(&mut self) -> io::Result<()> {
            self.0.lock().unwrap().flush()
        }
    }

    config.providers = std::mem::take(&mut config.providers)
        .into_iter()
        .map(|provider| {
            Arc::new(Recording::new(
                provider,
                Box::new(Shared(Arc::clone(&sink))),
                scrubber.clone(),
            )) as Arc<dyn provider::Provider>
        })
        .collect();

    Ok(())
}

#[cfg(unix)]
const STOP_SIGNALS: &[libc::c_int] = &[libc::SIGTERM, libc::SIGHUP, libc::SIGINT];
#[cfg(not(unix))]
const STOP_SIGNALS: &[i32] = &[];

const USAGE: &str =
    "usage: neore-host agent [--policy <json>] (the model and its key come from the policy's start line or the environment)";

/// What the configuration takes from the tools and the arms the starter named: the tools, whether the calls of one reply run
/// together (the `s4b` arm), the scrubber and what a session is told of its folder. `main` calls this and a test calls it, so
/// an arm cannot be left unwired without a test failing.
fn equip(config: &mut Config, kit: &Arc<Toolkit>, scrubber: &Scrubber, arms: Arms) {
    config.tools = kit.tools();
    config.parallel = arms.parallel_calls();
    config.scrub = scrubber.clone();
    config.context = Some(kit.session_context_fn());
}

pub fn main() -> ExitCode {
    // First of all, before a key is read or a thread exists.
    for failure in harden::harden() {
        eprintln!("neore-host agent: {failure}");
    }

    let arguments: Vec<String> = std::env::args().skip(2).collect();
    let policy = match arguments.as_slice() {
        [] => Err("no policy was given".to_owned()),
        [flag, text] if flag == "--policy" => AgentPolicy::parse(text),
        _ => {
            eprintln!("{USAGE}");

            return ExitCode::from(2);
        }
    };
    let mut input = BufReader::new(io::stdin());
    let vars = if matches!(&policy, Ok(policy) if policy.secrets == Some(Secrets::Stdin)) {
        match read_preamble(&mut input) {
            Ok(vars) => vars,
            Err(reason) => {
                eprintln!("neore-host agent: {reason}");

                return ExitCode::from(2);
            }
        }
    } else {
        Vars::default()
    };

    let login_path = policy
        .as_ref()
        .ok()
        .and_then(|policy| policy.login_path.clone());
    let gateway_url = policy
        .as_ref()
        .ok()
        .and_then(|policy| policy.gateway_url.clone());
    let resolved = policy.and_then(|policy| policy.resolve());

    // The login shell's PATH the starter found (else the one this process has), without a relative entry or one inside an
    // approved folder, for the tools' commands and for git: a folder cannot put a program of its own first.
    let roots = resolved
        .as_ref()
        .map(|resolved| resolved.roots.clone())
        .unwrap_or_default();
    let path = login_path
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();

    std::env::set_var("PATH", clean_path(&path, &roots));

    if let Err(reason) = &resolved {
        eprintln!("neore-host agent: the tools are off: {reason}");
    }

    let scrubber = Scrubber::new(vars.secret_values());
    // Arms are the starter's: a name this build does not know ends the start (an eval must not run the baseline under a
    // feature's name).
    let arms = match Arms::parse(vars.get(Arms::VARIABLE).as_deref()) {
        Ok(arms) => arms,
        Err(reason) => {
            eprintln!("neore-host agent: {reason}");

            return ExitCode::from(2);
        }
    };
    let kit = Toolkit::with_arms(resolved, scrubber.clone(), arms);
    let mut config = match config_from(&vars, gateway_url.as_deref()) {
        Ok(config) => config,
        Err(reason) => {
            eprintln!("neore-host agent: {reason}");

            return ExitCode::from(2);
        }
    };

    equip(&mut config, &kit, &scrubber, arms);

    // The host stops an agent with SIGTERM (its tools' commands are in groups of their own, so they would outlive it):
    // what they started goes first.
    let stopping = Arc::clone(&kit);

    if let Err(error) = launch::exit_on_signals(STOP_SIGNALS, move || stopping.shutdown()) {
        eprintln!("neore-host agent: a stop signal is not handled: {error}");
    }

    if let Some(path) = vars.get("NEORE_AGENT_RECORD") {
        if let Err(reason) = record(&mut config, &path, &scrubber) {
            eprintln!("neore-host agent: {reason}");

            return ExitCode::from(2);
        }
    }

    run(input, io::stdout(), config);

    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    fn equipped(arms: Arms) -> Config {
        let mut config = Config::new(Vec::new());

        equip(
            &mut config,
            &Toolkit::with_arms(Err("no policy".into()), Scrubber::default(), arms),
            &Scrubber::default(),
            arms,
        );

        config
    }

    #[test]
    fn the_calls_of_a_reply_run_together_only_with_the_s4b_arm() {
        let arms = |s4a, s4b| Arms {
            s4a,
            s4b,
            ..Default::default()
        };

        assert!(!Config::new(Vec::new()).parallel);
        assert!(!equipped(Arms::default()).parallel);
        assert!(!equipped(arms(true, false)).parallel);
        assert!(equipped(arms(false, true)).parallel);
        assert!(equipped(arms(true, true)).parallel);
    }

    #[test]
    fn the_tools_and_the_context_come_with_the_arms() {
        let config = equipped(Arms::default());

        assert_eq!(config.tools.len(), 5);
        assert!(config.context.is_some());
    }

    fn vars_of(line: &str) -> Vars {
        read_preamble(&mut std::io::Cursor::new(format!("{line}\n"))).unwrap()
    }

    fn names(config: &Config) -> Vec<&str> {
        config
            .providers
            .iter()
            .map(|provider| provider.name())
            .collect()
    }

    #[test]
    fn the_gateway_leads_the_providers_when_the_request_the_token_and_the_address_all_came() {
        let both = r#"{"NEORE_GATEWAY_TOKEN":"gk_test_planted","NEORE_MODEL_ROUTE":"gateway","OPENAI_API_KEY":"sk-test-planted"}"#;
        let config = config_from(&vars_of(both), Some("https://gateway.example")).unwrap();

        assert_eq!(names(&config), ["gateway", "openai"]);
    }

    #[test]
    fn a_missing_part_leaves_the_own_keys_alone() {
        let token = r#""NEORE_GATEWAY_TOKEN":"gk_test_planted""#;
        let route = r#""NEORE_MODEL_ROUTE":"gateway""#;
        let key = r#""OPENAI_API_KEY":"sk-test-planted""#;

        for (what, line, url) in [
            (
                "no request",
                format!("{{{token},{key}}}"),
                Some("https://gateway.example"),
            ),
            (
                "another request",
                format!(r#"{{{token},"NEORE_MODEL_ROUTE":"direct",{key}}}"#),
                Some("https://gateway.example"),
            ),
            (
                "no token",
                format!("{{{route},{key}}}"),
                Some("https://gateway.example"),
            ),
            (
                "an empty token",
                format!(r#"{{"NEORE_GATEWAY_TOKEN":"  ",{route},{key}}}"#),
                Some("https://gateway.example"),
            ),
            ("no address", format!("{{{token},{route},{key}}}"), None),
        ] {
            let config = config_from(&vars_of(&line), url).unwrap();

            assert_eq!(names(&config), ["openai"], "{what}");
        }
    }
}
