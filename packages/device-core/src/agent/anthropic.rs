//! The Anthropic Messages API, streaming.

use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;

use serde_json::{json, Value};

use super::provider::{
    check_base_url, fetch_models, http_agent, incomplete, send, stream_events, Block, Completion,
    Delta, Effort, Limits, Message, ModelInfo, Provider, ProviderError, Request, Role, Stop,
    ToolCall, Usage,
};

pub const DEFAULT_BASE_URL: &str = "https://api.anthropic.com";
const VERSION: &str = "2023-06-01";

pub struct Anthropic {
    base: String,
    key: String,
    limits: Limits,
}

impl Anthropic {
    pub fn new(base_url: &str, key: String, limits: Limits) -> Result<Anthropic, String> {
        Ok(Anthropic {
            base: check_base_url(base_url)?,
            key,
            limits,
        })
    }

    /// `…/v1/<path>`, whether or not the base already ends in `/v1`.
    fn url(&self, path: &str) -> String {
        if self.base.ends_with("/v1") {
            format!("{}/{path}", self.base)
        } else {
            format!("{}/v1/{path}", self.base)
        }
    }
}

fn message_json(message: &Message) -> Value {
    let blocks: Vec<Value> = message
        .blocks
        .iter()
        .filter_map(|block| match block {
            Block::Text(text) if text.trim().is_empty() => None,
            Block::Text(text) => Some(json!({ "type": "text", "text": text })),
            // The model's own reasoning goes back unchanged, as the API requires beside a tool call.
            Block::Thinking { text, signature } => {
                Some(json!({ "type": "thinking", "thinking": text, "signature": signature }))
            }
            Block::RedactedThinking { data } => {
                Some(json!({ "type": "redacted_thinking", "data": data }))
            }
            Block::ToolUse { id, name, input } => {
                Some(json!({ "type": "tool_use", "id": id, "name": name, "input": input }))
            }
            Block::ToolResult { id, content, is_error } => Some(
                json!({ "type": "tool_result", "tool_use_id": id, "content": content, "is_error": is_error }),
            ),
        })
        .collect();
    let role = match message.role {
        Role::User => "user",
        Role::Assistant => "assistant",
    };

    json!({ "role": role, "content": blocks })
}

pub fn request_body(request: &Request) -> Value {
    let mut body = json!({
        "model": request.model,
        "max_tokens": request.max_tokens,
        "stream": true,
        "system": request.system,
        "messages": request.messages.iter().map(message_json).collect::<Vec<_>>(),
    });

    if !request.tools.is_empty() {
        body["tools"] = request
            .tools
            .iter()
            .map(|tool| json!({ "name": tool.name, "description": tool.description, "input_schema": tool.schema }))
            .collect();
    }

    // Adaptive thinking and an effort: `budget_tokens` is rejected by current models. The default sends neither, which
    // every model accepts. The summary is asked for, as the default shows no reasoning text at all.
    if request.effort != Effort::Default {
        body["thinking"] = json!({ "type": "adaptive", "display": "summarized" });
        body["output_config"] = json!({ "effort": request.effort.id() });
    }

    body
}

/// A block of a reply that is kept for the next request.
enum Slot {
    Tool(ToolCall),
    Thought { text: String, signature: String },
    Redacted(String),
}

