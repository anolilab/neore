//! Saved sessions: what the agent writes to its record as a session runs, and `session/load`, which reads it back.
//!
//! The record is an event log (`crate::agent_sessions` holds the file): every line is one [`Record`], appended as it
//! happens and never changed, and the conversation is **derived** from the lines by [`restore`]. Two views come out of it:
//! the *transcript* (every message, in order, which `session/load` replays to the host) and the *history* (what the model
//! is sent, with every compaction's splice applied). A compaction therefore loses nothing from the record.
//!
//! What a line holds is closed on purpose: the messages of the conversation (the person's prompts, the model's text, a tool's
//! name, input and result), the folder and the three settings of a session. It never copies anything from the person's
//! variables, a server's environment, the first line of standard input, or the request that opened the session (its
//! `mcpServers` carry an environment). [`Agent::save`] is the one writer: it cuts every string past [`MAX_FIELD`] and
//! scrubs the line before it is written, and the model's reasoning blocks are not saved (their signatures bind them to the
//! exact request that made them).

use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::fold::{self, Lead};
use super::*;
use crate::agent_sessions::{self as store, Appended};

/// What the model is told of a call that was recorded and has no result: the process ended while it ran.
pub(super) const UNKNOWN_OUTCOME: &str =
    "interrupted; its effect is unknown; check before repeating it";
/// What it is told of a call whose turn ended before it was started.
pub(super) const NOT_RUN: &str = "interrupted before it started; it was not run";
/// A turn that ended the agent this many times (the first time and each time the person went on with it) is given up.
pub(super) const MAX_ENDS: u32 = 3;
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

/// One line of a record, by its `t`.
#[derive(Clone, Debug, PartialEq)]
pub(super) enum Record {
    /// `v` (the format), `id`, `cwd`, `at` (ms): the first line.
    Header {
        v: u64,
        id: String,
        cwd: String,
        at: u64,
    },
    /// The session's settings now.
    Config {
        model: String,
        effort: String,
        mode: String,
    },
    /// The person's words: a new turn, or more words for the one that was cut off.
    Prompt { text: String },
    /// The model's reply, written **before** its calls run.
    Reply { message: Message },
    /// A call is about to run (written before it does).
    Start { id: String },
    Result {
        id: String,
        content: String,
        is_error: bool,
    },
    /// The turn is over; `why` is a stop reason, a failure code or `abandoned`.
    End { why: String },
    /// A compaction replaced the first `cut` messages of the history by the message of `lead`.
    Splice { cut: usize, lead: Lead },
    /// The session was loaded while its last turn had no `End`.
    Resume,
    /// That turn ended the agent too many times: the model's history is cut back to its prompt and this note.
    Abandon { note: String },
    /// The saving of this session stopped (a full file, a line too long, a write that failed): the record is not complete.
    Stopped { why: String },
}

/// A message as a line holds it: without its reasoning blocks.
fn message_json(message: &Message) -> Value {
    Message {
        role: message.role,
        blocks: message
            .blocks
            .iter()
            .filter(|block| {
                !matches!(
                    block,
                    Block::Thinking { .. } | Block::RedactedThinking { .. }
                )
            })
            .cloned()
            .collect(),
    }
    .to_json()
}

impl Record {
    pub(super) fn to_json(&self) -> Value {
        match self {
            Record::Header { v, id, cwd, at } => {
                json!({ "t": "header", "v": v, "id": id, "cwd": cwd, "at": at })
            }
            Record::Config {
                model,
                effort,
                mode,
            } => {
                json!({ "t": "cfg", "model": model, "effort": effort, "mode": mode })
            }
            Record::Prompt { text } => json!({ "t": "prompt", "text": text }),
            Record::Reply { message } => {
                json!({ "t": "assistant", "message": message_json(message) })
            }
            Record::Start { id } => json!({ "t": "start", "id": id }),
            Record::Result {
                id,
                content,
                is_error,
            } => {
                json!({ "t": "result", "id": id, "content": content, "error": is_error })
            }
            Record::End { why } => json!({ "t": "end", "why": why }),
            Record::Splice { cut, lead } => {
                json!({ "t": "splice", "cut": cut, "lead": { "summary": lead.summary, "prompts": lead.prompts } })
            }
            Record::Resume => json!({ "t": "resume" }),
            Record::Abandon { note } => json!({ "t": "abandon", "note": note }),
            Record::Stopped { why } => json!({ "t": "stopped", "why": why }),
        }
    }

