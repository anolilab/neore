//! The first-party agent's tools: `read_file`, `write_file`, `edit_file`, `list` and `bash` (`powershell` on Windows).
//!
//! Every one is planned by the `actions` half of the crate, as the chat-side device tools are, with the confinement the
//! agent's tool path turns on: the child's environment cleared, other processes hidden, protected paths, no write to a
//! hard-linked file. What is reachable comes from the policy ([`crate::agent_policy`]), which the model and the folder
//! cannot change: **the folder a call works in is the session's, a path the model writes is judged against the approved
//! folders, and a working directory or root the model supplies is ignored**. With no valid policy every tool refuses.

mod bash;
mod builtin;
mod confined;
pub(super) mod edit;
mod files;
mod footprint;
mod format;
mod hunks;
mod notes;
mod outline;
mod patch;
mod plan;
mod process;
mod search;

mod spill;

/// The most a shell result can be with the notes around its cut (`bash` cuts at its own limit and saves the whole): the cap
/// of arm `s3a` never goes under it, so a shell result is cut once.
pub(super) const SHELL_RESULT_MAX: usize = bash::INLINE_BYTES + 2_048;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;
use sha2::{Digest, Sha256};

use self::builtin::{Builtin, Kind};
use self::files::Reading;
use super::acp::{ContextFn, CwdCheckFn, StampFn};
use super::arms::Arms;
use super::context::{instruction_stamp, session_context};
use super::secrets::Scrubber;
use super::tools::{Ctx, Tool, Tools};
use crate::actions::{self, Action};
use crate::agent_policy::Resolved;
use crate::fs::{self, Contents};
use crate::sandbox;
use crate::shell::{Group, TempDir};

/// What the command tool is called and says about itself: `bash` where the shell is `sh`, `powershell` where it is
/// PowerShell, with its quoting rules ([`crate::powershell::DESCRIPTION`]), so the model writes the right dialect.
const SHELL_TOOL: &str = if cfg!(windows) { "powershell" } else { "bash" };
const SHELL_DESCRIPTION: &str = if cfg!(windows) {
    crate::powershell::DESCRIPTION
} else {
    "Runs one shell command in the working folder, in the sandbox, with no network unless the person allowed it. In the sandbox a command can write only in the approved folders and in a temp folder ($TMPDIR) that is new for each command and gone when it ends; /tmp is not writable and the rest of the home folder is hidden. In the sandbox the person's own global git settings (~/.gitconfig: ignore file, hooks path, signing, identity) are not applied, and `git config --global` only changes a file that is lost when the command ends: pass an identity as `git -c user.name=... -c user.email=... commit`. Keep any file a later command needs in the working folder. It stops after timeout seconds (default 60, at most 600). Long output is cut in the middle; the whole of it is kept in a file whose path is given, which read_file can read."
};

pub(super) struct Active {
    pub roots: Vec<PathBuf>,
    pub shell: actions::ShellSettings,
    pub confinement: actions::Confinement,
    /// The agent's own folder for what a tool result was too long to carry (`bash`'s full output). It is under the
    /// person's home folder, which a sandboxed command cannot read (so neither this agent's commands nor another
    /// agent's can), and outside every approved folder. `read_file` reads it, and nothing else outside the approved
    /// folders.
    pub scratch: TempDir,
}

/// What the tools share: the policy, what each session has read, and the shell runs to end together.
pub struct Toolkit {
    arms: Arms,
    /// Notes on tool results, with the arm `s2`.
    notes: Option<notes::Notes>,
    state: Result<Active, String>,
    /// `(session, canonical path)` to what the session has read of the file.
    reads: Mutex<HashMap<(String, PathBuf), Reading>>,
    pub(super) group: Group,
    processes: process::Processes,
    pub(super) scrubber: Scrubber,
    spills: AtomicU64,
    /// Set by [`Toolkit::shutdown`]: nothing is kept in the scratch folder after it.
    closed: AtomicBool,
    /// The files that hold the whole of a result the arm `s3a` cut (`spill.rs`).
    kept: Mutex<spill::Kept>,
    /// What the shell tool's text says about `git` in the sandbox: read once, here, not at every model request.
    git: crate::powershell::GitInSandbox,
}

fn digest(bytes: impl AsRef<[u8]>) -> Vec<u8> {
    Sha256::digest(bytes).to_vec()
}

fn text_arg<'a>(input: &'a Value, key: &str) -> Result<&'a str, String> {
    input
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{key} is required (a string)"))
}

fn number_arg(input: &Value, key: &str) -> Option<usize> {
    input
        .get(key)
        .and_then(Value::as_u64)
        .map(|number| number as usize)
}

