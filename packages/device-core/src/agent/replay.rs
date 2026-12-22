//! Recorded sessions: every request a provider is sent and every reply it gives, saved as JSON lines, and replayed
//! against a mock model so a regression in the harness (a tool that returns something else, a changed prompt shape) is
//! caught without a live model.
//!
//! **What a replay cannot do:** it cannot measure turns or tokens saved. A recorded reply does not react to a different
//! note or prompt the harness now sends, so a feature that changes how many turns a task takes shows nothing here; the
//! live eval measures that. A replay checks only that the same inputs still produce the same conversation.
//!
//! A recording is opt-in (`NEORE_AGENT_RECORD=<file>`, set by whoever starts the agent) and holds the conversation as
//! the model saw it, so it holds the person's prompts and the files the tools read. Every string in it is scrubbed of
//! the agent's keys and token first, and **the line the keys arrive on is never written**: a recording is made at the
//! provider boundary, where a request carries no header and no key.
//!
//! The comparison on replay is of the messages (the text, the tool calls and the tool results) and the names of the
//! tools; the model, the system prompt and the limits are not compared, because a replay answers as whatever model it is
//! given and the prompt holds the folder's path.

use std::io::Write;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::provider::{
    Block, Completion, Delta, Message, ModelInfo, Provider, ProviderError, Request, Role, Stop,
};
#[cfg(any(test, feature = "test-support"))]
use super::provider::{ToolCall, Usage};
use super::secrets::Scrubber;

fn block_json(block: &Block) -> Value {
    match block {
        Block::Text(text) => json!({ "type": "text", "text": text }),
        Block::Thinking { text, signature } => {
            json!({ "type": "thinking", "text": text, "signature": signature })
        }
        Block::RedactedThinking { data } => json!({ "type": "redacted_thinking", "data": data }),
        Block::ToolUse { id, name, input } => {
            json!({ "type": "tool_use", "id": id, "name": name, "input": input })
        }
        Block::ToolResult {
            id,
            content,
            is_error,
        } => json!({ "type": "tool_result", "id": id, "content": content, "is_error": is_error }),
    }
}

#[cfg(any(test, feature = "test-support"))]
fn block_from(value: &Value) -> Option<Block> {
    let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);

    Some(match value.get("type")?.as_str()? {
        "text" => Block::Text(text("text")?),
        "thinking" => Block::Thinking {
            text: text("text")?,
            signature: text("signature")?,
        },
        "redacted_thinking" => Block::RedactedThinking {
            data: text("data")?,
        },
        "tool_use" => Block::ToolUse {
            id: text("id")?,
            name: text("name")?,
            input: value.get("input")?.clone(),
        },
        "tool_result" => Block::ToolResult {
            id: text("id")?,
            content: text("content")?,
            is_error: value.get("is_error")?.as_bool()?,
        },
        _ => return None,
    })
}

fn messages_json(messages: &[Message]) -> Value {
    Value::Array(
        messages
            .iter()
            .map(|message| {
                json!({
                    "role": if message.role == Role::User { "user" } else { "assistant" },
                    "blocks": message.blocks.iter().map(block_json).collect::<Vec<_>>(),
                })
            })
            .collect(),
    )
}

/// What a request is compared on (the model is not: a replay answers as whatever model it is given).
fn request_json(request: &Request) -> Value {
    json!({
        "kind": "request",
        "messages": messages_json(&request.messages),
        "tools": request.tools.iter().map(|tool| tool.name.clone()).collect::<Vec<_>>(),
    })
}

fn reply_json(completion: &Completion) -> Value {
    json!({
        "kind": "reply",
        "text": completion.text,
        "thinking": completion.thinking.iter().map(block_json).collect::<Vec<_>>(),
        "tool_calls": completion.tool_calls.iter().map(|call| json!({ "id": call.id, "name": call.name, "raw": call.raw })).collect::<Vec<_>>(),
        "stop": match completion.stop { Stop::End => "end", Stop::ToolUse => "tool_use", Stop::Length => "length" },
        "usage": { "input": completion.usage.input, "output": completion.usage.output },
    })
}

#[cfg(any(test, feature = "test-support"))]
fn completion_from(value: &Value) -> Option<Completion> {
    Some(Completion {
        text: value.get("text")?.as_str()?.to_owned(),
        thinking: value
            .get("thinking")?
            .as_array()?
            .iter()
            .filter_map(block_from)
            .collect(),
        tool_calls: value
            .get("tool_calls")?
            .as_array()?
            .iter()
            .map(|call| {
                Some(ToolCall {
                    id: call.get("id")?.as_str()?.to_owned(),
                    name: call.get("name")?.as_str()?.to_owned(),
                    raw: call.get("raw")?.as_str()?.to_owned(),
                })
            })
            .collect::<Option<_>>()?,
        stop: match value.get("stop")?.as_str()? {
            "end" => Stop::End,
            "tool_use" => Stop::ToolUse,
            "length" => Stop::Length,
            _ => return None,
        },
        clean_end: !matches!(value.get("stop")?.as_str()?, "length"),
        usage: Usage {
            input: value.pointer("/usage/input")?.as_u64()?,
            output: value.pointer("/usage/output")?.as_u64()?,
            ..Usage::default()
        },
    })
}