    /// The record a line holds; `None` for a kind this build does not know or a line that lacks a field.
    pub(super) fn from_json(line: &Value) -> Option<Record> {
        let text = |key: &str| line.get(key).and_then(Value::as_str).map(str::to_owned);

        Some(match line.get("t")?.as_str()? {
            "header" => Record::Header {
                v: line.get("v")?.as_u64()?,
                id: text("id")?,
                cwd: text("cwd")?,
                at: line.get("at").and_then(Value::as_u64).unwrap_or(0),
            },
            "cfg" => Record::Config {
                model: text("model")?,
                effort: text("effort")?,
                mode: text("mode")?,
            },
            "prompt" => Record::Prompt {
                text: text("text")?,
            },
            "assistant" => Record::Reply {
                message: Message::from_json(line.get("message")?)?,
            },
            "start" => Record::Start { id: text("id")? },
            "result" => Record::Result {
                id: text("id")?,
                content: text("content")?,
                is_error: line.get("error").and_then(Value::as_bool).unwrap_or(false),
            },
            "end" => Record::End { why: text("why")? },
            "splice" => {
                let lead = line.get("lead")?;

                Record::Splice {
                    cut: line.get("cut")?.as_u64()? as usize,
                    lead: Lead {
                        summary: lead.get("summary")?.as_str()?.to_owned(),
                        prompts: lead
                            .get("prompts")?
                            .as_array()?
                            .iter()
                            .filter_map(|prompt| prompt.as_str().map(str::to_owned))
                            .collect(),
                    },
                }
            }
            "resume" => Record::Resume,
            "abandon" => Record::Abandon {
                note: text("note")?,
            },
            "stopped" => Record::Stopped { why: text("why")? },
            _ => return None,
        })
    }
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

/// Adds the person's words to `history`: as a message after the last, or, when `join`, to the last when that is the
/// person's (a loaded session whose turn was cut off ends with the person's message or the outcomes of its calls, and two
/// messages of one side in a row are not valid for every provider). The one place a prompt enters a history, live and in
/// [`restore`]. Returns the index of the message that holds it.
pub(super) fn add_prompt(history: &mut Vec<Message>, text: &str, join: bool) -> usize {
    match history.last_mut() {
        Some(last) if join && last.role == Role::User => {
            last.blocks.push(Block::Text(text.to_owned()))
        }
        _ => history.push(Message {
            role: Role::User,
            blocks: vec![Block::Text(text.to_owned())],
        }),
    }

    history.len() - 1
}

/// A session read back from its record.
pub(super) struct Restored {
    /// Every message, in order: what the host is shown again.
    pub(super) transcript: Vec<Message>,
    /// What the model is sent: the transcript with every compaction applied, and the end of a turn the process did not finish
    /// closed (a call with no result gets one that says what is known of it).
    pub(super) history: Vec<Message>,
    /// What the last compaction left at the front of the history.
    pub(super) lead: Option<Lead>,
    pub(super) model: Option<String>,
    pub(super) effort: Option<String>,
    pub(super) mode: Option<String>,
    /// Lines to add so the record says what this load did to it: results made up for calls that had none, then either a
    /// `Resume` or an `Abandon` and its `End`.
    pub(super) repairs: Vec<Record>,
    /// The next prompt joins the last message (the turn was cut off with the person's message last).
    pub(super) join_next_prompt: bool,
    /// The message that holds the opening prompt of the turn the load found open; the history's length when none was.
    pub(super) turn_start: usize,
    /// Why the saving of this session stopped, when it did: the record is not complete.
    pub(super) stopped: Option<String>,
}

/// Where a derivation of a session stands. Every line, and every line a load adds, goes through [`State::apply`].
#[derive(Default)]
struct State {
    transcript: Vec<Message>,
    history: Vec<Message>,
    lead: Option<Lead>,
    model: Option<String>,
    effort: Option<String>,
    mode: Option<String>,
    stopped: Option<String>,
    seen_header: bool,
    /// The calls of the last reply that have no result yet, in order, and what is known of them.
    calls: Vec<String>,
    started: HashSet<String>,
    answers: HashMap<String, (String, bool)>,
    /// The last turn has no `End`.
    turn_open: bool,
    /// The message that holds the opening prompt of the open turn.
    turn_start: usize,
    /// How many times the open turn ended the agent and the person went on with it.
    unfinished: u32,
    join: bool,
}

impl State {
    fn apply(&mut self, record: &Record) -> Result<(), String> {
        match record {
            Record::Header { v, .. } => {
                if *v != store::FORMAT {
                    return Err(
                        "this saved session was made by another version of the agent".into(),
                    );
                }

                self.seen_header = true;
            }
            Record::Config {
                model,
                effort,
                mode,
            } => {
                self.model = Some(model.clone());
                self.effort = Some(effort.clone());
                self.mode = Some(mode.clone());
            }
            Record::Prompt { text } => {
                // A reply whose calls the record never answered is closed first, as a load closes it.
                self.settle();

                let joined = self.join;
                let at = add_prompt(&mut self.history, text, joined);

                add_prompt(&mut self.transcript, text, joined);

                // The person goes on with a turn that ended the agent: it is the same turn, so the opening message stays and
                // its count goes up. Words that open a turn (the last one ended, or was given up) start the count again.
                if self.turn_open {
                    self.unfinished += 1;
                } else {
                    self.unfinished = 0;
                }

                if !(self.turn_open && joined) {
                    self.turn_start = at;
                }

                self.turn_open = true;
                self.join = false;
            }
            Record::Reply { message } => {
                self.calls = message
                    .blocks
                    .iter()
                    .filter_map(|block| match block {
                        Block::ToolUse { id, .. } => Some(id.clone()),
                        _ => None,
                    })
                    .collect();
                self.started.clear();
                self.answers.clear();
                self.transcript.push(message.clone());
                self.history.push(message.clone());
            }
            Record::Start { id } => {
                self.started.insert(id.clone());
            }
            Record::Result {
                id,
                content,
                is_error,
            } => {
                if self.calls.contains(id) {
                    self.answers
                        .insert(id.clone(), (content.clone(), *is_error));

                    if self
                        .calls
                        .iter()
                        .all(|call| self.answers.contains_key(call))
                    {
                        self.answered();
                    }
                }
            }
            Record::End { why } => {
                self.turn_open = false;

                // A turn the provider refused left the conversation when it ended (`turn.rs`), or every later prompt would be
                // refused too.
                if why == "blocked" {
                    self.history.truncate(self.turn_start);

                    // A summary with no message left to head is not in the history any more.
                    if self.history.is_empty() {
                        self.lead = None;
                    }
                }

                if why != "abandoned" {
                    self.unfinished = 0;
                }
            }
            Record::Splice { cut, lead } => {
                if (1..=self.history.len()).contains(cut) {
                    self.history.splice(..*cut, [fold::leading(lead)]);
                    self.lead = Some(lead.clone());
                    // Where the open turn's prompt is now: still after the splice, or inside the summary.
                    self.turn_start = fold::turn_start_after(self.turn_start, *cut);
                }
            }
            Record::Resume => {
                self.join = self
                    .history
                    .last()
                    .is_some_and(|last| last.role == Role::User);
            }
            Record::Abandon { note } => {
                let message = Message {
                    role: Role::Assistant,
                    blocks: vec![Block::Text(note.clone())],
                };

                self.history
                    .truncate((self.turn_start + 1).min(self.history.len()));
                self.transcript.push(message.clone());
                self.history.push(message);
                self.turn_open = false;
                self.join = false;
            }
            Record::Stopped { why } => self.stopped = Some(why.clone()),
        }

        Ok(())
    }