/// The folder every agent's own scratch folder is made in: `tmp` in the agent's data folder (`agent_sessions::agent_data_dir`,
/// where its saved sessions are too).
fn scratch_base() -> Result<PathBuf, String> {
    crate::agent_sessions::own_data_dir()
        .map(|dir| dir.join("tmp"))
        .ok_or_else(|| "there is no home folder to keep the agent's scratch folder in".into())
}

/// A new private folder for one agent.
fn make_scratch() -> Result<TempDir, String> {
    TempDir::new_in(&scratch_base()?, "agent")
}

impl Toolkit {
    /// The tools of a policy that was read and resolved, or of one that was not: those answer every call with the reason.
    pub fn new(policy: Result<Resolved, String>, scrubber: Scrubber) -> Arc<Toolkit> {
        Self::with_arms(policy, scrubber, Arms::default())
    }

    /// [`Toolkit::new`] with the arms the starter switched on.
    pub fn with_arms(
        policy: Result<Resolved, String>,
        scrubber: Scrubber,
        arms: Arms,
    ) -> Arc<Toolkit> {
        let state = policy.and_then(|resolved| {
            Ok(Active {
                roots: resolved.roots,
                shell: resolved.shell,
                confinement: resolved.confinement,
                scratch: make_scratch()?,
            })
        });

        Arc::new(Toolkit {
            arms,
            notes: arms.s2.then(notes::Notes::new),
            state,
            reads: Mutex::new(HashMap::new()),
            group: Group::default(),
            processes: process::Processes::default(),
            scrubber,
            spills: AtomicU64::new(0),
            closed: AtomicBool::new(false),
            kept: Mutex::default(),
            git: crate::powershell::git_in_sandbox(),
        })
    }

    /// Removes the scratch folders that agents which ended without cleaning up (a crash, a kill) left behind, by age. Called
    /// once by every real start (`agent::main`), never by building a toolkit; a test that starts the binary gives it a
    /// home folder of its own (`tests/common/acp_binary.rs`): `HOME`, and on Windows, where the folder is in `%LOCALAPPDATA%`,
    /// `USERPROFILE` and `LOCALAPPDATA`.
    pub fn sweep_stale_scratch() {
        if let Ok(base) = scratch_base() {
            spill::sweep_stale(&base, std::time::SystemTime::now(), spill::STALE_AFTER);
        }
    }

    pub fn tools(self: &Arc<Self>) -> Tools {
        let s4a = [
            Kind::Patch,
            Kind::Search,
            Kind::Find,
            Kind::Outline,
            Kind::Plan,
        ];

        [Kind::Read, Kind::Write, Kind::Edit, Kind::List, Kind::Bash]
            .into_iter()
            .chain(s4a.into_iter().filter(|_| self.arms.s4a))
            .chain([Kind::Process].into_iter().filter(|_| self.arms.s4b))
            .map(|kind| {
                Arc::new(Builtin {
                    kit: Arc::clone(self),
                    kind,
                }) as Arc<dyn Tool>
            })
            .collect()
    }

    /// What a session is told besides the agent's own prompt, from the folder it opens in: nothing for a folder that is
    /// not an approved one, or when the tools are off.
    pub fn session_context_fn(self: &Arc<Self>) -> ContextFn {
        let kit = Arc::clone(self);

        Arc::new(move |cwd: &str| {
            let Ok(active) = kit.active() else {
                return String::new();
            };

            kit.admit(cwd)
                .map(|cwd| {
                    session_context(&cwd, &active.roots)
                        + &kit
                            .notes
                            .as_ref()
                            .map(notes::Notes::explanation)
                            .unwrap_or_default()
                })
                .unwrap_or_default()
        })
    }

    /// How the instruction files of the folder a session works in look now (arm `s10`): `stat` only, nothing opened or read.
    /// Empty for a folder that is not an approved one, or when the tools are off.
    pub fn instruction_stamp_fn(self: &Arc<Self>) -> StampFn {
        let kit = Arc::clone(self);

        Arc::new(move |cwd: &str| {
            let Ok(active) = kit.active() else {
                return Vec::new();
            };

            kit.admit(cwd)
                .map(|cwd| instruction_stamp(&cwd, &active.roots))
                .unwrap_or_default()
        })
    }

    pub(super) fn active(&self) -> Result<&Active, String> {
        self.state.as_ref().map_err(|reason| {
            format!("every tool is off, because this agent has no usable policy: {reason}")
        })
    }

