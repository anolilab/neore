//! The built-in tools as the agent loop sees them: [`Builtin`] names one of them by its [`Kind`] and implements [`Tool`]
//! for it (its spec, title, permission rule and run), and `run_kind` hands a call to the toolkit method that does the work.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde_json::{json, Value};

use super::{
    command_title, notes, outline, patch, plan, process, search, Toolkit, SHELL_DESCRIPTION,
    SHELL_TOOL,
};
use crate::agent::locks::Footprint;
use crate::agent::provider::ToolSpec;
use crate::agent::secrets::looks_secret;
use crate::agent::tools::{Ctx, PendingStop, PlanEntry, Preview, ProcessView, Ran, Tool};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Kind {
    Read,
    Write,
    Edit,
    List,
    Bash,
    /// Behind [`Arms::s4a`](crate::agent::arms::Arms::s4a): this and the next four.
    Patch,
    Search,
    Find,
    Outline,
    Plan,
    /// Behind [`Arms::s4b`](crate::agent::arms::Arms::s4b).
    Process,
}

pub(super) struct Builtin {
    pub(super) kit: Arc<Toolkit>,
    pub(super) kind: Kind,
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
                "Creates a file, or replaces one you have read whole with read_file in this session and that has not changed since (a file printed by a shell command does not count). To change part of a file use edit_file.",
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
            // Only the shell's text depends on the machine: on Windows it says what is known about git in the sandbox
            // (`powershell::git_in_sandbox`, read when the toolkit was built); everywhere else it is the constant.
            description: if cfg!(windows) && matches!(self.kind, Kind::Bash) {
                crate::powershell::description(self.kit.git).into_owned()
            } else {
                description.into()
            },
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

    fn preview_is_extra(&self) -> bool {
        matches!(self.kind, Kind::Write | Kind::Edit)
    }

    fn title_in(&self, ctx: &Ctx, input: &Value) -> String {
        let title = self.title(input);

        match self.kind {
            Kind::Write | Kind::Edit | Kind::Patch => self
                .kit
                .format_title(ctx, input, self.kind == Kind::Patch)
                .map_or(title.clone(), |more| format!("{title} ({more})")),
            _ => title,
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
            // With arm `s12` a write or an edit that a formatter follows shows the command (and only then has a preview, so
            // that the bare shape of a plain change stays the one fixed rules read).
            Kind::Write | Kind::Edit => Ok(self.kit.format_preview(ctx, input)),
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
                        .read_file(ctx, &input, facts, cancel)
                        .map_err(|text| self.kit.cap_result(ctx, text, true, cancel).0),
                    command_failed,
                }
            }
            Kind::Plan => self.kit.active().and_then(|_| {
                plan::entries(&input).map(|(entries, cut)| plan::summary(&entries, cut))
            }),
            Kind::Outline => self.kit.outline(ctx, &input),
            Kind::Patch => self.kit.apply_patch(ctx, &input, facts, cancel),
            Kind::Search => self.kit.search(ctx, &input, cancel),
            Kind::Find => self.kit.find_files(ctx, &input, cancel),
            Kind::Write => self.kit.write_file(ctx, &input, facts, cancel),
            Kind::Edit => self.kit.edit_file(ctx, &input, facts, cancel),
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
                .map(|text| self.kit.cap_result(ctx, text, true, cancel).0)
                .map_err(|text| self.kit.cap_result(ctx, text, true, cancel).0),
            command_failed,
        }
    }
}
