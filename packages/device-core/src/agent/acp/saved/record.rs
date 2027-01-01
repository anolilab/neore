//! The pure half of a saved session: the [`Record`] a line holds, the codec between a line and a record, and [`restore`],
//! which derives the conversation from the lines. Nothing here reads or writes a file, or touches a session that is running.

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use super::super::cost::Tally;
use super::super::fold::{self, Lead};
use crate::agent::provider::{Block, Message, Role};
use crate::agent_sessions as store;

/// What the model is told of a call that was recorded and has no result: the process ended while it ran.
pub(super) const UNKNOWN_OUTCOME: &str =
    "interrupted; its effect is unknown; check before repeating it";
/// What it is told of a call whose turn ended before it was started.
pub(super) const NOT_RUN: &str = "interrupted before it started; it was not run";
/// A turn that ended the agent this many times (the first time and each time the person went on with it) is given up.
pub(super) const MAX_ENDS: u32 = 3;

/// One line of a record, by its `t`.
#[derive(Clone, Debug, PartialEq)]
pub(in crate::agent::acp) enum Record {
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
    /// The person's words added to a turn that is running, at the point between the results of one reply and the next
    /// request. Unlike a `Prompt` it opens no turn and moves nothing a turn counts (`turn_start`, `unfinished`).
    Steer { text: String },
    /// What every call to the model has cost so far, in picodollars: written when a call has ended, the summary of a compaction
    /// and a call with no known price (which adds nothing) included, so before the `Reply` it made. An older build skips the
    /// line, and the replies it adds have none.
    Cost { spent: u64 },
    /// The model's reply, written **before** its calls run.
    Reply { message: Message },
    /// A call is about to run (written before it does).
    Start { id: String },
    /// A call's result. `handle` (arm `s3a`, only when the line is kept for the `recall` tool): the number the folded note and
    /// the summary name this result by, so the one line is also where the original is read back from.
    Result {
        id: String,
        content: String,
        is_error: bool,
        handle: Option<u32>,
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
            Record::Steer { text } => json!({ "t": "steer", "text": text }),
            Record::Cost { spent } => json!({ "t": "cost", "picoUsd": spent }),
            Record::Reply { message } => {
                json!({ "t": "assistant", "message": message_json(message) })
            }
            Record::Start { id } => json!({ "t": "start", "id": id }),
            Record::Result {
                id,
                content,
                is_error,
                handle,
            } => {
                let mut line =
                    json!({ "t": "result", "id": id, "content": content, "error": is_error });

                if let Some(handle) = handle {
                    line["h"] = json!(handle);
                }

                line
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
            "steer" => Record::Steer {
                text: text("text")?,
            },
            "cost" => Record::Cost {
                spent: line.get("picoUsd")?.as_u64()?,
            },
            "assistant" => Record::Reply {
                message: Message::from_json(line.get("message")?)?,
            },
            "start" => Record::Start { id: text("id")? },
            "result" => Record::Result {
                id: text("id")?,
                content: text("content")?,
                is_error: line.get("error").and_then(Value::as_bool).unwrap_or(false),
                handle: line
                    .get("h")
                    .and_then(Value::as_u64)
                    .and_then(|handle| u32::try_from(handle).ok()),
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

/// Adds the person's words to `history`: as a message after the last, or, when `join`, to the last when that is the
/// person's (a loaded session whose turn was cut off ends with the person's message or the outcomes of its calls, and two
/// messages of one side in a row are not valid for every provider). The one place a prompt enters a history, live and in
/// [`restore`]. Returns the index of the message that holds it.
pub(in crate::agent::acp) fn add_prompt(
    history: &mut Vec<Message>,
    text: &str,
    join: bool,
) -> usize {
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
    pub(super) cost: Tally,
    /// Lines to add so the record says what this load did to it: results made up for calls that had none, then either a
    /// `Resume` or an `Abandon` and its `End`.
    pub(super) repairs: Vec<Record>,
    /// The next prompt joins the last message (the turn was cut off with the person's message last).
    pub(super) join_next_prompt: bool,
    /// The message that holds the opening prompt of the turn the load found open; the history's length when none was.
    pub(super) turn_start: usize,
    /// Why the saving of this session stopped, when it did: the record is not complete.
    pub(super) stopped: Option<String>,
    /// The handles the record gave to the results in `history`, by where they sit (arm `s3a`), and the number the next one
    /// takes.
    pub(super) handles: HashMap<fold::Spot, u32>,
    pub(super) next_handle: u32,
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
    cost: Tally,
    /// The open turn has a `Cost` that no `Reply` has followed yet.
    counted: bool,
    stopped: Option<String>,
    seen_header: bool,
    /// The calls of the last reply that have no result yet, in order, and what is known of them.
    calls: Vec<String>,
    started: HashSet<String>,
    answers: HashMap<String, (String, bool, Option<u32>)>,
    /// The handles of the results in `history`, and the highest handle the record has given.
    handles: HashMap<fold::Spot, u32>,
    last_handle: u32,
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
                self.counted = false;
            }
            Record::Steer { text } => {
                // Written only once every call of the last reply has its result; a record that says otherwise is closed as a
                // `Prompt` closes it, so no user message ever follows a call that has no result.
                self.settle();

                // Joined in both views by the one function a prompt uses, and nothing a turn counts moves: a `blocked` end
                // and an `Abandon` still cut the whole turn, steer included.
                add_prompt(&mut self.history, text, true);
                add_prompt(&mut self.transcript, text, true);
            }
            Record::Cost { spent } => {
                self.cost.spent = *spent;
                self.counted = true;
            }
            Record::Reply { message } => {
                self.cost.whole &= std::mem::take(&mut self.counted);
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
                handle,
            } => {
                self.last_handle = self.last_handle.max(handle.unwrap_or(0));

                if self.calls.contains(id) {
                    self.answers
                        .insert(id.clone(), (content.clone(), *is_error, *handle));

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
                    self.keep_handles();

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
                    self.handles = fold::after_cut_handles(&self.handles, *cut);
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
                self.keep_handles();
                self.transcript.push(message.clone());
                self.history.push(message);
                self.turn_open = false;
                self.join = false;
            }
            Record::Stopped { why } => self.stopped = Some(why.clone()),
        }

        Ok(())
    }

    /// The history was cut back: the handles of the messages that are gone go with them.
    fn keep_handles(&mut self) {
        let length = self.history.len();

        self.handles.retain(|&(at, _), _| at < length);
    }

    /// Every call of the last reply is answered: the answers are the user message that follows it.
    fn answered(&mut self) {
        let at = self.history.len();
        let mut blocks = Vec::new();

        for id in self.calls.drain(..) {
            let Some((content, is_error, handle)) = self.answers.remove(&id) else {
                continue;
            };

            if let Some(handle) = handle {
                self.handles.insert((at, blocks.len()), handle);
            }

            blocks.push(Block::ToolResult {
                id,
                content,
                is_error,
            });
        }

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
                handle: None,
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
            cost: self.cost,
            repairs,
            join_next_prompt: self.join,
            turn_start,
            stopped: self.stopped,
            handles: self.handles,
            next_handle: self.last_handle + 1,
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

#[cfg(test)]
mod tests;
