//! What a device does for one call, minus the decision to do it: `fs_list`, `fs_read`, `fs_write`,
//! `shell_run` and local MCP calls, planned from explicit inputs (the shared folders, the shell policy)
//! and run. Nothing here knows about pairing, envelopes, approvals or the keychain.
//!
//! Two callers share it. The desktop engine (`engine.rs`) verifies the signed call and asks the person
//! first. `neore-host` (`host.rs`) receives an action the desktop already approved and trusts exactly that
//! pipe. Both plan against the shared folders and the sandbox of the machine they run on.

use std::fs as stdfs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

use crate::fs;
use crate::mcp::{McpManager, McpServerConfig};
use crate::protect::Protect;
use crate::sandbox;
use crate::shell;

/// Output cap for every result; the backend re-caps anyway.
pub const MAX_OUTPUT_BYTES: usize = 64 * 1024;
pub const SHELL_DEFAULT_TIMEOUT: Duration = Duration::from_secs(60);
pub const SHELL_MAX_TIMEOUT: Duration = Duration::from_secs(600);
/// Shared folders a device accepts.
pub const MAX_ROOTS: usize = 20;
const MCP_CALL_TIMEOUT: Duration = Duration::from_secs(120);

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Caps text at `max` bytes of UTF-8 without splitting a character.
pub fn cap_utf8(text: &str, max: usize) -> (String, bool) {
    if text.len() <= max {
        return (text.to_owned(), false);
    }

    let mut end = max;

    while !text.is_char_boundary(end) {
        end -= 1;
    }

    (text[..end].to_owned(), true)
}

/// The last `max` bytes of `text`, starting on a character.
pub fn tail_utf8(text: &str, max: usize) -> &str {
    let mut start = text.len().saturating_sub(max);

    while !text.is_char_boundary(start) {
        start += 1;
    }

    &text[start..]
}

pub fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

/// Why a canonical folder may not be shared, if it may not. The sandbox re-allows
/// reads and writes under every root, so a root holding `$HOME` would expose
/// `~/.ssh` and friends. A root INSIDE home is the user's choice.
pub(crate) fn refused_root(path: &Path, home: Option<&Path>) -> Option<&'static str> {
    if path.parent().is_none() {
        return Some("sharing a whole drive is not allowed");
    }

    home.filter(|home| crate::protect::is_below(home, path))
        .map(|_| "sharing your home folder or one of its parents is not allowed")
}

pub(crate) fn canonical_home() -> Option<PathBuf> {
    sandbox::home().and_then(|home| stdfs::canonicalize(home).ok())
}

/// Whether `root` lies in another shared folder and is reached through a link there. Whoever can write in the outer folder can
/// put such a link in the inner one's place, so it says nothing about what was shared. A link outside every
/// shared folder is the person's own.
fn swapped_inside(root: &str, roots: &[String]) -> bool {
    roots
        .iter()
        .filter(|outer| *outer != root)
        .filter_map(|outer| Some((outer, Path::new(root).strip_prefix(outer).ok()?)))
        .any(
            |(outer, rest)| match (stdfs::canonicalize(root), stdfs::canonicalize(outer)) {
                (Ok(real), Ok(outer)) => real != outer.join(rest),
                _ => true,
            },
        )
}

/// The shared roots that still exist, canonicalised, and that the home guard allows.
pub fn shareable_roots(roots: &[String]) -> Vec<PathBuf> {
    let home = canonical_home();
    let roots: Vec<String> = roots
        .iter()
        .filter(|root| !swapped_inside(root, roots))
        .cloned()
        .collect();

    fs::canonical_roots(&roots)
        .into_iter()
        .filter(|root| refused_root(root, home.as_deref()).is_none())
        .collect()
}

/// What `shell_run` takes from the owner's settings besides the folders. The default is the safe one: a
/// sandbox is required and the network is off.
#[derive(Clone, Copy, Debug, Default)]
pub struct ShellSettings {
    /// The owner turned OFF "Require sandbox for shell commands".
    pub allow_unsandboxed: bool,
    /// How far the owner lets shell commands reach into the network.
    pub network: sandbox::NetworkTier,
}