    /// The folder a call works in: the session's, when it lies inside an approved folder.
    pub(super) fn working(&self, ctx: &Ctx) -> Result<PathBuf, String> {
        self.admit(&ctx.cwd)
    }

    /// `cwd` by its real path, when it lies inside an approved folder: a `..` or a link out of one is refused.
    fn admit(&self, cwd: &str) -> Result<PathBuf, String> {
        let active = self.active()?;
        let cwd = std::fs::canonicalize(cwd)
            .map_err(|_| "the folder this session was opened in does not exist".to_owned())?;

        if !active.roots.iter().any(|root| cwd.starts_with(root)) {
            return Err("the folder this session was opened in is not an approved folder".into());
        }

        Ok(cwd)
    }

    /// The check of `session/new` for a standalone start: an absolute working directory inside an approved folder.
    pub fn cwd_check_fn(self: &Arc<Self>) -> CwdCheckFn {
        let kit = Arc::clone(self);

        Arc::new(move |cwd: &str| {
            if !Path::new(cwd).is_absolute() {
                return Err("the working directory is not an absolute path".into());
            }

            kit.admit(cwd).map(|_| ())
        })
    }

    /// Tells the notes (when they are on) that the agent wrote `text` over `before` (`None` for a new file).
    fn wrote(&self, facts: &mut Vec<notes::Fact>, path: &Path, before: Option<&str>, text: &str) {
        if self.notes.is_some() {
            facts.push(notes::Fact::wrote(path, before, text));
        }
    }

    /// `result` with the notes of what the call did appended, when the arm is on and the folder is an approved one. A
    /// call that was cancelled gets none: its result never reaches the model, so nothing it saw or wrote is settled.
    fn annotate(
        &self,
        ctx: &Ctx,
        result: Result<String, String>,
        facts: Vec<notes::Fact>,
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        let Some(notes) = &self.notes else {
            return result;
        };
        let (Ok(active), Ok(cwd)) = (self.active(), self.working(ctx)) else {
            return result;
        };

        if cancel.load(Ordering::SeqCst) {
            return result;
        }

        let block = notes.compose(&ctx.session, &cwd, &active.roots, &self.scrubber, facts);

        match result {
            Ok(text) => Ok(text + &block),
            Err(text) => Err(text + &block),
        }
    }

    /// Ends every shell run and every process and removes the scratch folder.
    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.group.kill_all();
        self.processes.shutdown();
        crate::winconfine::end_session();

        if let Ok(active) = &self.state {
            let _ = std::fs::remove_dir_all(active.scratch.path());
        }
    }

    /// A model's path as an absolute one: relative to the session's folder, never to anything else. On Windows the text is
    /// judged first ([`crate::winpath::refuse`]: a data stream, a trailing dot, a device name, a network path) and an
    /// existing path is spelled in full, so a short name (`GIT~1`) cannot hide what a protected-path rule looks for.
    pub(super) fn absolute(cwd: &Path, raw: &str) -> Result<String, String> {
        let raw = raw.trim();

        if cfg!(windows) {
            crate::winpath::refuse(raw)?;
        }

        let joined = if raw.is_empty() {
            cwd.to_path_buf()
        } else if Path::new(raw).is_absolute() {
            PathBuf::from(raw)
        } else {
            cwd.join(raw)
        };
        #[cfg(windows)]
        let joined = crate::winpath::long_path(&joined);

        Ok(joined.to_string_lossy().into_owned())
    }

    /// Where Windows has no sandbox (neither tier of `winconfine` is available), the file tools are one of the two ways the agent changes the person's computer (the
    /// other is its command tool): they refuse unless the person turned "Require sandbox" off, as the command tool does.
    /// Elsewhere a file tool needs no sandbox: its confinement is the path check.
    fn refuse_writes_without_a_sandbox(&self) -> Result<(), String> {
        let active = self.active()?;

        if !cfg!(windows) {
            return Ok(());
        }

        sandbox::require_for_files(
            &actions::support_for(&active.confinement),
            active.shell.allow_unsandboxed,
        )
    }

    /// The file a write names, as the file tools judge it: the model's path made absolute from the session's folder,
    /// resolved inside the approved folders, and not a protected path.
    pub(super) fn write_target(&self, cwd: &Path, raw: &str) -> Result<PathBuf, String> {
        let active = self.active()?;
        let path = fs::resolve_for_write(&Self::absolute(cwd, raw)?, &active.roots)?;

        fs::refuse_protected(&path, &active.confinement.write_rules(&active.roots))?;

        Ok(path)
    }

    /// The text of the file at `path` for a tool (`tool`, named in what it refuses) that changes part of it.
    pub(super) fn editable_text(&self, tool: &str, path: &Path) -> Result<String, String> {
        match fs::read_text(&self.active()?.roots, path)? {
            // What was read is a lossy copy of a file that is not UTF-8, or no copy at all: writing it back would
            // damage the file.
            Contents::Text { text, size }
                if size <= fs::MAX_FILE_BYTES && !text.contains('\u{FFFD}') =>
            {
                Ok(text)
            }
            Contents::Text { size, .. } if size > fs::MAX_FILE_BYTES => Err(format!(
                "{}: too large to edit (over 1 MiB)",
                path.display()
            )),
            _ => Err(format!(
                "{}: not valid UTF-8 text; {tool} will not change it",
                path.display()
            )),
        }
    }

    pub(super) fn plan(&self, tool: &str, input: &Value) -> Result<Action, String> {
        self.plan_with(tool, input, self.active()?.shell)
    }

    /// [`Toolkit::plan`] under settings of the caller's own instead of the person's (the formatter step runs with no network and
    /// a sandbox whatever they chose).
    pub(super) fn plan_with(
        &self,
        tool: &str,
        input: &Value,
        shell: actions::ShellSettings,
    ) -> Result<Action, String> {
        let active = self.active()?;

        actions::plan_builtin_with(tool, input, &active.roots, shell, &active.confinement)
            .expect("a built-in tool")
    }
}

