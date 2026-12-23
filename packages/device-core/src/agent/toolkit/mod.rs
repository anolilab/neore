//! The first-party agent's tools: `read_file`, `write_file`, `edit_file`, `list` and `bash` (`powershell` on Windows).
//!
//! Every one is planned by the `actions` half of the crate, as the chat-side device tools are, with the confinement the
//! agent's tool path turns on: the child's environment cleared, other processes hidden, protected paths, no write to a
//! hard-linked file. What is reachable comes from the policy ([`crate::agent_policy`]), which the model and the folder
//! cannot change: **the folder a call works in is the session's, a path the model writes is judged against the approved
//! folders, and a working directory or root the model supplies is ignored**. With no valid policy every tool refuses.

mod bash;
mod confined;
pub(super) mod edit;
mod footprint;
mod gitignore;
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

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::acp::{ContextFn, CwdCheckFn};
use super::arms::Arms;
use super::context::session_context;
use super::locks::Footprint;
use super::provider::ToolSpec;
use super::secrets::{looks_secret, Scrubber};
use super::tools::{Ctx, PendingStop, PlanEntry, Preview, ProcessView, Ran, Tool, Tools};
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
    "Runs one shell command in the working folder, in the sandbox, with no network unless the person allowed it. It stops after timeout seconds (default 60, at most 600). Long output is cut in the middle; the whole of it is kept in a file whose path is given, which read_file can read."
};

/// Lines `read_file` shows when the model gives no limit, and the most it ever shows.
const DEFAULT_LINES: usize = 2000;
/// The longest line `read_file` shows whole.
const LINE_CHARS: usize = 2000;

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

/// What the model has seen of one file, and whether that makes it safe to replace whole.
#[derive(Default)]
struct Reading {
    /// The text that was read; a change to the file starts the record over.
    digest: Vec<u8>,
    total_lines: usize,
    /// The inclusive line ranges read, merged.
    covered: Vec<(usize, usize)>,
    /// The file was read at least once (an empty file has no line to cover).
    seen: bool,
    /// What the model was shown is not what is in the file (a line was cut, the file is longer than a read takes, or a
    /// secret was left out): no number of reads makes the file known whole.
    blocked: bool,
}

impl Reading {
    fn cover(&mut self, from: usize, to: usize) {
        self.seen = true;

        if to < from {
            return;
        }

        self.covered.push((from, to));
        self.covered.sort_unstable();

        let mut merged: Vec<(usize, usize)> = Vec::new();

        for (start, end) in std::mem::take(&mut self.covered) {
            match merged.last_mut() {
                Some(last) if start <= last.1 + 1 => last.1 = last.1.max(end),
                _ => merged.push((start, end)),
            }
        }

        self.covered = merged;
    }

    fn whole(&self) -> bool {
        self.seen
            && !self.blocked
            && (self.total_lines == 0 || self.covered == [(1, self.total_lines)])
    }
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
    /// The files that hold the whole of a result the arm `s3a` cut (`spill.rs`).
    kept: Mutex<spill::Kept>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Read,
    Write,
    Edit,
    List,
    Bash,
    /// Behind [`Arms::s4a`]: this and the next four.
    Patch,
    Search,
    Find,
    Outline,
    Plan,
    /// Behind [`Arms::s4b`].
    Process,
}

