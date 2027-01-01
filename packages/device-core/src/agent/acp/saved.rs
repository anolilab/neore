//! Saved sessions: what the agent writes to its record as a session runs, and `session/load`, which reads it back.
//!
//! The record is an event log (`crate::agent_sessions` holds the file): every line is one [`Record`], appended as it
//! happens and never changed, and the conversation is **derived** from the lines by [`restore`]. Two views come out of it:
//! the *transcript* (every message, in order, which `session/load` replays to the host) and the *history* (what the model
//! is sent, with every compaction's splice applied). A compaction therefore loses nothing from the record.
//!
//! What a line holds is closed on purpose: the messages of the conversation (the person's prompts, the model's text, a tool's
//! name, input and result), the folder, the three settings of a session and what its calls cost. It never copies anything from the person's
//! variables, a server's environment, the first line of standard input, or the request that opened the session (its
//! `mcpServers` carry an environment). [`Agent::save`] is the one writer: it cuts every string past [`MAX_FIELD`] and
//! scrubs the line before it is written, and the model's reasoning blocks are not saved (their signatures bind them to the
//! exact request that made them).

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::*;
use crate::agent_sessions::{self as store, Appended};

mod record;

pub(super) use self::record::{add_prompt, Record};
use self::record::{restore, UNKNOWN_OUTCOME};

/// The longest string kept whole in a line, in bytes (the rest is cut and says so).
const MAX_FIELD: usize = 512 * 1024;

/// ACP's "resource not found".
pub(super) const NOT_FOUND: i64 = -32002;

/// Whether a session is being saved.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Saving {
    /// Nothing is written until the first prompt: a session that only opened leaves no file.
    Waiting,
    On,
    /// A write failed, the file is full or was deleted: the session goes on and is not saved any more.
    Off,
}

/// `text` cut to [`MAX_FIELD`] bytes, with a note of how much went.
fn cut(text: &str) -> String {
    let (kept, was_cut) = crate::actions::cap_utf8(text, MAX_FIELD);

    if was_cut {
        format!(
            "{kept}\n[… {} bytes were cut from the saved copy …]",
            text.len() - kept.len()
        )
    } else {
        kept
    }
}

/// Every string inside `value` cut to [`MAX_FIELD`]: a model's call can carry a file, so the input is cut too.
fn cut_strings(value: &mut Value) {
    match value {
        Value::String(text) if text.len() > MAX_FIELD => *text = cut(text),
        Value::Array(items) => items.iter_mut().for_each(cut_strings),
        Value::Object(map) => map.values_mut().for_each(cut_strings),
        _ => {}
    }
}

impl Record {
    fn config_of(session: &Session) -> Record {
        Record::Config {
            model: session.model.clone(),
            effort: session.effort.id().to_owned(),
            mode: session.mode.clone(),
        }
    }
}

/// The line as it is written: scrubbed, then cut. In that order, so a key that straddles the cut is found whole and not left
/// half in the text that is kept.
fn sealed(scrub: &Scrubber, record: &Record) -> Value {
    let mut line = scrub.scrub_json(&record.to_json());

    cut_strings(&mut line);

    line
}

impl Agent {
    /// Adds one line to the session's record: **the one writer**. The session is saved from its first prompt; a write that
    /// fails, a file at its size limit and a record the person deleted all end the saving of that session (it goes on, and is
    /// said once), and the record then says so in a last line, which `session/load` refuses. Whether the line was written.
    pub(super) fn save(&mut self, session_id: &str, record: Record) -> bool {
        let Some(folder) = self.cfg.sessions.clone() else {
            return false;
        };
        let scrub = &self.cfg.scrub;
        let Some(session) = self.sessions.get_mut(session_id) else {
            return false;
        };

        if session.saving == Saving::Off {
            return false;
        }

        let mut lines = vec![record];

        if session.saving == Saving::Waiting {
            let at = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |since| since.as_millis() as u64);
            let header = Record::Header {
                v: store::FORMAT,
                id: session_id.to_owned(),
                cwd: session.cwd.clone(),
                at,
            };

            // The id of a new session was made for this file: an existing one is not written to.
            if let Err(error) = folder.create(session_id, &sealed(scrub, &header)) {
                eprintln!(
                    "neore-host agent: this session is not saved ({})",
                    error.kind()
                );
                session.saving = Saving::Off;

                return false;
            }

            session.saving = Saving::On;
            lines.insert(0, Record::config_of(session));
        }