    /// Every call of the last reply is answered: the answers are the user message that follows it.
    fn answered(&mut self) {
        let blocks = self
            .calls
            .drain(..)
            .filter_map(|id| {
                let (content, is_error) = self.answers.remove(&id)?;

                Some(Block::ToolResult {
                    id,
                    content,
                    is_error,
                })
            })
            .collect();
        let message = Message {
            role: Role::User,
            blocks,
        };

        self.transcript.push(message.clone());
        self.history.push(message);
    }

    /// The lines that answer the calls of the last reply that the record left open: what is known of each is that it was
    /// started, or that it was not. Applied here and returned for the file.
    fn settle(&mut self) -> Vec<Record> {
        let open: Vec<String> = self
            .calls
            .iter()
            .filter(|id| !self.answers.contains_key(*id))
            .cloned()
            .collect();
        let lines: Vec<Record> = open
            .into_iter()
            .map(|id| Record::Result {
                content: if self.started.contains(&id) {
                    UNKNOWN_OUTCOME
                } else {
                    NOT_RUN
                }
                .to_owned(),
                id,
                is_error: true,
            })
            .collect();

        for line in &lines {
            let _ = self.apply(line);
        }

        lines
    }

    fn finish(mut self) -> Result<Restored, String> {
        if !self.seen_header {
            return Err("this saved session has no header".into());
        }

        let mut repairs = self.settle();

        if self.turn_open {
            let ends = self.unfinished + 1;
            let lines = if ends >= MAX_ENDS {
                vec![
                    Record::Abandon {
                        note: format!(
                            "[I stopped here: this turn ended the agent {ends} times, so I did not go on with it and its steps are not part of this conversation. Nothing it started was run again.]"
                        ),
                    },
                    Record::End { why: "abandoned".into() },
                ]
            } else {
                vec![Record::Resume]
            };

            for line in &lines {
                self.apply(line)?;
            }

            repairs.extend(lines);
        }

        let turn_start = if self.turn_open {
            self.turn_start
        } else {
            self.history.len()
        };

        Ok(Restored {
            transcript: self.transcript,
            history: self.history,
            lead: self.lead,
            model: self.model,
            effort: self.effort,
            mode: self.mode,
            repairs,
            join_next_prompt: self.join,
            turn_start,
            stopped: self.stopped,
        })
    }
}

/// Derives a session from its lines. `Err` is a record this build cannot read.
pub(super) fn restore(lines: &[Value]) -> Result<Restored, String> {
    let mut state = State::default();

    for record in lines.iter().filter_map(Record::from_json) {
        state.apply(&record)?;
    }

    state.finish()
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
    /// said once), and the record then says so in a last line, which `session/load` refuses.
    pub(super) fn save(&mut self, session_id: &str, record: Record) {
        let Some(folder) = self.cfg.sessions.clone() else {
            return;
        };
        let scrub = &self.cfg.scrub;
        let Some(session) = self.sessions.get_mut(session_id) else {
            return;
        };

        if session.saving == Saving::Off {
            return;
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

                return;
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

                    return;
                }
                Err(error) => format!("its record could not be written ({})", error.kind()),
            };

            session.saving = Saving::Off;
            eprintln!("neore-host agent: this session is not saved any more: {why}");

            // The record says it is not complete, so a later load is refused instead of answering with an old conversation.
            let _ = folder.append_last(session_id, &sealed(scrub, &Record::Stopped { why }));

            return;
        }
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
        let mut session = Session::new(cwd, self.session_context(cwd), models, Saving::On);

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
        session.history = restored.history;
        session.join_next_prompt = restored.join_next_prompt;
        session.turn_start = restored.turn_start;
        session.fold.lead = restored.lead;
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
                cache_price: None,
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
                        let tool = tools::find(&self.cfg.tools, name).cloned();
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