/// The first line of a command, cut to `width` characters with a `…` where it was cut.
fn first_line(command: &str, width: usize) -> String {
    let first = command.lines().next().unwrap_or("");

    if first.chars().count() > width {
        format!("{}…", first.chars().take(width).collect::<String>())
    } else {
        first.to_owned()
    }
}

/// What the person is shown of a command: its first line, and how many it has when that is more than one. The whole command is
/// in the request's `rawInput`; a title that shows only the first line says so.
fn command_title(prefix: &str, command: &str) -> String {
    let lines = command.lines().count();
    let first = first_line(command, 100);

    if lines > 1 {
        format!("{prefix}: {first} ({lines} lines)")
    } else {
        format!("{prefix}: {first}")
    }
}

/// How many lines `read_file` numbers in `text`: a final newline ends the last line, it does not start another.
fn line_count(text: &str) -> usize {
    if text.is_empty() {
        0
    } else {
        text.strip_suffix('\n').unwrap_or(text).split('\n').count()
    }
}

fn refuse_in_plan_mode(ctx: &Ctx) -> Result<(), String> {
    if ctx.read_only {
        Err("plan mode: this session makes no changes; describe them instead, or ask the person to leave plan mode".into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_is_judged_by_its_text_on_windows_only() {
        let cwd = Path::new(if cfg!(windows) { r"C:\work" } else { "/work" });

        for odd in ["file.txt:stream", "NUL", "a.", "//server/share/x"] {
            // On Windows these are refused by name; on Unix they are ordinary names (a colon is a legal character).
            assert_eq!(Toolkit::absolute(cwd, odd).is_err(), cfg!(windows), "{odd}");
        }

        assert!(Toolkit::absolute(cwd, "src/main.rs").is_ok());
    }

    fn names(arms: Arms) -> Vec<String> {
        Toolkit::with_arms(Err("no policy".into()), Scrubber::default(), arms)
            .tools()
            .iter()
            .map(|tool| tool.spec().name)
            .collect()
    }

    #[test]
    fn the_default_tool_list_is_the_five_tools_and_an_arm_adds_its_own() {
        let five = ["read_file", "write_file", "edit_file", "list", SHELL_TOOL];
        let mut with_arm = five.to_vec();

        with_arm.extend(["apply_patch", "search", "find_files", "outline", "plan"]);

        assert_eq!(names(Arms::default()), five);
        assert_eq!(
            Toolkit::new(Err("no policy".into()), Scrubber::default())
                .tools()
                .len(),
            5
        );
        assert_eq!(
            names(Arms {
                s4a: true,
                ..Arms::default()
            }),
            with_arm
        );

        let mut with_process = five.to_vec();

        with_process.push("process");

        assert_eq!(
            names(Arms {
                s4b: true,
                ..Arms::default()
            }),
            with_process
        );
        // The notes, the context arm and the loop guard add no tool: with them on the list is still the five.
        for arms in [
            Arms {
                s2: true,
                ..Arms::default()
            },
            Arms {
                s3a: true,
                ..Arms::default()
            },
            Arms {
                s6: true,
                ..Arms::default()
            },
        ] {
            assert_eq!(names(arms), five);
        }
    }
}
