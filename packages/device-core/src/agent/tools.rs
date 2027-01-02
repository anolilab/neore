//! What the model may call: the file and shell tools of `toolkit`, and whatever a test registers.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::locks::Footprint;
use super::provider::ToolSpec;

/// What a call is made in. It comes from the agent's own state (the session the client opened, the mode the person
/// chose), never from the model's arguments.
#[derive(Clone, Debug)]
pub struct Ctx {
    pub session: String,
    /// The folder the client opened the session in; a tool uses it only when it lies inside an approved folder.
    pub cwd: String,
    /// Plan mode: describe changes, make none.
    pub read_only: bool,
    /// What the person said yes to: the digest of the [`Preview`] they were shown (empty when the tool showed none).
    /// `None` when no question was asked. A tool whose preview shows what it will change runs only against that digest.
    pub approved: Option<String>,
    /// The most bytes a result may carry back to the model (arm `s3a`): a longer one is its head and tail with the whole
    /// text in a file. `None`: no cap, the result is as the tool made it.
    pub result_cap: Option<usize>,
}

/// What `Ctx::approved` holds for a call whose preview was left out because the request was too large to show with it (a tool whose
/// preview is only an addition, [`Tool::preview_is_extra`]): it is no digest of anything that was shown.
pub const PREVIEW_DROPPED: &str = "preview dropped: the request was too large";

/// What a permission request shows besides the call's input: the files a call names and what changes in each. Built from
/// the files as they are when the question is asked.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Preview {
    /// What changes, one entry per file.
    pub content: Vec<Shown>,
    /// Identifies the plan the content was made from; the call runs only if it still plans the same.
    pub digest: String,
    /// The files the call names, as absolute paths.
    pub locations: Vec<String>,
}

/// One file's change as the person reads it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Shown {
    /// The whole file before (`None` for one that is made) and after: an ACP `diff`, which a client takes for the whole file.
    Diff {
        new: String,
        old: Option<String>,
        path: String,
    },
    /// The places that change, as text: for a file too large to show whole.
    Text(String),
}

/// The most entries of a plan the agent sends, and the longest entry text in characters. The sender applies them, so a
/// tool cannot send more.
pub const PLAN_MAX_ENTRIES: usize = 25;
pub const PLAN_MAX_CHARS: usize = 300;

/// A plan entry's status and priority, as ACP spells them (`schema.json`, `PlanEntryStatus` and `PlanEntryPriority`). Closed
/// enums: a value outside them cannot be built, so cannot be sent.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanStatus {
    Pending,
    InProgress,
    Completed,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanPriority {
    High,
    Medium,
    Low,
}

impl PlanStatus {
    /// What a model may write, for its tool's schema and for the words of a refusal.
    pub const NAMES: [&'static str; 3] = ["pending", "in_progress", "completed"];

    pub fn parse(name: &str) -> Option<Self> {
        serde_json::from_value(Value::from(name)).ok()
    }
}

impl PlanPriority {
    pub const NAMES: [&'static str; 3] = ["high", "medium", "low"];

    pub fn parse(name: &str) -> Option<Self> {
        serde_json::from_value(Value::from(name)).ok()
    }
}

/// One entry of the checklist a tool asks the agent to show the person.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PlanEntry {
    pub content: String,
    pub priority: PlanPriority,
    pub status: PlanStatus,
}

/// What a call produced: its text (an answer or an error), and whether it was a command that ran and still failed (it ended
/// non-zero, by a signal or at its timeout): such a command answers with text, so the text alone does not say.
pub struct Ran {
    pub result: Result<String, String>,
    pub command_failed: bool,
}

/// What the person is shown of one background process the agent started (`neore/processes`): never a tool result, so the
/// model does not see it. The command is as the model is shown it (its first line, scrubbed).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessView {
    pub id: String,
    pub command: String,
    /// `running`, `exited`, `stopped` (ended by a stop) or `timedOut`.
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub started_at: u64,
    pub runtime_ms: u64,
    /// Bytes of output the agent holds for it: the last part of what it has written, at most the tail it keeps.
    pub output_bytes: u64,
}

/// A stop the person asked for, already signalled: [`PendingStop::finish`] waits a bounded time for the process to end and says
/// where it stands. It is run off the agent's main thread, which must go on hearing a cancel.
pub struct PendingStop(Box<dyn FnOnce() -> ProcessView + Send>);

