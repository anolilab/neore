//! The one writer of the output, and the updates a turn sends through it.

use super::*;

/// The most a tool's result is shown in the transcript; the model gets all of it.
pub(super) const SHOWN_RESULT_CHARS: usize = 16 * 1024;

/// Where a tool call stands, as ACP spells it.
#[derive(Clone, Copy)]
pub(super) enum ToolStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

impl ToolStatus {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            ToolStatus::Pending => "pending",
            ToolStatus::InProgress => "in_progress",
            ToolStatus::Completed => "completed",
            ToolStatus::Failed => "failed",
        }
    }

    /// A call that is not over: what a cancel or an error closes.
    fn is_open(self) -> bool {
        matches!(self, ToolStatus::Pending | ToolStatus::InProgress)
    }
}

pub(super) struct Out {
    pub(super) writer: Box<dyn Write + Send>,
    pub(super) closed: bool,
}

impl Out {
    pub(super) fn send(&mut self, mut frame: Value) {
        if self.closed {
            return;
        }

        frame["jsonrpc"] = json!("2.0");

        // The whole frame and its newline in one write: formatting into the writer hands it the frame in many small
        // pieces, and a reader that looks between two of them sees half a frame.
        let mut line = frame.to_string();

        line.push('\n');

        if self
            .writer
            .write_all(line.as_bytes())
            .and_then(|()| self.writer.flush())
            .is_err()
        {
            self.closed = true;
        }
    }
}

pub(super) fn error_frame(id: Value, code: i64, message: &str) -> Value {
    json!({ "id": id, "error": { "code": code, "message": message } })
}

/// An error answer with a machine-readable `data` beside its message, for a refusal the host tells from the others without its text.
pub(super) fn error_frame_with(id: Value, code: i64, message: &str, data: Value) -> Value {
    json!({ "id": id, "error": { "code": code, "message": message, "data": data } })
}

pub(super) fn text_block(text: &str) -> Value {
    json!({ "type": "content", "content": { "type": "text", "text": text } })
}

pub(super) fn shown(text: &str) -> String {
    text.chars().take(SHOWN_RESULT_CHARS).collect()
}

impl Agent {
    pub(super) fn update(&mut self, session: &str, body: Value) {
        self.out.send(json!({ "method": "session/update", "params": { "sessionId": session, "update": body } }));
    }

    /// The ACP `plan` update: the whole checklist, which a client shows in place of the last one. The one update a tool can ask
    /// for, built here from typed entries, so it carries nothing but their fields. This is the one place the entries are
    /// bounded and scrubbed: at most [`PLAN_MAX_ENTRIES`] of them and [`PLAN_MAX_CHARS`] characters each, a key removed
    /// BEFORE the cut so none can straddle it.
    pub(super) fn plan_update(&mut self, session: &str, entries: &[PlanEntry]) {
        let entries: Vec<PlanEntry> = entries
            .iter()
            .take(PLAN_MAX_ENTRIES)
            .map(|entry| PlanEntry {
                content: self
                    .cfg
                    .scrub
                    .scrub(&entry.content)
                    .chars()
                    .take(PLAN_MAX_CHARS)
                    .collect(),
                ..entry.clone()
            })
            .collect();

        self.update(
            session,
            json!({ "sessionUpdate": "plan", "entries": entries }),
        );
    }

    pub(super) fn chunk(&mut self, session: &str, kind: &str, text: &str) {
        self.update(
            session,
            json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } }),
        );
    }

    pub(super) fn tool_call(
        &mut self,
        turn: &mut Turn,
        id: &str,
        title: &str,
        kind: &str,
        status: ToolStatus,
        input: Option<&Value>,
    ) {
        let mut body = json!({ "sessionUpdate": "tool_call", "toolCallId": id, "title": title, "kind": kind, "status": status.as_str() });

        if let Some(input) = input {
            body["rawInput"] = input.clone();
        }

        if status.is_open() {
            turn.open.push(id.to_owned());
        }

        self.update(&turn.session.clone(), body);
    }

    pub(super) fn tool_update(
        &mut self,
        turn: &mut Turn,
        id: &str,
        status: ToolStatus,
        text: Option<&str>,
    ) {
        let mut body = json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "status": status.as_str() });

        if let Some(text) = text {
            body["content"] = json!([text_block(&shown(text))]);
        }

        if !status.is_open() {
            turn.open.retain(|open| open != id);
        }

        self.update(&turn.session.clone(), body);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    /// A writer that keeps each write it is handed apart.
    struct Writes(Arc<Mutex<Vec<Vec<u8>>>>);

    impl Write for Writes {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().push(buf.to_vec());

            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn a_frame_reaches_the_writer_as_one_write_that_ends_in_its_newline() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let mut out = Out {
            writer: Box::new(Writes(Arc::clone(&writes))),
            closed: false,
        };

        out.send(json!({ "method": "session/update", "params": { "text": "a longer text, so that the frame is many tokens" } }));

        let writes = writes.lock().unwrap();

        assert_eq!(
            writes.len(),
            1,
            "a reader between two writes sees half a frame"
        );
        assert!(writes[0].ends_with(b"\n"));
        assert!(serde_json::from_slice::<Value>(&writes[0]).is_ok());
    }
}