/// A call about the commands running in the background (`jobs.rs`, desktop only).
#[derive(PartialEq, Eq)]
pub enum JobCall {
    Read {
        id: String,
        wait: Duration,
    },
    Stop {
        id: String,
    },
    /// Every command of the calling chat: the backend's own stop of a run.
    StopChat,
}

/// Extra confinement a caller may choose for the built-in tools, at plan time: what it needs at run time rides on the
/// planned [`Action`] (`Action::Write::rules`, `Action::Shell::clear_env` and the policy), so `run` honours it with no
/// second argument. **Every option is off in `Confinement::default()`, and every existing caller (the chat-side
/// tools, `neore-host`) uses it**, so they behave exactly as before; only the first-party agent's tool path and a machine
/// paired by code (`headless/`) turn options on.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Confinement {
    /// Clear the environment of a shell command that runs without a sandbox (a sandboxed one is cleared anyway). It
    /// can only tighten.
    pub clear_env: bool,
    /// [`sandbox::Policy::hide_processes`] for a sandboxed shell command.
    pub hide_processes: bool,
    /// [`sandbox::Policy::own_git_config`] for a sandboxed shell command: `git` finds an empty global configuration of the run's
    /// own instead of a refusal where the home folder is hidden.
    pub own_git_config: bool,
    /// [`sandbox::Policy::isolate_ipc`] for a sandboxed shell command.
    pub isolate_ipc: bool,
    /// `Some` turns protected paths on ([`Protect`], whose roots are the planned folders) with these extra files, the
    /// absolute canonical paths of e.g. the agent's settings file: for a sandboxed shell command by the macOS profile
    /// ([`sandbox::Policy::protect`]), for the file tools by [`fs::WriteRules::protect`] on every platform.
    pub protect_files: Option<Vec<PathBuf>>,
    /// [`fs::WriteRules::refuse_hard_links`] for `fs_write`.
    pub refuse_hard_links: bool,
    /// The shell a command line goes to on Windows (nothing elsewhere): the first-party agent asks for PowerShell, every
    /// other caller keeps `cmd`.
    pub dialect: shell::Dialect,
    /// Refuse a shell command that cannot be put in a job that ends it with its tree ([`shell::RunOptions::require_job`]):
    /// a containment rule of the first-party agent's tool path, not something its choice of shell implies.
    pub require_job: bool,
    /// Tests only: plan as on a computer that has no sandbox, so a test can reach the unsandboxed path (and the refusal
    /// where "Require sandbox" is on) on one that has.
    #[cfg(any(test, feature = "test-support"))]
    pub pretend_no_sandbox: bool,
}

impl Confinement {
    fn protect(&self, roots: &[PathBuf]) -> Option<Protect> {
        self.protect_files.as_ref().map(|files| Protect {
            files: files.clone(),
            roots: roots.to_vec(),
        })
    }

    pub(crate) fn write_rules(&self, roots: &[PathBuf]) -> fs::WriteRules {
        fs::WriteRules {
            protect: self.protect(roots),
            refuse_hard_links: self.refuse_hard_links,
        }
    }
}

/// One call, planned and checked before the user is asked, so the prompt shows
/// exactly what will run (resolved paths, the command, the folder).
#[derive(PartialEq)]
pub enum Action {
    /// The skills in the home folder, desktop only: [`crate::computer_skills`].
    ComputerSkills(crate::computer_skills::Request),
    /// The global instruction files, desktop only: [`crate::global_instructions`].
    GlobalInstructions(crate::global_instructions::Request),
    List(PathBuf),
    Read(PathBuf),
    Write {
        content: String,
        /// What the file must still be when it is replaced: as it was when the write was planned, or as the caller read it.
        expected: fs::Expected,
        overwrite: bool,
        path: PathBuf,
        /// The caller's extra rules, checked again when it runs; the default adds none.
        rules: fs::WriteRules,
    },
    Shell {
        command: String,
        cwd: PathBuf,
        /// Clear the environment although there is no sandbox ([`Confinement::clear_env`]).
        clear_env: bool,
        /// The shell on Windows ([`Confinement::dialect`]).
        dialect: shell::Dialect,
        /// [`Confinement::require_job`].
        require_job: bool,
        /// `None` = unsandboxed, which the user allowed.
        sandbox: Option<sandbox::Policy>,
        /// The person turned "Require sandbox" off: where a sandbox that was there at planning cannot be set up when the command
        /// starts (Windows: a folder too large to check for links, a second agent holding the confinement), it runs without one and
        /// says so, instead of being refused with advice that changes nothing. Never set where the setting is on.
        allow_unsandboxed: bool,
        /// The prompt's line about the sandbox.
        sandbox_note: String,
        timeout: Duration,
    },
    Job(JobCall),
    /// What the desktop app shows and drives itself (the browser panel, the simulators): [`crate::panel_call`].
    Panel(crate::panel_call::PanelRequest),
    Mcp {
        arguments: Value,
        read_only: bool,
        /// `None` = unsandboxed, which the user allowed.
        sandbox: Option<sandbox::Policy>,
        /// The prompt's line about the sandbox and the server's network tier.
        sandbox_note: String,
        server: McpServerConfig,
        tool: String,
    },
}