impl PendingStop {
    pub fn new(finish: impl FnOnce() -> ProcessView + Send + 'static) -> PendingStop {
        PendingStop(Box::new(finish))
    }

    pub fn finish(self) -> ProcessView {
        (self.0)()
    }
}

pub trait Tool: Send + Sync {
    fn spec(&self) -> ToolSpec;

    /// The ACP tool kind: `read`, `edit`, `execute`, `fetch`, `search`, `other`, …
    fn kind(&self) -> &'static str {
        "other"
    }

    /// What the person is shown for this call.
    fn title(&self, _input: &Value) -> String {
        self.spec().name
    }

    /// Whether what [`Tool::preview`] shows is only an addition to a call that is asked about whole without it (a write that is
    /// followed by a formatter): a request too large with it is then asked without it, not refused.
    fn preview_is_extra(&self) -> bool {
        false
    }

    /// [`Tool::title`] for the request that asks about the call, which may say more where the folders decide it (the formatter a
    /// write is followed by). The title the record and the fold notes use stays [`Tool::title`].
    fn title_in(&self, _ctx: &Ctx, input: &Value) -> String {
        self.title(input)
    }

    /// Whether this call is asked about first, as an ACP permission request. A tool that answers `false` runs at once.
    fn needs_permission(&self, _ctx: &Ctx, _input: &Value) -> bool {
        true
    }

    /// What the person is shown of this call beside its input, when the call changes files: the paths it names, so a
    /// client can judge each, and the change in each. `Ok(None)` for a call that has nothing to add; `Err` with the
    /// reasons when the call cannot be made, so that nobody is asked about it.
    fn preview(&self, _ctx: &Ctx, _input: &Value) -> Result<Option<Preview>, String> {
        Ok(None)
    }

    /// The checklist this call asks the agent to show, from the same input. It is the only thing a tool can ask the agent to
    /// send to the client, and it is typed: the agent, on its one writer, builds the ACP `plan` update from it (applying the
    /// bounds and the scrub again) and sends it only when the call succeeded. A tool cannot name any other update.
    fn plan_update(&self, _input: &Value) -> Option<Vec<PlanEntry>> {
        None
    }

    /// What the call touches, so that the calls of one reply that touch the same file run in the order they were written and the
    /// others together (`locks.rs`; only when the agent runs a reply's calls together, the `s4b` arm). Judged when the call is
    /// about to begin, after every earlier call it could depend on has finished. A tool that does not say runs alone.
    fn footprint(&self, _ctx: &Ctx, _input: &Value) -> Footprint {
        Footprint::Exclusive
    }

    /// Runs the call, on a thread of its own. `cancel` is set when the turn is cancelled.
    fn run(&self, ctx: &Ctx, input: Value, cancel: &AtomicBool) -> Result<String, String>;

    /// Ends what this tool started for `session` (its process tree), called first on a cancel of that session's turn, before
    /// anything else is done. What another session started in an earlier turn (a background process) is not touched: a
    /// cancel is one session's. The command runs of the turn are the exception, and safe to end whole: they all belong to
    /// the one turn that runs, because only one turn runs at a time.
    fn cancel_session(&self, _session: &str) {}

    /// A `session/cancel` came while no turn of that session runs: whatever the tool keeps running for the session ends.
    fn cancel_idle(&self, _session: &str) {}

    /// Whether this tool keeps background processes that the person may list and stop (`neore/processes`,
    /// `neore/stopProcess`). The agent answers those two requests, and says so in its handshake, only while a tool does.
    fn controls_processes(&self) -> bool {
        false
    }

    /// The processes `session` started with this tool, for the person. Nothing of another session's.
    fn process_views(&self, _session: &str) -> Vec<ProcessView> {
        Vec::new()
    }

    /// Ends the process `id` that `session` started, because the person asked: not a call of the model, so it asks nothing and
    /// shows the model nothing but a note on the process's next result. `Err` with the reason when `session` has no such process.
    fn stop_process_for_person(&self, _session: &str, _id: &str) -> Result<PendingStop, String> {
        Err("this agent keeps no processes".into())
    }

    /// A new reply's calls are about to run: whatever the tool budgets across the calls of one reply starts over.
    fn begin_batch(&self) {}

    /// [`Tool::run`], with how a command ended besides its text; only the shell tool says more than its result does.
    fn run_checked(&self, ctx: &Ctx, input: Value, cancel: &AtomicBool) -> Ran {
        Ran {
            result: self.run(ctx, input, cancel),
            command_failed: false,
        }
    }

    /// The agent's input ended and it is stopping: whatever the tool holds beyond a call (a scratch folder) is let go.
    /// A call still running was ended by `cancel_session` first.
    fn shutdown(&self) {}
}