struct Builtin {
    kit: Arc<Toolkit>,
    kind: Kind,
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
    crate::agent_sessions::agent_data_dir()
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
            kept: Mutex::default(),
        })
    }

    /// Removes the scratch folders that agents which ended without cleaning up (a crash, a kill) left behind, by age. Called
    /// once by a real start with arm `s3a` (`agent::main`), never by building a toolkit, so a test touches nothing of the
    /// person's own folder.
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

    /// Records a read of lines `from` to `to` of a file with `total` lines. `complete` is whether what the model was
    /// shown is what the file holds.
    fn note_read(
        &self,
        ctx: &Ctx,
        path: &Path,
        text: &str,
        (from, to, total): (usize, usize, usize),
        complete: bool,
    ) {
        let digest = digest(text);
        let mut reads = self.reads.lock().unwrap();
        let reading = reads
            .entry((ctx.session.clone(), path.to_path_buf()))
            .or_default();

        if reading.digest != digest {
            *reading = Reading {
                digest,
                total_lines: total,
                ..Reading::default()
            };
        }

        if complete {
            reading.cover(from, to);
        } else {
            reading.seen = true;
            reading.blocked = true;
        }
    }

    /// The file is known whole from here on: the agent wrote this text itself.
    fn remember_whole(&self, ctx: &Ctx, path: &Path, text: &str) {
        let mut reading = Reading {
            digest: digest(text),
            total_lines: line_count(text),
            ..Reading::default()
        };

        reading.cover(1, reading.total_lines);
        self.reads
            .lock()
            .unwrap()
            .insert((ctx.session.clone(), path.to_path_buf()), reading);
    }

    fn was_read(&self, ctx: &Ctx, path: &Path, text: &str) -> bool {
        self.reads
            .lock()
            .unwrap()
            .get(&(ctx.session.clone(), path.to_path_buf()))
            .is_some_and(|reading| reading.digest == digest(text) && reading.whole())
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
        let active = self.active()?;

        actions::plan_builtin_with(
            tool,
            input,
            &active.roots,
            active.shell,
            &active.confinement,
        )
        .expect("a built-in tool")
    }

    /// A file's canonical path and what is in it, for a read inside the approved folders or the agent's scratch folder.
    fn read_contents(&self, cwd: &Path, raw: &str) -> Result<(PathBuf, Contents), String> {
        let active = self.active()?;
        let absolute = Self::absolute(cwd, raw)?;
        let in_scratch = std::fs::canonicalize(&absolute)
            .is_ok_and(|real| real.starts_with(active.scratch.path()));

        if in_scratch {
            let roots = [active.scratch.path().to_path_buf()];
            let path = fs::resolve_existing(&absolute, &roots)?;
            let contents = fs::read_text(&roots, &path)?;

            return Ok((path, contents));
        }

        let Action::Read(path) = self.plan("fs_read", &json!({ "path": absolute }))? else {
            return Err("not a file".into());
        };
        let contents = fs::read_text(&active.roots, &path)?;

        Ok((path, contents))
    }

    fn read_file(
        &self,
        ctx: &Ctx,
        input: &Value,
        facts: &mut Vec<notes::Fact>,
    ) -> Result<String, String> {
        let cwd = self.working(ctx)?;
        let (path, contents) = self.read_contents(&cwd, text_arg(input, "path")?)?;
        let (text, size) = match contents {
            Contents::Binary(size) => return Ok(format!("[binary file, {size} bytes]")),
            Contents::Text { text, size } => (text, size),
        };
        let lines: Vec<&str> = text
            .strip_suffix('\n')
            .unwrap_or(&text)
            .split('\n')
            .collect();
        let total = line_count(&text);
        let from = number_arg(input, "offset").unwrap_or(1).max(1);
        let limit = number_arg(input, "limit")
            .unwrap_or(DEFAULT_LINES)
            .clamp(1, DEFAULT_LINES);
        let end = (from - 1 + limit).min(total);
        let mut cut_line = false;
        let body: Vec<String> = lines
            .iter()
            .enumerate()
            .skip(from - 1)
            .take(end.saturating_sub(from - 1))
            .map(|(index, line)| {
                let line = line.trim_end_matches('\r');

                if line.chars().count() > LINE_CHARS {
                    cut_line = true;

                    format!(
                        "{:>6}\t{}… [line cut at {LINE_CHARS} characters]",
                        index + 1,
                        line.chars().take(LINE_CHARS).collect::<String>()
                    )
                } else {
                    format!("{:>6}\t{line}", index + 1)
                }
            })
            .collect();
        // The model is shown the scrubbed text, so a file it sees with a secret left out is not one it may write back.
        let hides_secrets = self.scrubber.scrub(&text) != text;
        let too_long = size > fs::MAX_FILE_BYTES;
        let mut out = body.join("\n");

        if too_long {
            out.push_str("\n[the file is larger than 1 MiB; only the first 1 MiB can be read]");
        }

        if end < total {
            out.push_str(&format!(
                "\n[lines {from} to {end} of {total}; call read_file again with offset {} for the rest]",
                end + 1
            ));
        } else if total == 0 {
            out.push_str("[the file is empty]");
        }

        let complete = !cut_line && !hides_secrets && !too_long;

        if !complete {
            out.push_str(
                "\n[this file cannot be known whole from what is shown here (a long line, a file over 1 MiB, or text the agent hides): change it with edit_file, not write_file]",
            );
        }

        // A kept result is read in parts: its own read is cut without a second copy (`spill.rs`).
        let (shown, cut) =
            self.cap_result(ctx, out, !path.starts_with(self.active()?.scratch.path()));

        // A read the result cap cut (arm `s3a`) shows the model only a head and a tail: it covers nothing and blocks nothing,
        // since the lines can still be read in parts that fit. Reads that together cover the file whole make it known whole,
        // in as many calls as it takes.
        if !(cut && complete) {
            self.note_read(ctx, &path, &text, (from, end, total), complete);
        }

        if self.notes.is_some() {
            facts.push(notes::Fact::read(
                &path,
                &text,
                size,
                from == 1 && end == total && !cut,
            ));
        }

        Ok(shown)
    }

    fn write_file(
        &self,
        ctx: &Ctx,
        input: &Value,
        facts: &mut Vec<notes::Fact>,
    ) -> Result<String, String> {
        refuse_in_plan_mode(ctx)?;

        let active = self.active()?;
        let cwd = self.working(ctx)?;
        let content = text_arg(input, "content")?;

        self.refuse_writes_without_a_sandbox()?;

        // Before anything is said about what was read: a protected path is refused as such.
        let path = self.write_target(&cwd, text_arg(input, "path")?)?;
        let exists = std::fs::symlink_metadata(&path).is_ok();
        let mut replaced = None;

        if exists {
            let current = fs::read_text(&active.roots, &path).map_err(|error| {
                format!(
                    "{}: cannot be compared with what is there ({error})",
                    path.display()
                )
            })?;
            let empty = matches!(&current, Contents::Text { size: 0, .. });
            let known = matches!(&current, Contents::Text { text, size } if *size <= fs::MAX_FILE_BYTES && self.was_read(ctx, &path, text));

            if !empty && !known {
                return Err(format!(
                    "{} already has content that was not read whole in this session, or has changed since; read it with read_file first, or change part of it with edit_file",
                    path.display()
                ));
            }

            replaced = Some(current);
        }

        let planned = self.plan(
            "fs_write",
            &json!({ "path": path.to_string_lossy(), "content": content, "overwrite": exists }),
        )?;
        let outcome = actions::run(
            planned,
            &active.roots,
            std::time::Duration::from_secs(60),
            None,
        );

        if let Some(error) = outcome.error {
            return Err(error);
        }

        self.remember_whole(ctx, &path, content);
        self.wrote(
            facts,
            &path,
            match &replaced {
                Some(Contents::Text { text, .. }) => Some(text),
                _ => None,
            }
            .map(String::as_str),
            content,
        );

        Ok(outcome.output.unwrap_or_default())
    }

    fn edit_file(
        &self,
        ctx: &Ctx,
        input: &Value,
        facts: &mut Vec<notes::Fact>,
    ) -> Result<String, String> {
        refuse_in_plan_mode(ctx)?;

        let active = self.active()?;
        let cwd = self.working(ctx)?;
        let (old, new) = (
            text_arg(input, "old_string")?,
            text_arg(input, "new_string")?,
        );
        let all = input
            .get("replace_all")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        self.refuse_writes_without_a_sandbox()?;

        let path = self.write_target(&cwd, text_arg(input, "path")?)?;
        let current = self.editable_text("edit_file", &path)?;
        let was_read = self.was_read(ctx, &path, &current);
        let edited = edit::apply(&current, old, new, all)?;
        let planned = self.plan(
            "fs_write",
            &json!({ "path": path.to_string_lossy(), "content": edited.text, "overwrite": true }),
        )?;
        let outcome = actions::run(
            planned,
            &active.roots,
            std::time::Duration::from_secs(60),
            None,
        );

        if let Some(error) = outcome.error {
            return Err(error);
        }

        // An edit does not make a file the model has not read whole into one it has: only a file that was known whole
        // stays known, as the new text.
        if was_read {
            self.remember_whole(ctx, &path, &edited.text);
        }

        self.wrote(facts, &path, Some(&current), &edited.text);

        Ok(format!(
            "edited {} ({} replaced){}",
            path.display(),
            edited.replaced,
            edited
                .note
                .map(|note| format!("; {note}"))
                .unwrap_or_default()
        ))
    }

    fn list(&self, ctx: &Ctx, input: &Value) -> Result<String, String> {
        let active = self.active()?;
        let cwd = self.working(ctx)?;
        let raw = input.get("path").and_then(Value::as_str).unwrap_or("");
        let planned = self.plan("fs_list", &json!({ "path": Self::absolute(&cwd, raw)? }))?;
        let outcome = actions::run(
            planned,
            &active.roots,
            std::time::Duration::from_secs(60),
            None,
        );

        if let Some(error) = outcome.error {
            return Err(error);
        }

        let listing: Value = serde_json::from_str(&outcome.output.unwrap_or_default())
            .map_err(|_| "the listing could not be read".to_owned())?;
        let entries = listing["entries"].as_array().cloned().unwrap_or_default();
        let mut out = vec![format!("{}:", listing["path"].as_str().unwrap_or(""))];

        for entry in &entries {
            let name = entry["name"].as_str().unwrap_or("");

            out.push(match entry["type"].as_str() {
                Some("dir") => format!("{name}/"),
                Some("symlink") => format!("{name} (link)"),
                _ => format!("{name}  {} bytes", entry["size"]),
            });
        }

        if entries.is_empty() {
            out.push("(empty)".into());
        }

        if listing["truncated"] == json!(true) {
            out.push("[the folder has more entries than are listed]".into());
        }

        Ok(out.join("\n"))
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

impl Tool for Builtin {
    fn spec(&self) -> ToolSpec {
        let (name, description, schema) = match self.kind {
            Kind::Read => (
                "read_file",
                "Reads a text file and returns its lines numbered. Give offset (a line number, from 1) and limit (a number of lines) to read a part of a long file. A path is relative to the working folder.",
                json!({ "type": "object", "properties": {
                    "path": { "type": "string" },
                    "offset": { "type": "integer", "minimum": 1 },
                    "limit": { "type": "integer", "minimum": 1 },
                }, "required": ["path"] }),
            ),
            Kind::Write => (
                "write_file",
                "Creates a file, or replaces one you have read whole in this session and that has not changed since. To change part of a file use edit_file.",
                json!({ "type": "object", "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" },
                }, "required": ["path", "content"] }),
            ),
            Kind::Edit => (
                "edit_file",
                "Replaces old_string with new_string in a file. old_string must match the file's text exactly and, unless replace_all is set, exactly one place. Quote old_string with enough of the lines around it to be unique.",
                json!({ "type": "object", "properties": {
                    "path": { "type": "string" },
                    "old_string": { "type": "string" },
                    "new_string": { "type": "string" },
                    "replace_all": { "type": "boolean" },
                }, "required": ["path", "old_string", "new_string"] }),
            ),
            Kind::List => (
                "list",
                "Lists the entries of a folder (the working folder when no path is given).",
                json!({ "type": "object", "properties": { "path": { "type": "string" } } }),
            ),
            Kind::Bash => (
                SHELL_TOOL,
                SHELL_DESCRIPTION,
                json!({ "type": "object", "properties": {
                    "command": { "type": "string" },
                    "timeout": { "type": "integer", "minimum": 1, "maximum": 600 },
                }, "required": ["command"] }),
            ),
            Kind::Patch => patch::spec_parts(),
            Kind::Search => search::spec(false),
            Kind::Find => search::spec(true),
            Kind::Outline => outline::spec(),
            Kind::Plan => plan::spec(),
            Kind::Process => process::spec(),
        };

        ToolSpec {
            name: name.into(),
            description: description.into(),
            schema,
        }
    }

    fn kind(&self) -> &'static str {
        match self.kind {
            Kind::Read | Kind::List | Kind::Outline => "read",
            Kind::Search | Kind::Find => "search",
            Kind::Plan => "think",
            Kind::Write | Kind::Edit | Kind::Patch => "edit",
            Kind::Bash | Kind::Process => "execute",
        }
    }

    fn title(&self, input: &Value) -> String {
        let path = input.get("path").and_then(Value::as_str).unwrap_or("");

        match self.kind {
            Kind::Read => format!("Read {path}"),
            Kind::Write => format!("Write {path}"),
            Kind::Edit => format!("Edit {path}"),
            Kind::List => format!("List {}", if path.is_empty() { "." } else { path }),
            Kind::Patch => patch::title(input),
            Kind::Search | Kind::Find => search::title(self.kind == Kind::Find, input),
            Kind::Outline => outline::title(input),
            Kind::Plan => plan::title(),
            Kind::Process => process::title(input),
            Kind::Bash => command_title(
                "Run",
                input.get("command").and_then(Value::as_str).unwrap_or(""),
            ),
        }
    }

    fn needs_permission(&self, ctx: &Ctx, input: &Value) -> bool {
        // A tool that is off, or a call plan mode refuses, runs at once to say so: nothing to ask about.
        if self.kit.active().is_err()
            || (ctx.read_only
                && !matches!(
                    self.kind,
                    Kind::Read
                        | Kind::List
                        | Kind::Search
                        | Kind::Find
                        | Kind::Outline
                        | Kind::Plan
                ))
        {
            return false;
        }

        match self.kind {
            Kind::Write | Kind::Edit | Kind::Bash | Kind::Patch => true,
            // The plan changes nothing on the computer.
            Kind::List | Kind::Plan => false,
            // Below the approved folder these never open or show a secret-looking name (a search counts them, an outline
            // refuses the file); the folder itself is asked about as `read_file` asks about a path.
            Kind::Search | Kind::Find | Kind::Outline => self
                .kit
                .asks_above_root(ctx, input.get("path").and_then(Value::as_str).unwrap_or("")),
            // Starting one runs a command, asked about as `bash` is; reading, stopping and listing only touch what the agent
            // itself started.
            Kind::Process => process::needs_permission(input),
            // A read is silent, except of a file that usually holds secrets: asked before any read, judged on the name
            // as written and on the real file a link leads to.
            Kind::Read => {
                let Ok(cwd) = self.kit.working(ctx) else {
                    return false;
                };
                // A path the tool will refuse anyway is not worth a question.
                let Ok(asked) = Toolkit::absolute(
                    &cwd,
                    input.get("path").and_then(Value::as_str).unwrap_or(""),
                ) else {
                    return false;
                };
                let asked = PathBuf::from(asked);

                looks_secret(&asked)
                    || std::fs::canonicalize(&asked).is_ok_and(|real| looks_secret(&real))
            }
        }
    }

    fn preview(&self, ctx: &Ctx, input: &Value) -> Result<Option<Preview>, String> {
        match self.kind {
            Kind::Patch => self.kit.patch_preview(ctx, input),
            _ => Ok(None),
        }
    }

    fn plan_update(&self, input: &Value) -> Option<Vec<PlanEntry>> {
        (self.kind == Kind::Plan)
            .then(|| plan::entries(input).ok().map(|(entries, _)| entries))
            .flatten()
    }

    fn begin_batch(&self) {
        if let Some(notes) = &self.kit.notes {
            notes.begin_batch();
        }
    }

    fn run(&self, ctx: &Ctx, input: Value, cancel: &AtomicBool) -> Result<String, String> {
        self.run_checked(ctx, input, cancel).result
    }

    fn run_checked(&self, ctx: &Ctx, input: Value, cancel: &AtomicBool) -> Ran {
        let mut facts = Vec::new();
        let Ran {
            result,
            command_failed,
        } = self.run_kind(ctx, input, cancel, &mut facts);
        // What ended while the model was busy is told on the result it reads next; the notes of this call come last.
        let result = self.kit.with_process_notes(ctx, result);

        Ran {
            result: self.kit.annotate(ctx, result, facts, cancel),
            command_failed,
        }
    }

    fn footprint(&self, ctx: &Ctx, input: &Value) -> Footprint {
        self.kit.footprint(self.kind, ctx, input)
    }

    /// The command runs of the group are the turn's own (one turn runs at a time), so they all end; the background processes
    /// are kept between turns, so only the cancelled session's end.
    fn cancel_session(&self, session: &str) {
        self.kit.group.kill_all();
        self.kit.processes.kill_session(session);
    }

    fn cancel_idle(&self, session: &str) {
        if self.kind == Kind::Process {
            self.kit.processes.kill_session(session);
        }
    }

    fn controls_processes(&self) -> bool {
        self.kind == Kind::Process
    }

    fn process_views(&self, session: &str) -> Vec<ProcessView> {
        if self.kind == Kind::Process {
            self.kit.processes.views(session, &self.kit.scrubber)
        } else {
            Vec::new()
        }
    }

    fn stop_process_for_person(&self, session: &str, id: &str) -> Result<PendingStop, String> {
        if self.kind == Kind::Process {
            self.kit
                .processes
                .stop_for_person(session, id, &self.kit.scrubber)
        } else {
            Err("this tool keeps no processes".into())
        }
    }

    fn shutdown(&self) {
        self.kit.shutdown();
    }
}