impl Action {
    /// A shell action's command, folder and how it is started (`None` for any other action): the one place a plan's options
    /// become a start, for a command run to its end and one kept running alike.
    pub fn shell_start(&self) -> Option<(&str, &Path, shell::SpawnSpec<'_>)> {
        match self {
            Action::Shell {
                command,
                cwd,
                clear_env,
                dialect,
                require_job,
                sandbox,
                allow_unsandboxed,
                ..
            } => Some((
                command,
                cwd,
                shell::SpawnSpec {
                    sandbox: sandbox.as_ref(),
                    clear_env: *clear_env,
                    dialect: *dialect,
                    require_job: *require_job,
                    fallback_unsandboxed: *allow_unsandboxed,
                },
            )),
            _ => None,
        }
    }

    pub fn read_only(&self) -> bool {
        match self {
            Action::ComputerSkills(_)
            | Action::GlobalInstructions(_)
            | Action::List(_)
            | Action::Read(_) => true,
            Action::Write { .. } | Action::Shell { .. } => false,
            Action::Job(call) => matches!(call, JobCall::Read { .. }),
            Action::Panel(request) => request.read_only,
            Action::Mcp { read_only, .. } => *read_only,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Action::ComputerSkills(_)
            | Action::GlobalInstructions(_)
            | Action::List(_)
            | Action::Read(_)
            | Action::Write { .. } => "fs",
            Action::Shell { .. } | Action::Job(_) => "shell",
            Action::Panel(request) => request.surface.kind(),
            Action::Mcp { .. } => "mcp",
        }
    }

    /// [`Action::detail`] of a shell command that may stay running; `now` when it was asked to start that way.
    pub fn background_detail(&self, now: bool) -> Option<String> {
        let Action::Shell {
            command,
            cwd,
            sandbox_note,
            timeout,
            ..
        } = self
        else {
            return None;
        };
        let when = if now {
            "keeps running in the background after the answer, at most 12 hours".to_owned()
        } else {
            format!(
                "moves to the background after at most {} s, and runs at most 30 minutes",
                timeout.as_secs()
            )
        };

        Some(format!(
            "{sandbox_note}\n\nRun in {} ({when}):\n{command}",
            cwd.display()
        ))
    }

    pub fn detail(&self) -> String {
        match self {
            Action::ComputerSkills(request) => request.detail(),
            Action::GlobalInstructions(request) => request.detail(),
            Action::List(path) => format!("List the folder {}", path.display()),
            Action::Read(path) => format!("Read the file {}", path.display()),
            Action::Write {
                content,
                overwrite,
                path,
                ..
            } => format!(
                "{} {} ({} bytes):\n{}",
                if *overwrite { "Overwrite" } else { "Create" },
                path.display(),
                content.len(),
                cap_utf8(content, 2000).0
            ),
            Action::Shell {
                command,
                cwd,
                sandbox_note,
                timeout,
                ..
            } => {
                format!(
                    "{sandbox_note}\n\nRun in {} (stops after {} s):\n{command}",
                    cwd.display(),
                    timeout.as_secs()
                )
            }
            Action::Job(JobCall::Read { id, .. }) => {
                format!("Read the output of the background command {id}")
            }
            Action::Job(JobCall::Stop { id }) => format!("Stop the background command {id}"),
            Action::Job(JobCall::StopChat) => "Stop this chat's background commands".to_owned(),
            // The desktop words it from what is on screen (`engine/panel.rs`).
            Action::Panel(request) => format!("Use {} ({})", request.surface.name(), request.tool),
            Action::Mcp {
                arguments,
                sandbox_note,
                server,
                tool,
                ..
            } => {
                format!(
                    "{sandbox_note}\n\nCall {tool} on the local MCP server \"{}\" ({} {})",
                    server.name,
                    server.command,
                    server.args.join(" ")
                ) + &format!(
                    "\n{}",
                    serde_json::to_string_pretty(arguments).unwrap_or_default()
                )
            }
        }
    }
}

