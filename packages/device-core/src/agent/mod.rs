//! `neore-host agent`: Neore's own coding agent. It speaks ACP version 1 over standard input and output, as an agent,
//! so everything above it (the desktop manager, the permission window, the ingest) is the stack other agents use.
//! Standard output carries ACP frames and nothing else; diagnostics go to standard error.
//!
//! This module needs the `agent` feature and nothing of the paired half (`keychain`, `engine`, `store`): the build that
//! ships it still links no keyring.
//!
//! # How it starts
//!
//! `neore-host agent --policy <json>` (a starter that built the policy, the desktop's way) or
//! `neore-host agent --root <folder> ... [--allow-unsandboxed] [--secrets-stdin]` (a person's own launch, built into the
//! same policy by [`launch_policy`]). In this order, before any thread exists:
//!
//! 1. it hardens itself ([`harden`]): non-dumpable and no core dump on Linux, a debugger refused on macOS, the loader
//!    variables (`LD_*`, `DYLD_*`) removed from its environment;
//! 2. it reads the **policy** ([`crate::agent_policy`]): the approved folders, the shell policy and where its keys come
//!    from. The policy comes from the process's own launch (the `--policy` argument, or the flags and the person's
//!    user-level config file); the model and the project folder cannot touch it. A `--policy` that is not valid leaves
//!    the agent talking with **every tool refusing**. A standalone launch that has no usable folder does not start (exit
//!    2, the reason on standard error, nothing on standard output), and its `session/new` is refused for a working
//!    directory outside the approved folders, and a request for permission that goes unanswered for
//!    [`launch_policy::PERMISSION_TIMEOUT`] counts as declined;
//! 3. when the policy says `secrets: "stdin"` it reads the first line of standard input, one JSON object of names and
//!    values ([`secrets::read_preamble`]), before its ACP reader starts. The keys are held in memory only: never in the
//!    environment, a log, a recording or a session record.
//!
//! # What it reads
//!
//! Each of these comes from that line first and from the agent's own environment second (a start that does not say
//! `secrets: "stdin"`, such as a person's own launch without `--secrets-stdin`, keeps using the environment it chose):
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
//! | `NEORE_AGENT_RECORD` | a file to which every request and reply is written as JSON lines, scrubbed ([`replay`]) |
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
mod git;
mod harden;
mod launch_policy;
mod openai;
mod provider;
mod replay;
mod secrets;
mod toolkit;
mod tools;
mod trusted_config;

use std::fs::OpenOptions;
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use crate::agent_policy::{clean_path, AgentPolicy, Resolved, Secrets};
use crate::launch;
use crate::sandbox::{self, Support};
use launch_policy::{Dirs, Flags, Invocation};
use secrets::{read_preamble, Vars};

// What the binary and the tests use; the rest stays inside.
pub use acp::{read_outcome, run, Config, Outcome};
pub use anthropic::Anthropic;
pub use git::{branch as git_branch, hardened as git_hardened};
pub use openai::OpenAi;
pub use provider::{Limits, ToolSpec};
pub use replay::Recording;
#[cfg(any(test, feature = "test-support"))]
pub use replay::Replay;
pub use secrets::Scrubber;
pub use toolkit::Toolkit;
pub use tools::{Ctx, Tool};

