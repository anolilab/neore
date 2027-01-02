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
//! | `NEORE_AGENT_PRICE` | `<input>,<output>` US dollars per million tokens: the price a cost is computed from when the provider's list gives none; with arm `s3a` it also goes before the catalog's price (`model-catalog.json`) |
//! | `NEORE_AGENT_CACHE_PRICE` | `<read>,<write>` US dollars per million tokens for what a provider's prompt cache serves and takes: it goes before the cache prices of the list the model's price came from (the gateway's, or with arm `s3a` the catalog's); where neither has one, those tokens are priced at the input rate and the usage update says so. A cost the provider states for a call goes before every price |
//! | `NEORE_AGENT_CONTEXT` | the context size in tokens the agent reports and holds its thresholds to; named, it goes before the provider's own figure for the model and before the model catalog's window (`catalog.rs`); not named, the provider's list gives it, then the catalog (arm `s3a`), then 128000 |
//! | `NEORE_MODEL_ROUTE` | `gateway` asks for Neore's gateway as a model route; it takes effect only with a minted token on the first line of standard input (`NEORE_GATEWAY_TOKEN`, never from the environment) and the gateway address of the policy (`gateway.rs`) |
//! | `NEORE_AGENT_RECORD` | a file to which every request and reply is written as JSON lines, scrubbed ([`replay`]) |
//! | `NEORE_AGENT_SESSIONS_DIR` | an absolute folder for saved sessions instead of the person's own (`agent_sessions`); a starter's choice (the eval, a test) |
//! | `NEORE_AGENT_ARMS` | a comma list of arms (eval features) to switch on, none by default (`s2`: notes on tool results, `toolkit/notes.rs`; `s3a`: folding, compaction, prompt-cache markers, a cap on tool results, the model catalog and, with a folder for saved sessions, the `recall` tool and handles on results: `acp/fold.rs`, `toolkit/spill.rs`, `catalog.rs`; `s4a`: `apply_patch`, `search`, `find_files`, `outline`, `plan`; `s4b`: `process` and the calls of one reply run together; `s6`: the loop guard, `loop_guard.rs`; `s7`: the closing check, one more paragraph in the system prompt, `acp/session.rs`; `s10`: the project's instruction files read again when one changed, `acp/refresh.rs`; `s11`: a message sent while a turn runs is added at the next safe point, `neore/steer`, `acp/steer.rs`; `s12`: the project's own `oxfmt` or `prettier` runs on a file after an edit has written it, for the command the person was shown, `toolkit/format.rs`); an unknown name ends the start. Set by whoever starts the agent: the eval, a standalone launch, or, for `s11` alone, the person's switch in the device window (`agent_steering`; `acp.rs#first_party_launch`) |
//!
//! Without a provider the handshake still works and `session/new` fails with the ACP code `-32000` (signed out). A base
//! URL with a login, a query or a fragment is refused at start, and its text is never printed. A provider's error
//! text is reduced to its own message, without the key, before it reaches a frame or standard error.
//!
//! # Saved sessions
//!
//! A session is saved from its first prompt as an append-only record on this machine (`acp/saved.rs`, in the folder of
//! `agent_sessions::Folder::default_location`), and the agent offers `loadSession`: `session/load` replays the whole
//! conversation and goes on from it. The record is removed after 30 days without a write, at every start.
//!
//! # What it does not do yet
//!
//! No notes on tool results unless the arm `s2` is on (`toolkit/notes.rs`).

mod acp;
mod anthropic;
mod arms;
mod catalog;
mod connected;
mod context;
mod gateway;
mod git;
mod harden;
mod launch_policy;
mod locks;
mod loop_guard;
mod openai;
mod provider;
mod repair;
mod replay;
mod retry;
mod secrets;
mod toolkit;
mod tools;
mod trusted_config;
#[cfg(windows)]
mod winproc;

use std::fs::OpenOptions;
use std::io::{self, BufReader};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use crate::agent_policy::{clean_path, AgentPolicy, Resolved, Secrets, GATEWAY_TOKEN_NAME};
use crate::agent_sessions;
use crate::launch;
use crate::sandbox::Support;
use launch_policy::{Dirs, Flags, Invocation};
use secrets::{read_preamble, Vars};