fn string_arg<'a>(input: &'a Value, key: &str) -> Option<&'a str> {
    input.get(key).and_then(Value::as_str)
}

/// Plans one of the four built-in tools against `roots` (already [`shareable_roots`]). `None` when `tool` is
/// not a built-in one: the engine then looks for an MCP tool of that name, a host has no other.
pub fn plan_builtin(
    tool: &str,
    input: &Value,
    roots: &[PathBuf],
    shell: ShellSettings,
) -> Option<Result<Action, String>> {
    plan_builtin_with(tool, input, roots, shell, &Confinement::default())
}

/// [`plan_builtin`] with the caller's extra confinement. A protected `fs_write` path is refused here, before anyone is
/// asked, and again when it runs.
pub fn plan_builtin_with(
    tool: &str,
    input: &Value,
    roots: &[PathBuf],
    shell: ShellSettings,
    confinement: &Confinement,
) -> Option<Result<Action, String>> {
    Some(match tool {
        "fs_list" => {
            fs::resolve_existing(string_arg(input, "path").unwrap_or(""), roots).map(Action::List)
        }
        "fs_read" => string_arg(input, "path")
            .ok_or_else(|| "path is required".to_owned())
            .and_then(|path| fs::resolve_existing(path, roots))
            .map(Action::Read),
        "fs_write" => plan_write(input, roots, confinement),
        "shell_run" => plan_shell(input, roots, shell, confinement),
        _ => return None,
    })
}

fn plan_write(
    input: &Value,
    roots: &[PathBuf],
    confinement: &Confinement,
) -> Result<Action, String> {
    // The content is checked before the path, so a call missing both reports the content.
    let content = string_arg(input, "content")
        .ok_or("content is required")?
        .to_owned();
    let overwrite = input
        .get("overwrite")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let path = fs::resolve_for_write(string_arg(input, "path").ok_or("path is required")?, roots)?;

    let rules = confinement.write_rules(roots);

    fs::refuse_protected(&path, &rules)?;

    // As it is now, before the person is asked: what they approve is the change to this file, not to what it may become.
    let expected = if overwrite {
        fs::expectation(roots, &path)
    } else {
        fs::Expected::Any
    };

    Ok(Action::Write {
        content,
        expected,
        overwrite,
        path,
        rules,
    })
}

/// Whether this computer can sandbox, as `confinement` asks it (a test can pose a computer with no sandbox).
pub(crate) fn support_for(confinement: &Confinement) -> sandbox::Support {
    #[cfg(any(test, feature = "test-support"))]
    if confinement.pretend_no_sandbox {
        return sandbox::Support::Unavailable("tests pose a computer with no sandbox".into());
    }

    // On Windows the first-party agent's tools (the ones that ask for PowerShell) have a sandbox of their own, chosen at start
    // (`winconfine/`); every other caller there has none, as before.
    #[cfg(windows)]
    if confinement.dialect.has_windows_sandbox() {
        return crate::winconfine::support();
    }

    let _ = confinement;

    sandbox::support()
}