    fn lines(records: &[Record]) -> Vec<Value> {
        records.iter().map(Record::to_json).collect()
    }

    fn header() -> Record {
        Record::Header {
            v: store::FORMAT,
            id: "x".into(),
            cwd: "/w".into(),
            at: 0,
        }
    }

    fn user(text: &str) -> Message {
        Message {
            role: Role::User,
            blocks: vec![Block::Text(text.into())],
        }
    }

    fn reply(blocks: Vec<Block>) -> Record {
        Record::Reply {
            message: Message {
                role: Role::Assistant,
                blocks,
            },
        }
    }

    fn call(id: &str) -> Block {
        Block::ToolUse {
            id: id.into(),
            name: "bash".into(),
            input: json!({}),
        }
    }

    fn said(text: &str) -> Record {
        reply(vec![Block::Text(text.into())])
    }

    fn prompt(text: &str) -> Record {
        Record::Prompt { text: text.into() }
    }

    fn end() -> Record {
        Record::End {
            why: "end_turn".into(),
        }
    }

    fn start(id: &str) -> Record {
        Record::Start { id: id.into() }
    }

    fn text_of(message: &Message) -> String {
        message
            .blocks
            .iter()
            .map(|block| match block {
                Block::Text(text) => text.clone(),
                Block::ToolResult { content, .. } => format!("result:{content}"),
                Block::ToolUse { id, .. } => format!("use:{id}"),
                _ => String::new(),
            })
            .collect::<Vec<_>>()
            .join("|")
    }

