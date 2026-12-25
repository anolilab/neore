//! Reading a tool result back (arm `s3a`): the handle a folded note and a summary give it, and the `recall` tool.
//!
//! A tool result is already written to the session's record when it is made (`exec.rs#settle_call`, scrubbed, cut at
//! [`MAX_FIELD`](super::saved)), so nothing is written twice: with the arm on, and the record and this tool there, the line
//! also carries a number, the **handle** (`T7`). A note that replaces a result in the request, and the list after a
//! compaction's summary, name the handle, and `recall` reads the line back. The handle is the record's own, so a result whose
//! line could not be written has none, and its note says the output is gone.
//!
//! The tool is read-only and takes nothing from the model but a handle and an offset: the file is the one of the session the
//! call is made in (the agent's own `Ctx::session`), found by the exact shape of its id, and what comes out is cut to a share
//! of the window and scrubbed again.

use std::sync::atomic::AtomicBool;

use serde_json::{json, Value};

use super::fold::label;
use super::*;
use crate::agent::locks::Footprint;
use crate::agent::provider::ToolSpec;

/// What the model calls the tool.
pub const NAME: &str = "recall";

/// The most bytes one call returns when the context gives no cap of its own.
const DEFAULT_CAP: usize = 30 * 1024;

impl Agent {
    /// Whether results get handles: the arm is on, there is a record to read them from and the tool that reads it.
    fn recall_on(&self) -> bool {
        self.cfg.context_policy.is_some()
            && self.cfg.sessions.is_some()
            && tools::find(&self.cfg.tools, NAME).is_some()
    }

    /// The handle for the result of the call `tool` of `size` bytes in `session_id`, if it earns one: one too small for a note
    /// stays as it is, and what `recall` itself returned is a copy of a result that already has its handle.
    pub(super) fn recall_handle(
        &mut self,
        session_id: &str,
        tool: &str,
        size: usize,
    ) -> Option<u32> {
        let floor = self.cfg.context_policy.as_ref()?.fold_floor;

        if !self.recall_on() || size <= floor || tool.trim().eq_ignore_ascii_case(NAME) {
            return None;
        }

        let session = self.sessions.get_mut(session_id)?;

        session.fold.last_handle += 1;

        Some(session.fold.last_handle)
    }

    /// The results of the reply that just ran are in the history (its last message): their handles are where they sit.
    pub(super) fn attach_handles(&mut self, session_id: &str) {
        let Some(session) = self.sessions.get_mut(session_id) else {
            return;
        };
        let at = session.history.len().saturating_sub(1);
        let mut pending = std::mem::take(&mut session.fold.pending);

        if pending.is_empty() {
            return;
        }

        for (index, block) in session
            .history
            .get(at)
            .into_iter()
            .flat_map(|message| message.blocks.iter().enumerate())
        {
            if let Block::ToolResult { id, .. } = block {
                if let Some(handle) = pending.remove(id) {
                    session.fold.handles.insert((at, index), handle);
                }
            }
        }
    }
}

/// The tool that reads a result back by its handle.
pub struct Recall {
    folder: crate::agent_sessions::Folder,
    scrub: Scrubber,
}

impl Recall {
    pub fn new(folder: crate::agent_sessions::Folder, scrub: Scrubber) -> Recall {
        Recall { folder, scrub }
    }
}

/// `T7` (or `t7`, or `7`) as a number.
fn parse_handle(text: &str) -> Option<u32> {
    let text = text.trim();

    text.strip_prefix(['T', 't'])
        .unwrap_or(text)
        .parse()
        .ok()
        .filter(|handle| *handle > 0)
}