impl Builtin {
    fn run_kind(
        &self,
        ctx: &Ctx,
        input: Value,
        cancel: &AtomicBool,
        facts: &mut Vec<notes::Fact>,
    ) -> Ran {
        let mut command_failed = false;
        let result = match self.kind {
            // A read caps its own result (it knows what a cut makes of the read); an error is capped like any other.
            Kind::Read => {
                return Ran {
                    result: self
                        .kit
                        .read_file(ctx, &input, facts)
                        .map_err(|text| self.kit.cap_result(ctx, text, true).0),
                    command_failed,
                }
            }
            Kind::Plan => self.kit.active().and_then(|_| {
                plan::entries(&input).map(|(entries, cut)| plan::summary(&entries, cut))
            }),
            Kind::Outline => self.kit.outline(ctx, &input),
            Kind::Patch => self.kit.apply_patch(ctx, &input, facts),
            Kind::Search => self.kit.search(ctx, &input, cancel),
            Kind::Find => self.kit.find_files(ctx, &input, cancel),
            Kind::Write => self.kit.write_file(ctx, &input, facts),
            Kind::Edit => self.kit.edit_file(ctx, &input, facts),
            Kind::List => self.kit.list(ctx, &input),
            // The command says besides its text whether it failed: the loop guard reads that.
            Kind::Bash => {
                let ran = self.kit.bash(ctx, &input, cancel, facts);

                command_failed = ran.command_failed;
                ran.result
            }
            Kind::Process => self.kit.process(ctx, &input, cancel),
        };

        // The same cap on every other result, an error too (with no cap in the call this changes nothing).
        Ran {
            result: result
                .map(|text| self.kit.cap_result(ctx, text, true).0)
                .map_err(|text| self.kit.cap_result(ctx, text, true).0),
            command_failed,
        }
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
