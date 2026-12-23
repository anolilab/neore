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

    home.filter(|home| home.starts_with(path))
        .map(|_| "sharing your home folder or one of its parents is not allowed")
}

pub(crate) fn canonical_home() -> Option<PathBuf> {
    sandbox::home().and_then(|home| stdfs::canonicalize(home).ok())
}

/// The shared roots that still exist, canonicalised, and that the home guard allows.
pub fn shareable_roots(roots: &[String]) -> Vec<PathBuf> {
    let home = canonical_home();

    fs::canonical_roots(roots)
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

/// One call, planned and checked before the user is asked, so the prompt shows
/// exactly what will run (resolved paths, the command, the folder).
#[derive(PartialEq)]
pub enum Action {
    /// The global instruction files, desktop only: [`crate::global_instructions`].
    GlobalInstructions(crate::global_instructions::Request),
    List(PathBuf),
    Read(PathBuf),
    Write {
        content: String,
        overwrite: bool,
        path: PathBuf,
    },
    Shell {
        command: String,
        cwd: PathBuf,
        /// `None` = unsandboxed, which the user allowed.
        sandbox: Option<sandbox::Policy>,
        /// The prompt's line about the sandbox.
        sandbox_note: String,
        timeout: Duration,
    },
    Job(JobCall),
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
    pub fn read_only(&self) -> bool {
        match self {
            Action::GlobalInstructions(_) | Action::List(_) | Action::Read(_) => true,
            Action::Write { .. } | Action::Shell { .. } => false,
            Action::Job(call) => matches!(call, JobCall::Read { .. }),
            Action::Mcp { read_only, .. } => *read_only,
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Action::GlobalInstructions(_)
            | Action::List(_)
            | Action::Read(_)
            | Action::Write { .. } => "fs",
            Action::Shell { .. } | Action::Job(_) => "shell",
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
            "keeps running in the background, at most 30 minutes".to_owned()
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
            Action::GlobalInstructions(request) => request.detail(),
            Action::List(path) => format!("List the folder {}", path.display()),
            Action::Read(path) => format!("Read the file {}", path.display()),
            Action::Write {
                content,
                overwrite,
                path,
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
    Some(match tool {
        "fs_list" => {
            fs::resolve_existing(string_arg(input, "path").unwrap_or(""), roots).map(Action::List)
        }
        "fs_read" => string_arg(input, "path")
            .ok_or_else(|| "path is required".to_owned())
            .and_then(|path| fs::resolve_existing(path, roots))
            .map(Action::Read),
        "fs_write" => plan_write(input, roots),
        "shell_run" => plan_shell(input, roots, shell),
        _ => return None,
    })
}

fn plan_write(input: &Value, roots: &[PathBuf]) -> Result<Action, String> {
    Ok(Action::Write {
        content: string_arg(input, "content")
            .ok_or("content is required")?
            .to_owned(),
        overwrite: input
            .get("overwrite")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        path: fs::resolve_for_write(string_arg(input, "path").ok_or("path is required")?, roots)?,
    })
}

fn plan_shell(input: &Value, roots: &[PathBuf], shell: ShellSettings) -> Result<Action, String> {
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

    let support = sandbox::support();
    let policy = sandbox::policy_for_call(
        &support,
        shell.allow_unsandboxed,
        shell.network,
        roots,
        sandbox::home().as_deref(),
    )?;

    Ok(Action::Shell {
        command: command.to_owned(),
        cwd,
        sandbox_note: sandbox::describe(&support, policy.as_ref()),
        sandbox: policy,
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
            status: "failed",
            truncated: false,
        }
    }

    pub fn completed(output: String) -> Self {
        Outcome {
            error: None,
            exit_code: None,
            output: Some(output),
            status: "completed",
            truncated: false,
        }
    }
}

/// Runs a planned action. `roots` are the [`shareable_roots`] the action was planned against, `remaining`
/// the time left before the call expires. An MCP action needs `mcp`; a host passes `None` and has none.
pub fn run(
    action: Action,
    roots: &[PathBuf],
    remaining: Duration,
    mcp: Option<&McpManager>,
) -> Outcome {
    match action {
        Action::GlobalInstructions(request) => Outcome::completed(request.run(roots)),
        Action::List(path) => match fs::list(roots, &path) {
            Ok(listing) => {
                Outcome::completed(serde_json::to_string_pretty(&listing).unwrap_or_default())
            }
            Err(error) => Outcome::failed(error),
        },
        Action::Read(path) => {
            fs::read(roots, &path).map_or_else(Outcome::failed, Outcome::completed)
        }
        Action::Write {
            content,
            overwrite,
            path,
        } => fs::write(roots, &path, &content, overwrite)
            .map_or_else(Outcome::failed, Outcome::completed),
        Action::Shell {
            command,
            cwd,
            sandbox,
            timeout,
            ..
        } => match shell::run(
            &command,
            &cwd,
            timeout.min(remaining),
            MAX_OUTPUT_BYTES,
            sandbox.as_ref(),
        ) {
            Ok(result) if result.timed_out => Outcome {
                output: Some(result.output),
                truncated: result.truncated,
                ..Outcome::failed(format!(
                    "stopped after {} s",
                    timeout.min(remaining).as_secs()
                ))
            },
            Ok(result) => Outcome {
                exit_code: result.exit_code,
                truncated: result.truncated,
                ..Outcome::completed(result.output)
            },
            Err(error) => Outcome::failed(error),
        },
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