impl Tool for Recall {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: NAME.into(),
            description: "Reads again the output of an earlier tool call that no longer shows in full, by the handle a folded note or the list after the summary gives it (T1, T2, ...). Read only; it runs nothing and gives back the text as it was first returned. A long output comes in parts: give offset (a byte count, from 0) to read on from where the last part ended.".into(),
            schema: json!({ "type": "object", "properties": {
                "handle": { "type": "string" },
                "offset": { "type": "integer", "minimum": 0 },
            }, "required": ["handle"] }),
        }
    }

    fn kind(&self) -> &'static str {
        "read"
    }

    fn title(&self, input: &Value) -> String {
        let handle = input.get("handle").and_then(Value::as_str).unwrap_or("");

        format!("recall {}", handle.chars().take(20).collect::<String>())
    }

    /// It reads the agent's own record of this session and nothing the person's folders hold.
    fn needs_permission(&self, _ctx: &Ctx, _input: &Value) -> bool {
        false
    }

    fn footprint(&self, _ctx: &Ctx, _input: &Value) -> Footprint {
        Footprint::Free
    }

    fn run(&self, ctx: &Ctx, input: Value, _cancel: &AtomicBool) -> Result<String, String> {
        let handle = input
            .get("handle")
            .and_then(Value::as_str)
            .and_then(parse_handle)
            .ok_or("handle must be a handle as a note gives it, such as T3")?;
        let offset = match input.get("offset") {
            None | Some(Value::Null) => 0,
            Some(value) => value
                .as_u64()
                .and_then(|offset| usize::try_from(offset).ok())
                .ok_or("offset must be a whole number of bytes, from 0")?,
        };
        let (text, _) = self
            .folder
            .result_of(&ctx.session, handle)
            .map_err(|_| "the record of this session could not be read".to_owned())?
            .ok_or_else(|| format!("no result is kept under {} in this session", label(handle)))?;
        // Scrubbed again: the line was scrubbed when it was written, with the keys this agent had then.
        let text = self.scrub.scrub(&text);

        if offset > text.len() {
            return Err(format!(
                "offset {offset} is past the end of {} ({} bytes)",
                label(handle),
                text.len()
            ));
        }

        let start = (offset..=text.len())
            .find(|at| text.is_char_boundary(*at))
            .unwrap_or(text.len());
        let cap = ctx.result_cap.unwrap_or(DEFAULT_CAP).max(1024);
        let (shown, more) = crate::actions::cap_utf8(&text[start..], cap);
        let end = start + shown.len();

        if more {
            Ok(format!(
                "{shown}\n[{}: bytes {start} to {end} of {}; call recall again with offset {end} for the rest]",
                label(handle),
                text.len()
            ))
        } else if start > 0 {
            Ok(format!(
                "{shown}\n[{}: bytes {start} to {end} of {}, the end]",
                label(handle),
                text.len()
            ))
        } else {
            Ok(shown)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_sessions::Folder;
    use crate::test_dir::TestDir;

    const ID: &str = "neore-00000000000000000000000000000001";

    fn ctx() -> Ctx {
        Ctx {
            session: ID.into(),
            cwd: "/x".into(),
            read_only: false,
            approved: None,
            result_cap: Some(1024),
        }
    }

    fn recall_with(lines: &[Value]) -> (TestDir, Recall) {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

        let dir = TestDir::new(&format!(
            "agent-recall-{}",
            NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        let folder = Folder::at(dir.path());

        folder
            .create(
                ID,
                &json!({ "t": "header", "v": 1, "id": ID, "cwd": "/x", "at": 0 }),
            )
            .unwrap();

        for line in lines {
            folder.append(ID, line).unwrap();
        }

        (
            dir,
            Recall::new(folder, Scrubber::new(vec!["hunter2hunter2".into()])),
        )
    }

    fn result(id: &str, content: &str, handle: Option<u32>) -> Value {
        let mut line = json!({ "t": "result", "id": id, "content": content, "error": false });

        if let Some(handle) = handle {
            line["h"] = json!(handle);
        }

        line
    }

    fn run(tool: &Recall, input: Value) -> Result<String, String> {
        tool.run(&ctx(), input, &AtomicBool::new(false))
    }

    #[test]
    fn a_handle_reads_the_one_line_that_carries_it() {
        let (_dir, tool) = recall_with(&[
            result("call_0", "first output", Some(1)),
            result("call_0", "second output, same call id", Some(2)),
            result("call_1", "never given a handle", None),
        ]);

        assert_eq!(
            run(&tool, json!({ "handle": "T1" })).unwrap(),
            "first output"
        );
        assert_eq!(
            run(&tool, json!({ "handle": "t2" })).unwrap(),
            "second output, same call id"
        );
        assert_eq!(
            run(&tool, json!({ "handle": "2" })).unwrap(),
            "second output, same call id"
        );
        assert!(run(&tool, json!({ "handle": "T3" }))
            .unwrap_err()
            .contains("no result is kept under T3"));
    }

    #[test]
    fn a_bad_handle_or_offset_is_refused_without_reading_anything() {
        let (_dir, tool) = recall_with(&[result("a", "text", Some(1))]);

        for input in [
            json!({}),
            json!({ "handle": "" }),
            json!({ "handle": "T0" }),
            json!({ "handle": "../T1" }),
            json!({ "handle": "T-1" }),
            json!({ "handle": 7 }),
            json!({ "handle": "T1", "offset": -1 }),
            json!({ "handle": "T1", "offset": "x" }),
            json!({ "handle": "T1", "offset": 5 }),
        ] {
            assert!(run(&tool, input.clone()).is_err(), "{input}");
        }
    }

    #[test]
    fn a_long_result_comes_in_capped_parts_that_join_up() {
        let whole: String = (0..600).map(|n| format!("line {n:04}\n")).collect();
        let (_dir, tool) = recall_with(&[result("a", &whole, Some(1))]);
        let mut got = String::new();
        let mut offset = 0;

        loop {
            let part = run(&tool, json!({ "handle": "T1", "offset": offset })).unwrap();

            assert!(part.len() <= 1024 + 200, "{} bytes", part.len());

            match part.rsplit_once("\n[T1: bytes ") {
                Some((text, note)) => {
                    got.push_str(text);

                    if note.ends_with("the end]") {
                        break;
                    }

                    offset = got.len();
                }
                None => {
                    got.push_str(&part);

                    break;
                }
            }
        }

        assert_eq!(got, whole);
    }

    #[test]
    fn what_comes_out_is_scrubbed_again_and_only_this_sessions_record_is_read() {
        let (dir, tool) = recall_with(&[result("a", "key hunter2hunter2 here", Some(1))]);
        let shown = run(&tool, json!({ "handle": "T1" })).unwrap();

        assert!(!shown.contains("hunter2hunter2"), "{shown}");

        // Another session's record is never reached: the id is the call's own, not an argument.
        let other = Folder::at(dir.path());

        other
            .create(
                "neore-00000000000000000000000000000002",
                &json!({ "t": "header", "v": 1, "id": "x", "cwd": "/x", "at": 0 }),
            )
            .unwrap();
        other
            .append(
                "neore-00000000000000000000000000000002",
                &result("a", "someone else's", Some(1)),
            )
            .unwrap();

        assert!(!run(&tool, json!({ "handle": "T1" }))
            .unwrap()
            .contains("someone else"));
    }

    #[test]
    fn it_asks_nothing_and_holds_no_file() {
        let (_dir, tool) = recall_with(&[]);

        assert!(!tool.needs_permission(&ctx(), &json!({})));
        assert!(matches!(
            tool.footprint(&ctx(), &json!({})),
            Footprint::Free
        ));
        assert_eq!(tool.kind(), "read");
    }
}