        for line in &lines {
            let why = match folder.append(session_id, &sealed(scrub, line)) {
                Ok(Appended::Written) => continue,
                Ok(Appended::Full) => "its record is at its size limit".to_owned(),
                Ok(Appended::TooLong) => "a line of its record was too long".to_owned(),
                Ok(Appended::Gone) => {
                    session.saving = Saving::Off;
                    eprintln!("neore-host agent: this session is not saved any more: its record was deleted");

                    return false;
                }
                Err(error) => format!("its record could not be written ({})", error.kind()),
            };

            session.saving = Saving::Off;
            eprintln!("neore-host agent: this session is not saved any more: {why}");

            // The record says it is not complete, so a later load is refused instead of answering with an old conversation.
            let _ = folder.append_last(session_id, &sealed(scrub, &Record::Stopped { why }));

            return false;
        }

        true
    }

    /// The session's settings changed.
    pub(super) fn save_config(&mut self, session_id: &str) {
        let Some(session) = self.sessions.get(session_id) else {
            return;
        };

        // Until the first prompt there is no file; the settings are written with its first lines.
        if session.saving == Saving::On {
            let line = Record::config_of(session);

            self.save(session_id, line);
        }
    }

    /// `session/load`: the whole conversation is replayed as updates, and then the request is answered with the session's
    /// options. A session that is not saved here is ACP's "not found"; one whose record stopped growing is refused.
    pub(super) fn load_session(&mut self, id: Value, params: &Value, turn_running: bool) {
        let Some(folder) = self.cfg.sessions.clone() else {
            return self.out.send(error_frame(id, -32601, "method not found"));
        };

        if turn_running {
            return self.out.send(error_frame(
                id,
                -32600,
                "a prompt is running in this process",
            ));
        }

        let Some(session_id) = params.get("sessionId").and_then(Value::as_str) else {
            return self
                .out
                .send(error_frame(id, -32602, "sessionId is required"));
        };
        let Some(cwd) = params
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|cwd| !cwd.is_empty())
        else {
            return self.out.send(error_frame(id, -32602, "cwd is required"));
        };
        // The same judgment as `session/new`: a standalone launch works only inside its roots, so a saved session (whose folder
        // the client names again at the load) is not a way into another one. Before the record is opened.
        if let Some(admit) = &self.cfg.admit_cwd {
            if let Err(reason) = admit(cwd) {
                return self.out.send(error_frame(id, -32602, &reason));
            }
        }

        let not_found = |id: Value| error_frame(id, NOT_FOUND, "no saved session has that id");

        // Not the shape of an id this agent makes (also any other spelling of one that is): nothing is opened.
        if !store::is_session_id(session_id) {
            return self.out.send(not_found(id));
        }

        if self.sessions.contains_key(session_id) {
            return self
                .out
                .send(error_frame(id, -32602, "that session is already open"));
        }

        let log = match folder.load(session_id) {
            Ok(Some(log)) => log,
            Ok(None) => return self.out.send(not_found(id)),
            Err(error) => {
                eprintln!(
                    "neore-host agent: a saved session could not be read ({})",
                    error.kind()
                );

                return self.out.send(error_frame(
                    id,
                    -32603,
                    "the saved session could not be read",
                ));
            }
        };
        let restored = match restore(&log.records) {
            Ok(restored) => restored,
            Err(reason) => return self.out.send(error_frame(id, -32603, &reason)),
        };

        if let Some(why) = &restored.stopped {
            let message =
                format!("this saved session is not complete: it stopped being saved ({why})");

            return self.out.send(error_frame(id, -32603, &message));
        }

        let models = match self.models() {
            Ok(models) => models,
            Err((code, message)) => return self.out.send(error_frame(id, code, &message)),
        };
        // Before the session exists: a refusal replays nothing and writes nothing to the record.
        let (model, models, changed) = match self.saved_model(restored.model.as_deref(), models) {
            Ok(chosen) => chosen,
            Err((message, data)) => {
                return self.out.send(error_frame_with(id, -32603, &message, data));
            }
        };
        let stamp = self.instruction_stamp(cwd);
        let mut session = Session::new(
            cwd,
            self.session_context(cwd),
            models,
            self.session_tools(params),
            Saving::On,
        );

        session.instruction_stamp = stamp;
        session.model = model;
        session.effort = restored
            .effort
            .as_deref()
            .and_then(Effort::parse)
            .unwrap_or(Effort::Default);
        session.mode = restored
            .mode
            .clone()
            .filter(|mode| MODES.iter().any(|(known, _)| known == mode))
            .unwrap_or_else(|| MODES[0].0.to_owned());
        session.cost = restored.cost;
        session.history = restored.history;
        session.join_next_prompt = restored.join_next_prompt;
        session.turn_start = restored.turn_start;
        session.fold.lead = restored.lead;
        session.fold.handles = restored.handles;
        session.fold.last_handle = restored.next_handle.saturating_sub(1);
        // The reasoning blocks were not saved: what is sent never carries them, as after a compaction.
        session.fold.edited_at = session.history.len();

        let mut result = self.session_result(&session);

        if let Some(from) = changed {
            result["_meta"] =
                json!({ "neore/modelChanged": { "from": from, "to": session.model } });
        }

        self.sessions.insert(session_id.to_owned(), session);

        // What this load did to the record is written before anything is replayed.
        for line in restored.repairs {
            self.save(session_id, line);
        }

        self.replay(session_id, &restored.transcript);
        self.out.send(json!({ "id": id, "result": result }));
    }

    /// The model a loaded session runs: the one it was saved with while it is offered, or while its provider is set up and its
    /// list did not arrive (the list is a convenience that may be slow or down). A model that is not offered any more gives way
    /// to the first model of the SAME provider (every model's value is `<provider>:<id>`, so the record already tells which), and
    /// the load's answer says so. When that provider offers none (it is not set up now, its list is empty, or the saved value
    /// names no provider) the load is refused instead: the conversation is never sent to a provider the person did not pick for
    /// it. The refusal is returned before the session exists, so nothing is replayed and nothing is written to the record.
    fn saved_model(
        &self,
        saved: Option<&str>,
        models: Arc<Vec<ModelEntry>>,
    ) -> Result<SavedModel, (String, Value)> {
        let Some(saved) = saved else {
            // A record with no model: the session starts as a new one does.
            let first = models[0].value.clone();

            return Ok((first, models, None));
        };

        if models.iter().any(|entry| entry.value == saved) {
            return Ok((saved.to_owned(), models, None));
        }

        let provider = saved.split_once(':').map(|(name, _)| name);
        let unlisted = provider.is_some_and(|name| {
            self.cfg.providers.iter().any(|known| known.name() == name)
                && !self.listed.contains(name)
        });

        if unlisted {
            let mut kept = vec![ModelEntry {
                value: saved.to_owned(),
                name: saved.to_owned(),
                context: None,
                price: None,
                cache_price: CachePrice::default(),
            }];

            kept.extend(models.iter().cloned());

            return Ok((saved.to_owned(), Arc::new(kept), None));
        }

        let own = provider.and_then(|name| {
            models.iter().find(|entry| {
                entry
                    .value
                    .split_once(':')
                    .is_some_and(|(prefix, _)| prefix == name)
            })
        });

        match own {
            Some(entry) => Ok((entry.value.clone(), models.clone(), Some(saved.to_owned()))),
            None => Err(model_unavailable(provider)),
        }
    }

    /// The conversation as updates, in order: the person's words, the model's text, each call with its outcome.
    fn replay(&mut self, session_id: &str, transcript: &[Message]) {
        let mut prompt = 0u64;

        for (at, message) in transcript.iter().enumerate() {
            // The outcomes of this reply's calls are in the message after it: ids repeat between replies.
            let outcomes: HashMap<&str, (&str, bool)> = transcript
                .get(at + 1)
                .filter(|next| message.role == Role::Assistant && next.role == Role::User)
                .into_iter()
                .flat_map(|next| &next.blocks)
                .filter_map(|block| match block {
                    Block::ToolResult {
                        id,
                        content,
                        is_error,
                    } => Some((id.as_str(), (content.as_str(), *is_error))),
                    _ => None,
                })
                .collect();

            for block in &message.blocks {
                match (message.role, block) {
                    (Role::User, Block::Text(text)) => {
                        prompt += 1;
                        self.update(
                            session_id,
                            json!({
                                "sessionUpdate": "user_message_chunk",
                                "messageId": format!("saved-{prompt}"),
                                "content": { "type": "text", "text": text },
                            }),
                        );
                    }
                    (Role::Assistant, Block::Text(text)) => {
                        self.chunk(session_id, "agent_message_chunk", text);
                    }
                    (Role::Assistant, Block::ToolUse { id, name, input }) => {
                        let tool = self
                            .sessions
                            .get(session_id)
                            .and_then(|session| tools::find(&session.tools, name))
                            .cloned();
                        let (title, kind) = tool.as_ref().map_or_else(
                            || (name.clone(), "other"),
                            |tool| (tool.title(input), tool.kind()),
                        );
                        let (content, failed) = outcomes
                            .get(id.as_str())
                            .copied()
                            .unwrap_or((UNKNOWN_OUTCOME, true));

                        self.update(session_id, json!({
                            "sessionUpdate": "tool_call", "toolCallId": id, "title": title, "kind": kind,
                            "status": ToolStatus::Pending.as_str(), "rawInput": input,
                        }));
                        self.update(session_id, json!({
                            "sessionUpdate": "tool_call_update", "toolCallId": id,
                            "status": if failed { ToolStatus::Failed } else { ToolStatus::Completed }.as_str(),
                            "content": [text_block(&shown(content))],
                        }));
                    }
                    _ => {}
                }
            }
        }
    }
}