// What the binary and the tests use; the rest stays inside.
pub use acp::{read_outcome, run, Config, ContextPolicy, Outcome, Recall};
pub use anthropic::Anthropic;
pub use arms::Arms;
pub use catalog::{Catalog, Known};
pub use git::{branch as git_branch, hardened as git_hardened};
pub use locks::Footprint;
pub use openai::OpenAi;
pub use provider::{Limits, ToolSpec};
pub use replay::Recording;
#[cfg(any(test, feature = "test-support"))]
pub use replay::Replay;
pub use secrets::Scrubber;
pub use toolkit::Toolkit;
pub use tools::{
    Ctx, PendingStop, PlanEntry, PlanPriority, PlanStatus, Preview, ProcessView, Shown, Tool,
    PLAN_MAX_CHARS, PLAN_MAX_ENTRIES,
};

/// Two prices in US dollars per million tokens (`shape` names them), as dollars per token.
fn per_million(name: &str, shape: &str, text: &str) -> Result<(f64, f64), String> {
    let (first, second) = text
        .split_once(',')
        .ok_or_else(|| format!("{name}: expected {shape}"))?;
    let per_token = |text: &str| {
        text.trim()
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite() && *value >= 0.0)
            .map(|value| value / 1_000_000.0)
            .ok_or_else(|| format!("{name}: expected two numbers"))
    };

    Ok((per_token(first)?, per_token(second)?))
}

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
        config.price = Some(per_million(
            "NEORE_AGENT_PRICE",
            "<input>,<output>",
            &price,
        )?);
    }

    if let Some(price) = variable("NEORE_AGENT_CACHE_PRICE") {
        config.cache_price = Some(per_million(
            "NEORE_AGENT_CACHE_PRICE",
            "<read>,<write>",
            &price,
        )?);
    }

    if let Some(context) = variable("NEORE_AGENT_CONTEXT") {
        config.default_context = context
            .trim()
            .parse()
            .map_err(|_| "NEORE_AGENT_CONTEXT: expected a number")?;
        config.default_context_named = true;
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

/// Where saved sessions go: `NEORE_AGENT_SESSIONS_DIR` (a starter's choice: the eval, a test), else the person's folder
/// (`agent_sessions::Folder::default_location`), else none, and then the agent saves nothing and does not offer `loadSession`.
fn saved_sessions(vars: &Vars) -> Result<Option<agent_sessions::Folder>, String> {
    agent_sessions::Folder::choose(vars.get(agent_sessions::FOLDER_VARIABLE).as_deref())
}

#[cfg(unix)]
const STOP_SIGNALS: &[libc::c_int] = &[libc::SIGTERM, libc::SIGHUP, libc::SIGINT];
#[cfg(not(unix))]
const STOP_SIGNALS: &[i32] = &[];

/// Said once on a standalone start whose keys are in its environment.
const ENVIRONMENT_NOTICE: &str = "the model keys are read from this agent's environment because --secrets-stdin was not given; on macOS a command it runs may be able to read that environment, and removing a key from it later does not hide it";

/// What `main` runs with, from either kind of start.
struct Start {
    resolved: Result<Resolved, String>,
    login_path: Option<String>,
    /// The agent's own data folder, where the Windows confinement keeps its journal.
    data_dir: Option<String>,
    /// The one address a gateway token may be sent to: a starter's policy names it, a person's own launch never does.
    gateway_url: Option<String>,
    keys_on_stdin: bool,
    /// What only a person's own launch turns on.
    standalone: Option<Standalone>,
}

struct Standalone {
    /// How long a request for permission waits before the call counts as declined.
    permission_timeout: Duration,
    /// What the notice of how shell commands will run needs besides the computer's sandbox: the notice itself is made once
    /// the tools' own decision is known (on Windows that is after the confinement is set up, never before).
    notice: ShellNotice,
}

struct ShellNotice {
    allow_unsandboxed: bool,
    roots: Vec<PathBuf>,
    home: Option<PathBuf>,
}

impl Standalone {
    /// How shell commands will run on a computer whose sandbox for these tools is `support` (see [`launch_policy::shell_notice`]).
    fn shell_notice(&self, support: &Support) -> Option<String> {
        launch_policy::shell_notice(
            support,
            self.notice.allow_unsandboxed,
            &self.notice.roots,
            self.notice.home.as_deref(),
        )
    }
}

/// A start from a starter's `--policy`: a policy that is not valid still starts the agent, with every tool refusing.
fn policy_start(text: &str) -> Start {
    match AgentPolicy::parse(text) {
        Ok(policy) => Start {
            login_path: policy.login_path.clone(),
            data_dir: policy.data_dir.clone(),
            gateway_url: policy.gateway_url.clone(),
            keys_on_stdin: policy.secrets == Some(Secrets::Stdin),
            resolved: policy.resolve(),
            standalone: None,
        },
        Err(reason) => Start {
            resolved: Err(reason),
            login_path: None,
            data_dir: None,
            gateway_url: None,
            keys_on_stdin: false,
            standalone: None,
        },
    }
}

/// A start from a person's own flags and config file: any doubt is a refusal, never a start with the tools off.
fn standalone_start(flags: &Flags, dirs: &Dirs) -> Result<Start, String> {
    let policy = launch_policy::build(flags, dirs)?;
    let resolved = policy.resolve()?;
    let notice = ShellNotice {
        allow_unsandboxed: policy.shell.allow_unsandboxed,
        roots: resolved.roots.clone(),
        home: std::fs::canonicalize(&dirs.home).ok(),
    };

    Ok(Start {
        resolved: Ok(resolved),
        login_path: None,
        data_dir: policy.data_dir.clone(),
        gateway_url: None,
        keys_on_stdin: policy.secrets == Some(Secrets::Stdin),
        standalone: Some(Standalone {
            permission_timeout: launch_policy::PERMISSION_TIMEOUT,
            notice,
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

/// What the configuration takes from the tools and the arms the starter named: the tools, whether the calls of one reply run
/// together (the `s4b` arm), the scrubber and what a session is told of its folder. `main` calls this and a test calls it, so
/// an arm cannot be left unwired without a test failing.
fn equip(config: &mut Config, kit: &Arc<Toolkit>, scrubber: &Scrubber, arms: Arms) {
    config.tools = kit.tools();
    config.parallel = arms.parallel_calls();
    config.loop_guard = arms.s6;
    config.closing_check = arms.s7;
    config.steering = arms.s11;
    config.cache = arms.s3a;
    config.context_policy = arms.s3a.then(ContextPolicy::default);
    config.scrub = scrubber.clone();
    config.context = Some(kit.session_context_fn());
    config.instruction_stamp = arms.s10.then(|| kit.instruction_stamp_fn());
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
            match Dirs::from_env().and_then(|dirs| standalone_start(&flags, &dirs)) {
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
        data_dir,
        gateway_url,
        keys_on_stdin,
        standalone,
    } = start;

    // The start is real: what hardening could not do is said once, with the reason (`harden.rs` prints nothing itself).
    for failure in hardening {
        eprintln!("neore-host agent: {failure}");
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

    // Windows: where the tools are confined and by what, and what a crashed session left undone, before any tool can run.
    let confinement = windows_confinement(data_dir.as_deref(), &roots);

    // How shell commands will run, from the decision the tools themselves take (`actions::support_for`): after the confinement
    // is set up, since on Windows the sandbox is whatever it decided (asked earlier, the process would cache "none").
    if let (Some(standalone), Ok(resolved)) = (&standalone, &resolved) {
        if let Some(notice) =
            standalone.shell_notice(&crate::actions::support_for(&resolved.confinement))
        {
            eprintln!("neore-host agent: {notice}");
        }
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
    config.confinement = confinement;

    apply_standalone(&mut config, &kit, standalone.as_ref());

    // Leftovers of agents that ended without cleaning up go by age, whatever arms are on: `bash` keeps its cut output there
    // too. A running agent's folder is never one (its process is alive), this one's included.
    Toolkit::sweep_stale_scratch();

    // Saved sessions (`acp/saved.rs`): the person's own folder, or the one the starter names. The retention cap is applied here,
    // at every start, whatever else is on.
    match saved_sessions(&vars) {
        Ok(folder) => {
            if let Some(folder) = &folder {
                folder.sweep(std::time::SystemTime::now(), agent_sessions::RETENTION);
            }

            // The tool that reads a folded or summarised result back from the record (arm `s3a`; `acp/recall.rs`).
            if let (true, true, Some(folder)) = (arms.s3a, kit.active().is_ok(), &folder) {
                config
                    .tools
                    .push(Arc::new(Recall::new(folder.clone(), scrubber.clone())));
            }

            config.sessions = folder;
        }
        Err(reason) => {
            eprintln!("neore-host agent: {reason}");

            return ExitCode::from(2);
        }
    }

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

    // `run` ends the tools when it returns (`Toolkit::shutdown`), which also ends the Windows session: its changes to the
    // person's folders are undone before the process ends, and a crash is undone at the next start.
    run(input, io::stdout(), config);

    ExitCode::SUCCESS
}

/// Sets the Windows confinement up (its launcher is this program, its journal lives in the app's data folder), undoes what a
/// session that crashed left, and says on standard error and in the handshake whether the tools are confined. Nothing on
/// other platforms.
fn windows_confinement(data_dir: Option<&str>, roots: &[std::path::PathBuf]) -> Option<String> {
    if !cfg!(windows) {
        return None;
    }

    if let (Ok(launcher), Some(data_dir)) = (std::env::current_exe(), data_dir) {
        crate::winconfine::configure(crate::winconfine::Config {
            launcher,
            data_dir: data_dir.into(),
        });
    }

    let recovery = crate::winconfine::recover();

    for line in &recovery.lines {
        eprintln!("neore-host agent: confinement recovery: {line}");
    }

    // Which of the approved folders the sandbox cannot reach is said here, when they are approved, not only when the first command in
    // one fails.
    let notice = crate::winconfine::notice(&recovery, roots);

    if let Some(notice) = &notice {
        eprintln!("neore-host agent: {notice}");
    }

    notice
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
    fn the_closing_check_is_on_only_with_the_s7_arm() {
        assert!(!Config::new(Vec::new()).closing_check);
        assert!(!equipped(Arms::default()).closing_check);
        assert!(!equipped(Arms::parse(Some("s2,s3a,s4a,s4b,s6")).unwrap()).closing_check);
        assert!(equipped(Arms::parse(Some("s7")).unwrap()).closing_check);
    }

    #[test]
    fn the_instruction_files_are_read_again_only_with_the_s10_arm() {
        assert!(Config::new(Vec::new()).instruction_stamp.is_none());
        assert!(equipped(Arms::default()).instruction_stamp.is_none());
        assert!(equipped(Arms::parse(Some("s2,s3a,s4a,s4b,s6,s7")).unwrap())
            .instruction_stamp
            .is_none());
        assert!(equipped(Arms::parse(Some("s10")).unwrap())
            .instruction_stamp
            .is_some());
    }

    #[test]
    fn steering_is_on_only_with_the_s11_arm() {
        assert!(!Config::new(Vec::new()).steering);
        assert!(!equipped(Arms::default()).steering);
        assert!(!equipped(Arms::parse(Some("s2,s3a,s4a,s4b,s6,s7,s10")).unwrap()).steering);
        assert!(equipped(Arms::parse(Some("s11")).unwrap()).steering);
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

    use crate::test_dir::TestDir;

    fn world(name: &str) -> (TestDir, Dirs) {
        let home = TestDir::new(name).canonical();
        let dirs = Dirs {
            config_file: home.join(".config").join("neore").join("agent.json"),
            data_dir: home.join(".neore").join("agent"),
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
        let launch = standalone_start(&flags, &dirs).unwrap();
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

        assert!(standalone_start(&Flags::default(), &dirs).is_err());
    }

    #[test]
    fn the_notice_of_a_launch_is_made_from_the_sandbox_the_caller_names() {
        let (home, dirs) = world("agent-start-notice");
        let flags = Flags {
            roots: vec![home.join("work").to_string_lossy().into_owned()],
            ..Flags::default()
        };
        let launch = standalone_start(&flags, &dirs).unwrap();
        let standalone = launch.standalone.as_ref().unwrap();

        // The same start on a computer with no sandbox for the tools, and on one that has it: nothing about the notice was
        // fixed when the start was parsed.
        assert!(standalone
            .shell_notice(&Support::Unavailable("a test".into()))
            .is_some_and(|notice| notice.contains("refused")));
        assert!(!standalone
            .shell_notice(&Support::Available("a test".into()))
            .is_some_and(|notice| notice.contains("refused") || notice.contains("NO sandbox")));
    }
}