pub type Tools = Vec<Arc<dyn Tool>>;

/// The tool a model named. Models change the case of a name, so the match ignores it; an exact match wins.
pub fn find<'a>(tools: &'a Tools, name: &str) -> Option<&'a Arc<dyn Tool>> {
    let named = |wanted: &dyn Fn(&str) -> bool| tools.iter().find(|tool| wanted(&tool.spec().name));

    named(&|candidate| candidate == name)
        .or_else(|| named(&|candidate| candidate.eq_ignore_ascii_case(name.trim())))
}

/// The arguments a model wrote, read as JSON; a few slips are repaired once: a code fence, a trailing comma, a raw
/// newline inside a string, and a reply that stops before its brackets close. `None` when it still is not JSON.
/// Nothing is invented: only characters are added that close what the text had already opened.
pub fn repair_json(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    let trimmed = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed);
    let trimmed = trimmed.strip_suffix("```").unwrap_or(trimmed).trim();

    // A tool that takes no arguments is often called with an empty string.
    if trimmed.is_empty() {
        return Some(Value::Object(Default::default()));
    }

    let mut out = String::with_capacity(trimmed.len() + 8);
    let mut open: Vec<char> = Vec::new();
    let mut in_string = false;
    let mut escaped = false;

    for c in trimmed.chars() {
        if in_string {
            match c {
                _ if escaped => {
                    escaped = false;
                    out.push(c);
                }
                '\\' => {
                    escaped = true;
                    out.push(c);
                }
                '"' => {
                    in_string = false;
                    out.push(c);
                }
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                _ => out.push(c),
            }

            continue;
        }

        match c {
            '"' => {
                in_string = true;
                out.push(c);
            }
            '{' | '[' => {
                open.push(if c == '{' { '}' } else { ']' });
                out.push(c);
            }
            '}' | ']' => {
                drop_trailing_comma(&mut out);

                if open.last() == Some(&c) {
                    open.pop();
                    out.push(c);
                }
            }
            _ => out.push(c),
        }
    }

    if in_string {
        if escaped {
            out.pop();
        }

        out.push('"');
    }

    drop_trailing_comma(&mut out);

    // A key with no value yet.
    if out.ends_with(':') {
        out.push_str("null");
    }

    while let Some(closer) = open.pop() {
        out.push(closer);
    }

    serde_json::from_str(&out).ok()
}

fn drop_trailing_comma(out: &mut String) {
    let kept = out.trim_end().len();

    out.truncate(kept);

    if out.ends_with(',') {
        out.pop();
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn small_slips_are_repaired_and_nothing_else_is() {
        assert_eq!(repair_json(r#"{"a": 1,}"#), Some(json!({ "a": 1 })));
        assert_eq!(
            repair_json("```json\n{\"a\": [1, 2,]}\n```"),
            Some(json!({ "a": [1, 2] }))
        );
        assert_eq!(
            repair_json("{\"a\": \"line one\nline two\"}"),
            Some(json!({ "a": "line one\nline two" }))
        );
        assert_eq!(
            repair_json(r#"{"a": {"b": "cut"#),
            Some(json!({ "a": { "b": "cut" } }))
        );
        assert_eq!(
            repair_json(r#"{"a": 1, "b":"#),
            Some(json!({ "a": 1, "b": null }))
        );
        assert_eq!(repair_json(""), Some(json!({})));
        assert_eq!(repair_json("not json at all"), None);
        assert_eq!(repair_json("{'a': 1}"), None);
    }

    #[test]
    fn a_tool_is_found_by_its_name_in_any_case() {
        struct Named;

        impl Tool for Named {
            fn spec(&self) -> ToolSpec {
                ToolSpec {
                    name: "read_file".into(),
                    description: String::new(),
                    schema: json!({}),
                }
            }

            fn run(&self, _: &Ctx, _: Value, _: &AtomicBool) -> Result<String, String> {
                Ok(String::new())
            }
        }

        let tools: Tools = vec![Arc::new(Named)];

        assert!(find(&tools, "read_file").is_some());
        assert!(find(&tools, "READ_FILE ").is_some());
        assert!(find(&tools, "write_file").is_none());
    }
}