/// A provider that writes every request and reply it passes to `sink`, one JSON line each, scrubbed.
pub struct Recording {
    inner: Arc<dyn Provider>,
    sink: Mutex<Box<dyn Write + Send>>,
    scrubber: Scrubber,
}

impl Recording {
    pub fn new(
        inner: Arc<dyn Provider>,
        sink: Box<dyn Write + Send>,
        scrubber: Scrubber,
    ) -> Recording {
        Recording {
            inner,
            sink: Mutex::new(sink),
            scrubber,
        }
    }

    fn write(&self, line: &Value) {
        let line = self.scrubber.scrub_json(line);
        let mut sink = self.sink.lock().unwrap();

        // A recording that cannot be written is lost; the session goes on.
        let _ = writeln!(sink, "{line}").and_then(|()| sink.flush());
    }
}

impl Provider for Recording {
    fn name(&self) -> &'static str {
        self.inner.name()
    }

    fn stream(
        &self,
        request: &Request,
        abort: &AtomicBool,
        emit: &mut dyn FnMut(Delta),
    ) -> Result<Completion, ProviderError> {
        self.write(&request_json(request));

        let completion = self.inner.stream(request, abort, emit)?;

        self.write(&reply_json(&completion));

        Ok(completion)
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, String> {
        self.inner.list_models()
    }
}

#[cfg(any(test, feature = "test-support"))]
/// A mock model that answers from a recording, and fails the call that does not match what was recorded.
pub struct Replay {
    name: &'static str,
    exchanges: Mutex<std::collections::VecDeque<(Value, Completion)>>,
    done: Mutex<usize>,
}

#[cfg(any(test, feature = "test-support"))]
impl Replay {
    /// The lines of a recording: pairs of a request and its reply. A line that is not one is an error.
    pub fn new(name: &'static str, lines: &str) -> Result<Replay, String> {
        let mut exchanges = std::collections::VecDeque::new();
        let mut pending: Option<Value> = None;

        for (number, line) in lines
            .lines()
            .enumerate()
            .filter(|(_, line)| !line.trim().is_empty())
        {
            let value: Value = serde_json::from_str(line)
                .map_err(|_| format!("line {} of the recording is not JSON", number + 1))?;

            match (value["kind"].as_str(), pending.take()) {
                (Some("request"), None) => pending = Some(value),
                (Some("reply"), Some(request)) => exchanges.push_back((
                    request,
                    completion_from(&value)
                        .ok_or_else(|| format!("line {} is not a reply", number + 1))?,
                )),
                // A request with no reply (a call that failed) is dropped; the next request starts a pair.
                (Some("request"), Some(_)) => pending = Some(value),
                _ => return Err(format!("line {} is out of order", number + 1)),
            }
        }

        Ok(Replay {
            name,
            exchanges: Mutex::new(exchanges),
            done: Mutex::new(0),
        })
    }

    /// How many exchanges are still to come.
    pub fn remaining(&self) -> usize {
        self.exchanges.lock().unwrap().len()
    }
}

#[cfg(any(test, feature = "test-support"))]
impl Provider for Replay {
    fn name(&self) -> &'static str {
        self.name
    }

    fn stream(
        &self,
        request: &Request,
        _abort: &AtomicBool,
        emit: &mut dyn FnMut(Delta),
    ) -> Result<Completion, ProviderError> {
        let mut done = self.done.lock().unwrap();
        let Some((recorded, completion)) = self.exchanges.lock().unwrap().pop_front() else {
            return Err(ProviderError::Fatal(format!(
                "replay diverged: call {} was not recorded",
                *done + 1
            )));
        };

        *done += 1;

        let now = request_json(request);

        if recorded != now {
            // Where the first difference is: the message and block, never more than a name.
            let at = recorded["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .zip(now["messages"].as_array().into_iter().flatten())
                .position(|(a, b)| a != b)
                .map_or_else(
                    || "its length or tools".to_owned(),
                    |index| format!("message {index}"),
                );

            return Err(ProviderError::Fatal(format!(
                "replay diverged at call {}: the request differs from the recording in {at}",
                *done
            )));
        }

        if !completion.text.is_empty() {
            emit(Delta::Text(completion.text.clone()));
        }

        Ok(completion)
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, String> {
        Ok(vec![ModelInfo {
            id: "replay".into(),
            name: "Replay".into(),
            context: None,
            price: None,
        }])
    }
}