/// What a load runs on: the model, the list to offer (the saved model is put first when it is kept without a list), and the model the
/// session was saved with when it was replaced.
type SavedModel = (String, Arc<Vec<ModelEntry>>, Option<String>);

/// The refusal of a load whose provider offers no model: the words, and `data` (`reason`, and the provider's name when it has the
/// shape of one) for a host that tells this refusal from the others without reading the words.
fn model_unavailable(provider: Option<&str>) -> (String, Value) {
    let name = provider.filter(|name| {
        (1..=40).contains(&name.len())
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    });
    let message = match name {
        Some(name) => format!(
            "no model of {name} is offered, so this saved session was not resumed on another provider's model"
        ),
        None => "the saved session's model names no provider that is set up, so it was not resumed on another provider's model"
            .to_owned(),
    };

    (
        message,
        json!({ "reason": "model_unavailable", "provider": name }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prompt(text: &str) -> Record {
        Record::Prompt { text: text.into() }
    }

    fn reply(blocks: Vec<Block>) -> Record {
        Record::Reply {
            message: Message {
                role: Role::Assistant,
                blocks,
            },
        }
    }

    #[test]
    fn a_line_holds_no_reasoning_and_no_field_past_the_limit() {
        let record = reply(vec![
            Block::Thinking {
                text: "t".into(),
                signature: "s".into(),
            },
            Block::RedactedThinking { data: "d".into() },
            Block::Text("hello".into()),
        ]);
        let line = sealed(&Scrubber::default(), &record);

        assert_eq!(line["message"]["blocks"].as_array().unwrap().len(), 1);

        // Every string is cut in the one writer: a prompt, a result and a tool call's input alike.
        let long = "é".repeat(MAX_FIELD);

        for record in [
            prompt(&long),
            Record::Result {
                handle: None,
                id: "c".into(),
                content: long.clone(),
                is_error: false,
            },
            reply(vec![Block::ToolUse {
                id: "c".into(),
                name: "write_file".into(),
                input: json!({ "content": long }),
            }]),
        ] {
            let line = sealed(&Scrubber::default(), &record).to_string();

            assert!(line.len() < MAX_FIELD + 1_000, "{} bytes", line.len());
            assert!(line.contains("were cut from the saved copy"));
        }
    }

    #[test]
    fn a_key_across_the_cut_is_not_left_half_in_the_line() {
        let key = "sk-test-planted";
        let scrub = Scrubber::new([key.to_owned()]);
        // The key starts twelve bytes before the cut: with the cut first, twelve of its fifteen bytes would be kept.
        let text = format!("{}{key}{}", "x".repeat(MAX_FIELD - 12), "y".repeat(100));
        let line = sealed(&scrub, &prompt(&text)).to_string();

        assert!(
            !line.contains("sk-test"),
            "{}",
            &line[line.len().min(MAX_FIELD - 40)..]
        );
        assert!(line.contains("were cut from the saved copy") || line.len() < MAX_FIELD + 1_000);
    }
}