impl Provider for Anthropic {
    fn name(&self) -> &'static str {
        "anthropic"
    }

    fn stream(
        &self,
        request: &Request,
        abort: &AtomicBool,
        emit: &mut dyn FnMut(Delta),
    ) -> Result<Completion, ProviderError> {
        let call = http_agent(self.limits)
            .post(&self.url("messages"))
            .header("x-api-key", &self.key)
            .header("anthropic-version", VERSION);
        let body = send(call, &request_body(request), &[&self.key])?;
        let mut text = String::new();
        let mut slots: BTreeMap<u64, Slot> = BTreeMap::new();
        let mut stop = None;
        let mut usage = Usage::default();

        stream_events(body, abort, &[&self.key], emit, |data, emit| {
            let index = data.get("index").and_then(Value::as_u64).unwrap_or(0);

            match data.get("type").and_then(Value::as_str).unwrap_or("") {
                "message_start" => {
                    let used = data.pointer("/message/usage").unwrap_or(&Value::Null);

                    // Tokens read from the cache are in the context too.
                    usage.input = [
                        "input_tokens",
                        "cache_read_input_tokens",
                        "cache_creation_input_tokens",
                    ]
                    .iter()
                    .filter_map(|key| used.get(key).and_then(Value::as_u64))
                    .sum();
                }
                "content_block_start" => {
                    let block = data.get("content_block").unwrap_or(&Value::Null);
                    let field = |key: &str| {
                        block
                            .get(key)
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned()
                    };

                    match block.get("type").and_then(Value::as_str) {
                        Some("tool_use") => {
                            slots.insert(
                                index,
                                Slot::Tool(ToolCall {
                                    id: field("id"),
                                    name: field("name"),
                                    raw: String::new(),
                                }),
                            );
                        }
                        Some("thinking") => {
                            slots.insert(
                                index,
                                Slot::Thought {
                                    text: field("thinking"),
                                    signature: String::new(),
                                },
                            );
                        }
                        Some("redacted_thinking") => {
                            slots.insert(index, Slot::Redacted(field("data")));
                        }
                        _ => {}
                    }
                }
                "content_block_delta" => {
                    let delta = data.get("delta").unwrap_or(&Value::Null);
                    let piece = |key: &str| delta.get(key).and_then(Value::as_str).unwrap_or("");

                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            text.push_str(piece("text"));
                            emit(Delta::Text(piece("text").into()));
                        }
                        Some("thinking_delta") => {
                            if let Some(Slot::Thought { text, .. }) = slots.get_mut(&index) {
                                text.push_str(piece("thinking"));
                            }

                            emit(Delta::Thought(piece("thinking").into()));
                        }
                        Some("signature_delta") => {
                            if let Some(Slot::Thought { signature, .. }) = slots.get_mut(&index) {
                                signature.push_str(piece("signature"));
                            }
                        }
                        Some("input_json_delta") => {
                            if let Some(Slot::Tool(tool)) = slots.get_mut(&index) {
                                tool.raw.push_str(piece("partial_json"));
                            }
                        }
                        _ => {}
                    }
                }
                "message_delta" => {
                    if let Some(reason) = data.pointer("/delta/stop_reason").and_then(Value::as_str)
                    {
                        stop = Some(match reason {
                            "tool_use" => Stop::ToolUse,
                            "max_tokens" => Stop::Length,
                            _ => Stop::End,
                        });
                    }
                    usage.output = data
                        .pointer("/usage/output_tokens")
                        .and_then(Value::as_u64)
                        .unwrap_or(usage.output);
                }
                _ => {}
            }

            Ok(())
        })?;

        // A stream with no stop reason ended early.
        let stop = stop.ok_or_else(incomplete)?;
        let (mut thinking, mut tool_calls) = (Vec::new(), Vec::new());

        for slot in slots.into_values() {
            match slot {
                Slot::Tool(tool) => tool_calls.push(tool),
                Slot::Thought { text, signature } => {
                    thinking.push(Block::Thinking { text, signature })
                }
                Slot::Redacted(data) => thinking.push(Block::RedactedThinking { data }),
            }
        }

        Ok(Completion {
            text,
            thinking,
            tool_calls,
            stop,
            usage,
        })
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, String> {
        fetch_models(
            &http_agent(self.limits),
            &format!("{}?limit=100", self.url("models")),
            &[
                ("x-api-key", self.key.clone()),
                ("anthropic-version", VERSION.into()),
            ],
            |model| {
                let id = model.get("id")?.as_str()?;

                Some(ModelInfo {
                    id: id.into(),
                    name: model
                        .get("display_name")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .into(),
                    context: model.get("max_input_tokens").and_then(Value::as_u64),
                    price: None,
                })
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_effort_asks_for_adaptive_thinking_and_never_a_budget() {
        let request = Request {
            model: "m".into(),
            system: "s".into(),
            messages: vec![Message {
                role: Role::User,
                blocks: vec![Block::Text("hi".into())],
            }],
            tools: vec![],
            effort: Effort::High,
            max_tokens: 4_096,
        };
        let body = request_body(&request);

        assert_eq!(body["thinking"]["type"], "adaptive");
        assert_eq!(body["thinking"].get("budget_tokens"), None);
        assert_eq!(body["output_config"]["effort"], "high");
        assert_eq!(body["max_tokens"], 4_096);

        let plain = request_body(&Request {
            effort: Effort::Default,
            ..request
        });

        assert!(plain.get("thinking").is_none() && plain.get("output_config").is_none());
    }

    #[test]
    fn the_models_url_follows_a_base_with_or_without_v1() {
        let limits = Limits {
            connect: std::time::Duration::from_secs(1),
            read: std::time::Duration::from_secs(1),
            total: std::time::Duration::from_secs(1),
        };

        assert_eq!(
            Anthropic::new("http://h:1", "k".into(), limits)
                .unwrap()
                .url("models"),
            "http://h:1/v1/models"
        );
        assert_eq!(
            Anthropic::new("http://h:1/v1/", "k".into(), limits)
                .unwrap()
                .url("models"),
            "http://h:1/v1/models"
        );
    }
}