/// The configuration the process's variables describe.
fn config_from(vars: &Vars) -> Result<Config, String> {
    let variable = |name: &str| vars.get(name);
    let mut config = Config::new(Vec::new());
    let limits = Limits {
        connect: Duration::from_secs(10),
        // Longer than the agent's own first-byte and idle limits, which are what end a call and say why.
        read: config.idle.max(config.first_byte) + Duration::from_secs(10),
        total: config.total + Duration::from_secs(10),
    };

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

    config.setup_hint = "set ANTHROPIC_API_KEY, or OPENAI_API_KEY (or OPENAI_BASE_URL for a local server) in this agent's variables".into();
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

/// Said once on a standalone start whose keys are in its environment.
const ENVIRONMENT_NOTICE: &str = "the model keys are read from this agent's environment because --secrets-stdin was not given; on macOS a command it runs may be able to read that environment, and removing a key from it later does not hide it";

/// The agent's own folder under the person's home, `~/.neore/agent`. Its `tmp` keeps what a tool result was too long to
/// carry, and a standalone start names it as the policy's data folder, so a root that holds it is refused: one
/// definition for both.
pub(crate) fn own_dir(home: &Path) -> PathBuf {
    home.join(".neore").join("agent")
}

/// What `main` runs with, from either kind of start.
struct Start {
    resolved: Result<Resolved, String>,
    login_path: Option<String>,
    keys_on_stdin: bool,
    /// What only a person's own launch turns on.
    standalone: Option<Standalone>,
}

struct Standalone {
    /// How long a request for permission waits before the call counts as declined.
    permission_timeout: Duration,
    /// How shell commands will run on this computer, for standard error.
    shell_notice: Option<String>,
}

/// A start from a starter's `--policy`: a policy that is not valid still starts the agent, with every tool refusing.
fn policy_start(text: &str) -> Start {
    match AgentPolicy::parse(text) {
        Ok(policy) => Start {
            login_path: policy.login_path.clone(),
            keys_on_stdin: policy.secrets == Some(Secrets::Stdin),
            resolved: policy.resolve(),
            standalone: None,
        },
        Err(reason) => Start {
            resolved: Err(reason),
            login_path: None,
            keys_on_stdin: false,
            standalone: None,
        },
    }
}

/// A start from a person's own flags and config file: any doubt is a refusal, never a start with the tools off.
fn standalone_start(flags: &Flags, dirs: &Dirs, support: &Support) -> Result<Start, String> {
    let policy = launch_policy::build(flags, dirs)?;
    let resolved = policy.resolve()?;
    let shell_notice = launch_policy::shell_notice(
        support,
        policy.shell.allow_unsandboxed,
        &resolved.roots,
        std::fs::canonicalize(&dirs.home).ok().as_deref(),
    );

    Ok(Start {
        resolved: Ok(resolved),
        login_path: None,
        keys_on_stdin: policy.secrets == Some(Secrets::Stdin),
        standalone: Some(Standalone {
            permission_timeout: launch_policy::PERMISSION_TIMEOUT,
            shell_notice,
        }),
    })
}

/// Turns on what only a standalone start has.
fn apply_standalone(config: &mut Config, kit: &Arc<Toolkit>, standalone: Option<&Standalone>) {
    if let Some(standalone) = standalone {
        config.admit_cwd = Some(kit.cwd_check_fn());
        config.permission_timeout = Some(standalone.permission_timeout);
    }
}

pub fn main() -> ExitCode {
    // First of all, before a key is read or a thread exists. What it could not do is said once the start is known to be a
    // real one: an answer to `--help` or a refusal to start has no use for it.
    let hardening = harden::harden();
    let arguments: Vec<String> = std::env::args().skip(2).collect();
    let start = match launch_policy::parse_args(&arguments) {
        Err(reason) => {
            eprintln!("neore-host agent: {reason}\n{}", launch_policy::USAGE);

            return ExitCode::from(2);
        }
        Ok(Invocation::Help) => {
            print!("{}", launch_policy::HELP);

            return ExitCode::SUCCESS;
        }
        Ok(Invocation::Policy(text)) => policy_start(&text),
        Ok(Invocation::Launch(flags)) => {
            match Dirs::from_env()
                .and_then(|dirs| standalone_start(&flags, &dirs, &sandbox::support()))
            {
                Ok(start) => start,
                Err(reason) => {
                    eprintln!("neore-host agent: {reason}");

                    return ExitCode::from(2);
                }
            }
        }
    };
    let Start {
        resolved,
        login_path,
        keys_on_stdin,
        standalone,
    } = start;

    for failure in hardening {
        eprintln!("neore-host agent: {failure}");
    }

    if let Some(notice) = standalone
        .as_ref()
        .and_then(|standalone| standalone.shell_notice.as_ref())
    {
        eprintln!("neore-host agent: {notice}");
    }

    let mut input = BufReader::new(io::stdin());
    let vars = if keys_on_stdin {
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

    if standalone.is_some() && !keys_on_stdin && !vars.secret_values().is_empty() {
        eprintln!("neore-host agent: {ENVIRONMENT_NOTICE}");
    }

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
    let kit = Toolkit::new(resolved, scrubber.clone());
    let mut config = match config_from(&vars) {
        Ok(config) => config,
        Err(reason) => {
            eprintln!("neore-host agent: {reason}");

            return ExitCode::from(2);
        }
    };

    config.tools = kit.tools();
    config.scrub = scrubber.clone();
    config.context = Some(kit.session_context_fn());
    apply_standalone(&mut config, &kit, standalone.as_ref());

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
    use crate::test_dir::TestDir;

    fn world(name: &str) -> (TestDir, Dirs) {
        let home = TestDir::new(name).canonical();
        let dirs = Dirs {
            config_file: home.join(".config").join("neore").join("agent.json"),
            home: home.path().to_path_buf(),
        };

        std::fs::create_dir_all(home.join("work")).unwrap();

        (home, dirs)
    }

    fn applied(start: &Start) -> Config {
        let kit = Toolkit::new(start.resolved.clone(), Scrubber::default());
        let mut config = Config::new(Vec::new());

        apply_standalone(&mut config, &kit, start.standalone.as_ref());

        config
    }

    #[test]
    fn a_launch_turns_on_the_cwd_check_and_the_permission_timeout_and_a_policy_start_does_not() {
        let (home, dirs) = world("agent-start-launch");
        let flags = Flags {
            roots: vec![home.join("work").to_string_lossy().into_owned()],
            ..Flags::default()
        };
        let none = Support::Unavailable("a test".into());
        let launch = standalone_start(&flags, &dirs, &none).unwrap();
        let config = applied(&launch);

        assert!(launch.resolved.is_ok());
        assert!(config.admit_cwd.is_some());
        assert_eq!(
            config.permission_timeout,
            Some(launch_policy::PERMISSION_TIMEOUT)
        );

        let policy =
            serde_json::json!({ "roots": [home.join("work")], "dataDir": null }).to_string();
        let desktop = policy_start(&policy);
        let config = applied(&desktop);

        assert!(desktop.resolved.is_ok());
        assert!(config.admit_cwd.is_none());
        assert_eq!(config.permission_timeout, None);

        // A policy that is not valid still starts (every tool refuses), and still waits for the person.
        let broken = policy_start("not json");
        let config = applied(&broken);

        assert!(broken.resolved.is_err());
        assert!(config.admit_cwd.is_none() && config.permission_timeout.is_none());
    }

    #[test]
    fn a_launch_with_nothing_usable_does_not_become_a_start_with_the_tools_off() {
        let (_home, dirs) = world("agent-start-none");

        assert!(standalone_start(
            &Flags::default(),
            &dirs,
            &Support::Unavailable("a test".into())
        )
        .is_err());
    }
}