    fn texts(messages: &[Message]) -> Vec<String> {
        messages.iter().map(text_of).collect()
    }

    /// The session's lines as a person would have them after `loads` loads that each found the same turn cut off, with `goes_on`
    /// prompts that went on with it between them.
    fn cut_off() -> Vec<Record> {
        vec![
            header(),
            prompt("first"),
            said("ok"),
            end(),
            prompt("crashes"),
            reply(vec![call("c")]),
            start("c"),
        ]
    }

    #[test]
    fn every_kind_of_line_goes_through_json_and_back() {
        for record in [
            header(),
            Record::Config {
                model: "a:b".into(),
                effort: "high".into(),
                mode: "plan".into(),
            },
            prompt("p"),
            reply(vec![Block::Text("t".into()), call("c")]),
            start("c"),
            Record::Result {
                id: "c".into(),
                content: "r".into(),
                is_error: true,
            },
            end(),
            Record::Splice {
                cut: 2,
                lead: Lead {
                    summary: "s".into(),
                    prompts: vec!["a".into()],
                },
            },
            Record::Resume,
            Record::Abandon { note: "n".into() },
            Record::Stopped { why: "w".into() },
        ] {
            assert_eq!(Record::from_json(&record.to_json()), Some(record));
        }

        // A kind or a line this build does not know is left out, not an error.
        assert_eq!(Record::from_json(&json!({ "t": "from-the-future" })), None);
        assert_eq!(Record::from_json(&json!({ "t": "prompt" })), None);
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
    fn a_finished_conversation_comes_back_as_it_was() {
        let restored = restore(&lines(&[
            header(),
            Record::Config {
                model: "anthropic:m".into(),
                effort: "high".into(),
                mode: "plan".into(),
            },
            prompt("list the files"),
            reply(vec![call("c1")]),
            start("c1"),
            Record::Result {
                id: "c1".into(),
                content: "a.txt".into(),
                is_error: false,
            },
            said("one file"),
            end(),
        ]))
        .unwrap();

        assert_eq!(restored.model.as_deref(), Some("anthropic:m"));
        assert_eq!(restored.mode.as_deref(), Some("plan"));
        assert_eq!(restored.history, restored.transcript);
        assert_eq!(
            texts(&restored.history),
            ["list the files", "use:c1", "result:a.txt", "one file"]
        );
        assert!(restored.repairs.is_empty() && !restored.join_next_prompt);
    }

    #[test]
    fn a_call_that_was_recorded_and_has_no_result_is_unknown_and_one_that_never_started_is_not_run()
    {
        let restored = restore(&lines(&[
            header(),
            prompt("do it"),
            reply(vec![call("ran"), call("later")]),
            start("ran"),
        ]))
        .unwrap();

        // One result per call, in the order of the calls, and what the model reads is the plan's own words.
        assert_eq!(
            restored.history.last().unwrap().blocks,
            vec![
                Block::ToolResult {
                    id: "ran".into(),
                    content: UNKNOWN_OUTCOME.into(),
                    is_error: true
                },
                Block::ToolResult {
                    id: "later".into(),
                    content: NOT_RUN.into(),
                    is_error: true
                },
            ]
        );
        assert!(
            UNKNOWN_OUTCOME.contains("its effect is unknown")
                && UNKNOWN_OUTCOME.contains("check before repeating it")
        );
        assert_eq!(restored.repairs.len(), 3);
        assert_eq!(restored.repairs[2], Record::Resume);
        assert!(fold::pairs(&restored.history).is_ok());
        assert!(restored.join_next_prompt);
    }

    #[test]
    fn what_a_load_wrote_is_read_back_the_same_way_and_does_not_make_the_calls_unknown_twice() {
        let mut records = cut_off();
        let first = restore(&lines(&records)).unwrap();

        records.extend(first.repairs.clone());

        let second = restore(&lines(&records)).unwrap();

        assert_eq!(second.history, first.history);
        assert_eq!(second.repairs, vec![Record::Resume]);
    }

    #[test]
    fn a_load_alone_never_gives_a_turn_up_however_often_it_happens() {
        let mut records = cut_off();

        for load in 1..=10 {
            let restored = restore(&lines(&records)).unwrap();

            assert!(
                restored
                    .repairs
                    .iter()
                    .all(|line| !matches!(line, Record::Abandon { .. })),
                "load {load}"
            );
            assert_eq!(
                texts(&restored.history).len(),
                5,
                "load {load}: nothing was cut"
            );
            records.extend(restored.repairs);
        }
    }

    #[test]
    fn a_turn_the_person_goes_on_with_and_that_ends_the_agent_again_is_given_up_at_the_third_end() {
        let mut records = cut_off();

        // Load 1: the first end. The person goes on with it, and it ends the agent again.
        let restored = restore(&lines(&records)).unwrap();

        assert!(!restored
            .repairs
            .iter()
            .any(|line| matches!(line, Record::Abandon { .. })));
        records.extend(restored.repairs);
        records.extend([prompt("go on"), reply(vec![call("d")]), start("d")]);

        // Load 2: the second end.
        let restored = restore(&lines(&records)).unwrap();

        assert!(!restored
            .repairs
            .iter()
            .any(|line| matches!(line, Record::Abandon { .. })));
        records.extend(restored.repairs);
        records.extend([prompt("again"), reply(vec![call("e")]), start("e")]);

        // Load 3: the third end, and the turn is given up.
        let restored = restore(&lines(&records)).unwrap();
        let Some(Record::Abandon { note }) = restored
            .repairs
            .iter()
            .find(|line| matches!(line, Record::Abandon { .. }))
        else {
            panic!("not given up: {:?}", restored.repairs);
        };

        assert!(note.contains("3 times"), "{note}");

        // The model's history is the turn's first prompt and the note; the host is still shown everything.
        let sent = texts(&restored.history);

        assert_eq!(sent.len(), 4);
        assert_eq!(&sent[..3], ["first", "ok", "crashes"]);
        assert!(sent[3].contains("3 times"));
        assert!(restored
            .transcript
            .iter()
            .any(|message| text_of(message).contains("use:e")));
        assert!(fold::pairs(&restored.history).is_ok());

        // Written, the turn is over, and a later load does not look at it again.
        records.extend(restored.repairs);

        let later = restore(&lines(&records)).unwrap();

        assert!(later.repairs.is_empty());
        assert_eq!(later.history, restored.history);
    }

    #[test]
    fn a_turn_given_up_does_not_count_against_the_next_one() {
        let mut records = cut_off();

        // Two more ends of the same turn, and it is given up.
        for (text, id) in [("go on", "d"), ("again", "e")] {
            records.extend(restore(&lines(&records)).unwrap().repairs);
            records.extend([prompt(text), reply(vec![call(id)]), start(id)]);
        }

        let given_up = restore(&lines(&records)).unwrap();

        assert!(given_up
            .repairs
            .iter()
            .any(|line| matches!(line, Record::Abandon { .. })));
        records.extend(given_up.repairs);

        // A new turn that is cut off once is resumed, with its steps kept.
        records.extend([prompt("something else"), reply(vec![call("f")]), start("f")]);

        let restored = restore(&lines(&records)).unwrap();

        assert_eq!(restored.repairs.last(), Some(&Record::Resume));
        assert!(!restored
            .repairs
            .iter()
            .any(|line| matches!(line, Record::Abandon { .. })));
        assert!(texts(&restored.history).contains(&"use:f".to_owned()));
    }

    #[test]
    fn a_turn_that_ends_normally_starts_the_count_again() {
        let mut records = cut_off();

        records.extend(restore(&lines(&records)).unwrap().repairs);
        records.extend([prompt("go on"), said("done"), end()]);
        records.extend([prompt("next"), reply(vec![call("f")]), start("f")]);

        let restored = restore(&lines(&records)).unwrap();

        // One end of this turn, not three: the earlier turn finished.
        assert!(!restored
            .repairs
            .iter()
            .any(|line| matches!(line, Record::Abandon { .. })));
    }

    #[test]
    fn a_prompt_joins_the_message_before_it_in_a_derived_history_as_in_a_live_one() {
        // The live session: the same lines, built with `add_prompt` as `Agent::prompt` builds them.
        let mut live = vec![user("run it")];

        live.push(Message {
            role: Role::Assistant,
            blocks: vec![call("c")],
        });
        live.push(Message {
            role: Role::User,
            blocks: vec![Block::ToolResult {
                id: "c".into(),
                content: UNKNOWN_OUTCOME.into(),
                is_error: true,
            }],
        });
        // After the load: joined to the message of results.
        add_prompt(&mut live, "did it run?", true);
        live.push(Message {
            role: Role::Assistant,
            blocks: vec![Block::Text("checked".into())],
        });
        add_prompt(&mut live, "thanks", false);

        let mut records = vec![
            header(),
            prompt("run it"),
            reply(vec![call("c")]),
            start("c"),
        ];

        records.extend(restore(&lines(&records)).unwrap().repairs);
        records.extend([
            prompt("did it run?"),
            said("checked"),
            end(),
            prompt("thanks"),
        ]);

        let restored = restore(&lines(&records)).unwrap();

        assert_eq!(restored.history, live);
        assert_eq!(restored.history.len(), 5);

        // A splice recorded against the live history cuts the same messages in the derived one: nothing is left unpaired.
        let lead = Lead {
            summary: "S".into(),
            prompts: vec!["run it".into()],
        };

        records.push(Record::Splice {
            cut: 3,
            lead: lead.clone(),
        });

        let spliced = restore(&lines(&records)).unwrap();
        let mut expected = vec![fold::leading(&lead)];

        expected.extend(live[3..].iter().cloned());

        assert_eq!(spliced.history, expected);
        assert_eq!(spliced.lead, Some(lead));
        assert!(fold::pairs(&spliced.history).is_ok());
    }

    #[test]
    fn a_compaction_is_a_splice_of_the_history_and_not_of_what_the_host_is_shown() {
        let lead = Lead {
            summary: "SUMMARY".into(),
            prompts: vec!["one".into()],
        };
        let restored = restore(&lines(&[
            header(),
            prompt("one"),
            said("a"),
            end(),
            prompt("two"),
            said("b"),
            end(),
            Record::Splice {
                cut: 2,
                lead: lead.clone(),
            },
            prompt("three"),
            said("c"),
            end(),
        ]))
        .unwrap();
        let sent = texts(&restored.history);

        assert!(sent[0].contains("SUMMARY"));
        assert_eq!(&sent[1..], ["two", "b", "three", "c"]);
        assert_eq!(
            texts(&restored.transcript),
            ["one", "a", "two", "b", "three", "c"]
        );
        assert_eq!(restored.lead, Some(lead));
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

    #[test]
    fn a_record_from_another_format_with_no_header_or_that_stopped_is_not_loaded_as_complete() {
        assert!(restore(&[]).is_err());
        assert!(restore(&lines(&[Record::Header {
            v: 99,
            id: "x".into(),
            cwd: "/w".into(),
            at: 0
        }]))
        .is_err());
        assert!(restore(&lines(&[prompt("x")])).is_err());
        assert!(restore(&lines(&[header()])).unwrap().stopped.is_none());
        assert_eq!(
            restore(&lines(&[
                header(),
                prompt("x"),
                Record::Stopped { why: "full".into() }
            ]))
            .unwrap()
            .stopped
            .as_deref(),
            Some("full")
        );
    }

    #[test]
    fn a_turn_the_provider_refused_is_not_in_the_history_a_load_builds() {
        let refused = Record::End {
            why: "blocked".into(),
        };
        let records = vec![
            header(),
            prompt("fine"),
            said("ok"),
            end(),
            prompt("the refused words"),
            refused,
            prompt("again"),
            said("ok again"),
            end(),
        ];
        let restored = restore(&lines(&records)).unwrap();
        let texts: Vec<String> = restored.history.iter().map(text_of).collect();

        assert_eq!(texts, ["fine", "ok", "again", "ok again"]);
        // What the person was shown stays in the transcript they can scroll.
        assert!(restored
            .transcript
            .iter()
            .any(|message| text_of(message) == "the refused words"));
    }

    #[test]
    fn a_turn_a_load_found_open_remembers_where_it_began_so_a_refusal_takes_all_of_it_out() {
        let restored = restore(&lines(&cut_off())).unwrap();

        // first, ok, then the open turn: its prompt, its call and the call's made-up result.
        assert_eq!(restored.turn_start, 2);
        assert!(restored.join_next_prompt);
        assert_eq!(
            texts(&restored.history[..restored.turn_start]),
            ["first", "ok"]
        );
        assert!(fold::pairs(&restored.history[..restored.turn_start]).is_ok());

        // Nothing is open after a finished turn: the next prompt is its own turn.
        let finished = restore(&lines(&[header(), prompt("a"), said("b"), end()])).unwrap();

        assert_eq!(finished.turn_start, finished.history.len());
        assert!(!finished.join_next_prompt);
    }

    #[test]
    fn a_refusal_after_a_compaction_leaves_the_summary_and_what_came_before_the_turn() {
        let lead = Lead {
            summary: "SUMMARY".into(),
            prompts: vec!["one".into()],
        };
        let restored = restore(&lines(&[
            header(),
            prompt("one"),
            said("a"),
            end(),
            prompt("two"),
            said("b"),
            Record::Splice {
                cut: 2,
                lead: lead.clone(),
            },
            Record::End {
                why: "blocked".into(),
            },
            prompt("three"),
            said("c"),
            end(),
        ]))
        .unwrap();
        let sent = texts(&restored.history);

        assert!(sent[0].contains("SUMMARY"), "{sent:?}");
        assert_eq!(&sent[1..], ["three", "c"]);
        assert_eq!(restored.lead, Some(lead));
    }

    #[test]
    fn a_refusal_of_a_turn_the_summary_swallowed_leaves_nothing_and_no_summary_to_head_it() {
        let lead = Lead {
            summary: "SUMMARY".into(),
            prompts: vec!["one".into(), "two".into()],
        };
        let restored = restore(&lines(&[
            header(),
            prompt("one"),
            said("a"),
            end(),
            prompt("two"),
            said("b"),
            // The summary holds the turn's opening words, so a refusal of the turn takes it out as well.
            Record::Splice { cut: 4, lead },
            Record::End {
                why: "blocked".into(),
            },
            prompt("three"),
            said("c"),
            end(),
        ]))
        .unwrap();

        assert_eq!(texts(&restored.history), ["three", "c"]);
        assert_eq!(restored.lead, None);
    }

    #[test]
    fn the_start_of_the_open_turn_moves_with_the_messages_a_summary_replaces() {
        // Still after the summary: it moves up by what the summary took out, less the summary itself.
        assert_eq!(fold::turn_start_after(6, 4), 3);
        assert_eq!(fold::turn_start_after(4, 4), 1);
        // Inside what the summary replaced: at the summary.
        assert_eq!(fold::turn_start_after(3, 4), 0);
        assert_eq!(fold::turn_start_after(0, 1), 0);
    }
}