fn plan_shell(
    input: &Value,
    roots: &[PathBuf],
    shell: ShellSettings,
    confinement: &Confinement,
) -> Result<Action, String> {
    let command = string_arg(input, "command")
        .map(str::trim)
        .filter(|command| !command.is_empty())
        .ok_or("command is required")?;

    if command.len() > 8000 {
        return Err("the command is too long".into());
    }

    let cwd = fs::resolve_existing(string_arg(input, "cwd").unwrap_or(""), roots)?;

    if !cwd.is_dir() {
        return Err("cwd is not a folder".into());
    }

    let timeout = input
        .get("timeoutSeconds")
        .and_then(Value::as_u64)
        .map(Duration::from_secs)
        .unwrap_or(SHELL_DEFAULT_TIMEOUT)
        .min(SHELL_MAX_TIMEOUT);

    let support = support_for(confinement);
    let policy = sandbox::policy_for_call(
        &support,
        shell.allow_unsandboxed,
        shell.network,
        roots,
        sandbox::home().as_deref(),
    )?
    .map(|policy| sandbox::Policy {
        hide_processes: confinement.hide_processes,
        own_git_config: confinement.own_git_config,
        isolate_ipc: confinement.isolate_ipc,
        protect: confinement.protect(roots),
        ..policy
    });
    let mut sandbox_note = sandbox::describe(&support, policy.as_ref());

    if let Some(gap) = sandbox::protect_gap(policy.as_ref(), confinement.protect_files.is_some()) {
        sandbox_note.push_str("\n\n");
        sandbox_note.push_str(gap);
    }

    Ok(Action::Shell {
        command: command.to_owned(),
        cwd,
        clear_env: confinement.clear_env,
        dialect: confinement.dialect,
        require_job: confinement.require_job,
        sandbox_note,
        sandbox: policy,
        allow_unsandboxed: shell.allow_unsandboxed,
        timeout,
    })
}

/// How a local MCP server will run: the sandbox policy it is planned under (`None` = unsandboxed, which the user
/// allowed) and the prompt's line about it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpLaunch {
    pub note: String,
    pub policy: Option<sandbox::Policy>,
}

/// Plans how `server` starts against the shared `roots` (already [`shareable_roots`]): the same sandbox as
/// `shell_run`, the server's own network tier, and the same refusal where there is no sandbox and the user left
/// "Require sandbox" on. Every start goes through this, the listing of its tools included.
pub fn plan_mcp_launch(
    server: &McpServerConfig,
    roots: &[PathBuf],
    allow_unsandboxed: bool,
) -> Result<McpLaunch, String> {
    let support = sandbox::support();
    let policy = sandbox::policy_for_mcp(
        &support,
        allow_unsandboxed,
        server.network,
        roots,
        sandbox::home().as_deref(),
    )?;

    Ok(McpLaunch {
        note: sandbox::describe_for(sandbox::Subject::Mcp, &support, policy.as_ref()),
        policy,
    })
}

/// What running an action produced, before anyone decides how to report it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    /// The file a read or a write leaves the caller knowing, for [`crate::reads::Reads`]. Never sent anywhere.
    #[serde(skip)]
    pub seen: Option<(PathBuf, fs::Fingerprint)>,
    pub status: &'static str,
    /// The tool itself cut its output (the shell's pipe cap).
    pub truncated: bool,
}

impl Outcome {
    pub fn failed(error: impl Into<String>) -> Self {
        Outcome {
            error: Some(error.into()),
            exit_code: None,
            output: None,
            seen: None,
            status: "failed",
            truncated: false,
        }
    }

    pub fn completed(output: String) -> Self {
        Outcome {
            error: None,
            exit_code: None,
            output: Some(output),
            seen: None,
            status: "completed",
            truncated: false,
        }
    }
}

/// What a caller adds when it runs a planned action. The default is what every chat-side caller gets.
#[derive(Clone, Copy, Default)]
pub struct RunAs<'a> {
    /// The group that may end a shell command from outside (a cancel): [`shell::Group`].
    pub owner: Option<shell::Owner<'a>>,
    /// The most output a shell command keeps; [`MAX_OUTPUT_BYTES`] when unset.
    pub output_cap: Option<usize>,
}

/// Runs a planned action. `roots` are the [`shareable_roots`] the action was planned against, `remaining`
/// the time left before the call expires. An MCP action needs `mcp`; a host passes `None` and has none.
pub fn run(
    action: Action,
    roots: &[PathBuf],
    remaining: Duration,
    mcp: Option<&McpManager>,
) -> Outcome {
    run_as(action, roots, remaining, mcp, RunAs::default())
}

/// [`run`] with what the first-party agent adds: a shell command its owner can end, and a larger output cap.
pub fn run_as(
    action: Action,
    roots: &[PathBuf],
    remaining: Duration,
    mcp: Option<&McpManager>,
    run_as: RunAs,
) -> Outcome {
    match action {
        Action::ComputerSkills(request) => Outcome::completed(request.run(roots)),
        Action::Panel(request) => Outcome::failed(format!(
            "only the desktop app has {}",
            request.surface.name()
        )),
        Action::GlobalInstructions(request) => Outcome::completed(request.run(roots)),
        Action::List(path) => match fs::list(roots, &path) {
            Ok(listing) => {
                Outcome::completed(serde_json::to_string_pretty(&listing).unwrap_or_default())
            }
            Err(error) => Outcome::failed(error),
        },
        Action::Read(path) => match fs::read_seen(roots, &path) {
            Ok((contents, seen)) => Outcome {
                seen: Some((path, seen)),
                ..Outcome::completed(fs::describe(contents))
            },
            Err(error) => Outcome::failed(error),
        },
        Action::Write {
            content,
            expected,
            overwrite,
            path,
            rules,
        } => match fs::write_with(roots, &path, &content, overwrite, &rules, &expected) {
            Ok(output) => Outcome {
                seen: Some((path, fs::Fingerprint::of(content.as_bytes()))),
                ..Outcome::completed(output)
            },
            Err(error) => Outcome::failed(error),
        },
        Action::Shell { timeout, .. } => {
            let (command, cwd, spawn) = action.shell_start().expect("a shell action");
            let timeout = timeout.min(remaining);

            match shell::run_with(
                command,
                cwd,
                &shell::RunOptions {
                    timeout,
                    cap: run_as.output_cap.unwrap_or(MAX_OUTPUT_BYTES),
                    spawn,
                    owner: run_as.owner,
                },
            ) {
                Ok(result) if result.timed_out => Outcome {
                    output: Some(result.output),
                    truncated: result.truncated,
                    ..Outcome::failed(format!("stopped after {} s", timeout.as_secs()))
                },
                Ok(result) => Outcome {
                    exit_code: result.exit_code,
                    truncated: result.truncated,
                    ..Outcome::completed(result.output)
                },
                Err(error) => Outcome::failed(error),
            }
        }
        Action::Job(_) => Outcome::failed("background commands are not available here"),
        Action::Mcp {
            arguments,
            sandbox,
            server,
            tool,
            ..
        } => {
            let Some(mcp) = mcp else {
                return Outcome::failed("MCP servers are not available here");
            };

            match mcp.with(&server, sandbox.as_ref(), |process| {
                process.call_tool(&tool, arguments.clone(), MCP_CALL_TIMEOUT.min(remaining))
            }) {
                Ok((text, false)) => Outcome::completed(text),
                Ok((text, true)) => Outcome {
                    output: Some(text),
                    ..Outcome::failed("the tool reported an error")
                },
                Err(error) => Outcome::failed(error),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;
    use serde_json::json;

    fn roots(name: &str) -> (TestDir, Vec<PathBuf>) {
        let dir = TestDir::new(&format!("actions-{name}"));

        stdfs::create_dir_all(dir.join("root/.git/hooks")).unwrap();
        stdfs::write(dir.join("root/a.txt"), "hello").unwrap();
        stdfs::write(dir.join("root/.git/config"), "[core]").unwrap();

        let roots = fs::canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);

        (dir, roots)
    }

    fn protected() -> Confinement {
        Confinement {
            clear_env: true,
            hide_processes: true,
            own_git_config: true,
            protect_files: Some(Vec::new()),
            refuse_hard_links: true,
            ..Confinement::default()
        }
    }

    /// A command may write in the outer folder, so it can put a link where the inner one was: the next call must not follow it.
    #[cfg(unix)]
    #[test]
    fn a_shared_folder_swapped_for_a_link_inside_another_is_no_longer_shared() {
        let dir = TestDir::new("actions-swapped").canonical();
        let text = |path: &Path| path.to_string_lossy().into_owned();
        let (outer, inner, private) = (
            dir.join("outer"),
            dir.join("outer/a/inner"),
            dir.join("private"),
        );

        stdfs::create_dir_all(&inner).unwrap();
        stdfs::create_dir(&private).unwrap();

        let shared = [text(&outer), text(&inner)];

        assert_eq!(shareable_roots(&shared), [outer.clone(), inner.clone()]);

        stdfs::remove_dir(&inner).unwrap();
        std::os::unix::fs::symlink(&private, &inner).unwrap();
        assert_eq!(shareable_roots(&shared), std::slice::from_ref(&outer));

        // A link the person made themselves, in no shared folder, still leads where they shared.
        let link = dir.join("link");

        std::os::unix::fs::symlink(&private, &link).unwrap();
        assert_eq!(shareable_roots(&[text(&link)]), [private]);
    }

    #[test]
    fn every_option_is_off_by_default() {
        let none = Confinement::default();

        assert!(!none.isolate_ipc);

        assert!(!none.clear_env);
        assert!(!none.hide_processes);
        assert!(!none.own_git_config);
        assert_eq!(none.protect_files, None);
        assert!(!none.refuse_hard_links);
        assert_eq!(none.protect(&[]), None);
        assert_eq!(none.write_rules(&[]), fs::WriteRules::default());
    }

    /// What the chat-side tools plan, written out: no rule on a write, no cleared environment, no option in a policy.
    #[test]
    fn the_default_plan_carries_none_of_the_options() {
        let (_dir, roots) = roots("default-plan");
        let shell = ShellSettings::default();
        let plan = |tool: &str, input: Value| plan_builtin(tool, &input, &roots, shell).unwrap();
        let root = &roots[0];

        assert!(plan("fs_list", json!({})) == Ok(Action::List(root.clone())));
        assert!(
            plan("fs_read", json!({ "path": "a.txt" })) == Ok(Action::Read(root.join("a.txt")))
        );
        // Writes to protected-looking paths are planned like any other.
        assert!(
            plan(
                "fs_write",
                json!({ "path": ".git/config", "content": "x", "overwrite": true })
            ) == Ok(Action::Write {
                content: "x".into(),
                expected: fs::Expected::Holds(fs::Fingerprint::of(b"[core]")),
                overwrite: true,
                path: root.join(".git/config"),
                rules: fs::WriteRules::default(),
            })
        );
        assert!(
            plan(
                "fs_write",
                json!({ "path": ".git/hooks/pre-commit", "content": "x" })
            ) == Ok(Action::Write {
                content: "x".into(),
                expected: fs::Expected::Any,
                overwrite: false,
                path: root.join(".git/hooks/pre-commit"),
                rules: fs::WriteRules::default(),
            })
        );

        match plan("shell_run", json!({ "command": "echo hi" })) {
            Ok(Action::Shell {
                clear_env,
                sandbox,
                sandbox_note,
                ..
            }) => {
                assert!(!clear_env);
                assert!(!sandbox_note.contains("Protected paths"), "{sandbox_note}");

                if let Some(policy) = sandbox {
                    assert!(!policy.hide_processes);
                    assert!(!policy.own_git_config);
                    assert_eq!(policy.protect, None);
                }
            }
            // No sandbox on this machine: refused as it always is.
            Err(error) => assert!(error.contains("must run sandboxed"), "{error}"),
            _ => panic!("unexpected plan"),
        }

        // A call missing both reports the content first, then the path.
        assert_eq!(
            plan("fs_write", json!({})).err(),
            Some("content is required".to_owned())
        );
        assert_eq!(
            plan("fs_write", json!({ "content": "x" })).err(),
            Some("path is required".to_owned())
        );
    }

    #[test]
    fn a_protected_write_is_refused_when_planned_only_when_asked() {
        let (_dir, roots) = roots("plan-protected");
        let shell = ShellSettings::default();
        let input = json!({ "path": ".git/hooks/pre-commit", "content": "x" });

        assert!(plan_builtin("fs_write", &input, &roots, shell)
            .unwrap()
            .is_ok());

        let error = plan_builtin_with("fs_write", &input, &roots, shell, &protected())
            .unwrap()
            .err()
            .unwrap();

        assert!(error.contains("protected"), "{error}");

        // Reads of the same paths are never refused.
        assert!(plan_builtin_with(
            "fs_read",
            &json!({ "path": ".git/config" }),
            &roots,
            shell,
            &protected()
        )
        .unwrap()
        .is_ok());
    }

    #[test]
    fn a_planned_shell_carries_the_options_and_names_what_is_not_enforced() {
        let (_dir, roots) = roots("plan-shell");
        let planned = plan_builtin_with(
            "shell_run",
            &json!({ "command": "echo hi" }),
            &roots,
            ShellSettings::default(),
            &Confinement {
                protect_files: Some(vec![roots[0].join(".agent/settings.json")]),
                ..protected()
            },
        )
        .unwrap();

        match planned {
            Ok(Action::Shell {
                clear_env,
                sandbox: Some(policy),
                sandbox_note,
                ..
            }) => {
                assert!(clear_env);
                assert!(policy.hide_processes);
                assert!(policy.own_git_config);
                assert_eq!(
                    policy.protect,
                    Some(Protect {
                        files: vec![roots[0].join(".agent/settings.json")],
                        roots: roots.clone(),
                    })
                );
                // Enforced by the macOS profile; elsewhere the prompt says so.
                assert_eq!(
                    sandbox_note.contains("Protected paths"),
                    !cfg!(target_os = "macos"),
                    "{sandbox_note}"
                );
            }
            // No sandbox on this machine: refused as it always is.
            Err(error) => assert!(error.contains("must run sandboxed"), "{error}"),
            _ => panic!("unexpected plan"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_command_planned_to_clear_its_environment_does_so_without_a_sandbox() {
        let (_dir, roots) = roots("env");

        std::env::set_var("NEORE_TEST_ACTIONS_PLANTED", "planted");

        let action = |clear_env: bool| Action::Shell {
            command: "echo planted=${NEORE_TEST_ACTIONS_PLANTED:-absent}".into(),
            cwd: roots[0].clone(),
            clear_env,
            dialect: shell::Dialect::Native,
            require_job: false,
            sandbox: None,
            allow_unsandboxed: false,
            sandbox_note: String::new(),
            timeout: Duration::from_secs(10),
        };
        let remaining = Duration::from_secs(30);

        // The chat-side tools, unsandboxed (the person turned "Require sandbox" off): the whole environment, as ever.
        assert_eq!(
            run(action(false), &roots, remaining, None)
                .output
                .as_deref(),
            Some("planted=planted\n")
        );
        assert_eq!(
            run(action(true), &roots, remaining, None).output.as_deref(),
            Some("planted=absent\n")
        );
    }

    /// The rules ride on the planned action, so `run` honours them with no second argument.
    #[test]
    fn a_planned_write_keeps_its_rules_when_it_runs() {
        let (dir, roots) = roots("run-write");

        #[cfg(unix)]
        stdfs::hard_link(dir.join("root/a.txt"), dir.join("root/b.txt")).unwrap();

        let remaining = Duration::from_secs(30);
        let shell = ShellSettings::default();

        #[cfg(unix)]
        {
            let planned = plan_builtin_with(
                "fs_write",
                &json!({ "path": "b.txt", "content": "x", "overwrite": true }),
                &roots,
                shell,
                &protected(),
            )
            .unwrap()
            .unwrap();
            let outcome = run(planned, &roots, remaining, None);

            assert_eq!(outcome.status, "failed");
            assert!(outcome.error.unwrap().contains("hard link"));
            assert_eq!(
                stdfs::read_to_string(dir.join("root/a.txt")).unwrap(),
                "hello"
            );
        }

        // The run-time check stands on its own: an action whose plan skipped the planner's refusal is still refused.
        let rules = protected().write_rules(&roots);
        let outcome = run(
            Action::Write {
                content: "x".into(),
                expected: fs::Expected::Any,
                overwrite: true,
                path: roots[0].join(".git/config"),
                rules,
            },
            &roots,
            remaining,
            None,
        );

        assert_eq!(outcome.status, "failed");
        assert_eq!(
            stdfs::read_to_string(dir.join("root/.git/config")).unwrap(),
            "[core]"
        );

        // Planned the way every existing caller plans, the same write goes through.
        let planned = plan_builtin(
            "fs_write",
            &json!({ "path": ".git/config", "content": "x", "overwrite": true }),
            &roots,
            shell,
        )
        .unwrap()
        .unwrap();

        assert_eq!(run(planned, &roots, remaining, None).status, "completed");
    }
}
