//! OpenAI-compatible Chat Completions, streaming. Also what a local or LAN inference server speaks.
//!
//! Hosts that are not OpenAI's refuse some of what OpenAI's accepts: `compat.rs` says which host or model needs what, and
//! changes nothing for one it does not name.

mod compat;

use std::collections::BTreeMap;
use std::sync::atomic::AtomicBool;

use serde_json::{json, Value};

use self::compat::Quirks;
use super::provider::{
    check_base_url, fetch_models, http_agent, incomplete, normal_end, send, stream_events, Block,
    CachePrice, Completion, Delta, Effort, Limits, ModelInfo, Provider, ProviderError, Request,
    Role, Stop, ToolCall, Usage,
};

pub const DEFAULT_BASE_URL: &str = "https://api.openai.com/v1";

pub struct OpenAi {
    base: String,
    /// A local server needs none.
    key: Option<String>,
    limits: Limits,
    /// What the person or the starter named (`with_profile`), which goes before the table's guess from the host and the model.
    named: Option<Quirks>,
}

impl OpenAi {
    pub fn new(base_url: &str, key: Option<String>, limits: Limits) -> Result<OpenAi, String> {
        Ok(OpenAi {
            base: check_base_url(base_url)?,
            key,
            limits,
            named: None,
        })
    }

    /// Names the kind of host this is, for one the table of `compat.rs` does not know by its address or its models: `mistral`,
    /// `claude`, `gemini`, `capped`, or `none` for a host that takes what OpenAI's does even where the table would say otherwise.
    pub fn with_profile(mut self, name: &str) -> Result<OpenAi, String> {
        self.named = Some(if name == "none" {
            Quirks::NONE
        } else {
            compat::profile_named(name)
                .ok_or_else(|| format!("no host profile is named {name}"))?
                .quirks()
        });

        Ok(self)
    }

    fn quirks_for(&self, model: &str) -> Quirks {
        self.named
            .unwrap_or_else(|| compat::quirks(&self.base, model))
    }
}

fn effort_name(effort: Effort) -> Option<&'static str> {
    match effort {
        Effort::Default => None,
        other => Some(other.id()),
    }
}

/// The messages as chat completions has them: a tool result is a message of its own.
fn messages_json(request: &Request, quirks: &Quirks) -> Vec<Value> {
    let mut out = vec![json!({ "role": "system", "content": request.system })];

    for message in &request.messages {
        let text: String = message
            .blocks
            .iter()
            .filter_map(|block| match block {
                Block::Text(text) => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");

        match message.role {
            Role::User => {
                for block in &message.blocks {
                    if let Block::ToolResult {
                        id,
                        content,
                        is_error,
                    } = block
                    {
                        let content = if *is_error {
                            format!("Error: {content}")
                        } else {
                            content.clone()
                        };

                        out.push(json!({ "role": "tool", "tool_call_id": id, "content": content }));
                    }
                }

                if !text.trim().is_empty() {
                    out.push(json!({ "role": "user", "content": text }));
                }
            }
            Role::Assistant => {
                let calls: Vec<Value> = message
                    .blocks
                    .iter()
                    .filter_map(|block| match block {
                        Block::ToolUse { id, name, input } => Some(json!({
                            "id": id,
                            "type": "function",
                            "function": { "name": name, "arguments": input.to_string() },
                        })),
                        _ => None,
                    })
                    .collect();
                let mut entry = json!({ "role": "assistant", "content": if text.is_empty() { Value::Null } else { json!(text) } });

                if !calls.is_empty() {
                    entry["tool_calls"] = Value::Array(calls);
                }

                out.push(entry);
            }
        }
    }

    compat::fit_messages(out, quirks)
}

fn request_body(request: &Request, quirks: &Quirks) -> Value {
    let mut body = json!({
        "model": request.model,
        "stream": true,
        "stream_options": { "include_usage": true },
        // `max_completion_tokens`: hosted models of the reasoning kind refuse `max_tokens`, and a server that does not
        // know the newer name ignores it (and keeps its own limit).
        "max_completion_tokens": request.max_tokens,
        "messages": messages_json(request, quirks),
    });

    if !request.tools.is_empty() {
        body["tools"] = request
            .tools
            .iter()
            .map(|tool| {
                let parameters = if quirks.gemini_schema {
                    compat::gemini_schema(&tool.schema)
                } else {
                    tool.schema.clone()
                };

                json!({
                    "type": "function",
                    "function": { "name": tool.name, "description": tool.description, "parameters": parameters },
                })
            })
            .collect();
    }

    if let Some(effort) = effort_name(request.effort) {
        body["reasoning_effort"] = json!(effort);
    }

    body
}

impl Provider for OpenAi {
    fn name(&self) -> &'static str {
        "openai"
    }

    fn stream(
        &self,
        request: &Request,
        abort: &AtomicBool,
        emit: &mut dyn FnMut(Delta),
    ) -> Result<Completion, ProviderError> {
        let mut call = http_agent(self.limits).post(&format!("{}/chat/completions", self.base));

        if let Some(key) = &self.key {
            call = call.header("authorization", &format!("Bearer {key}"));
        }

        let secrets: Vec<&str> = self.key.iter().map(String::as_str).collect();
        let body = send(
            call,
            &request_body(request, &self.quirks_for(&request.model)),
            &secrets,
        )?;
        let mut text = String::new();
        let mut tools: BTreeMap<u64, ToolCall> = BTreeMap::new();
        let mut finish = None;
        let mut clean_end = false;
        let mut usage = Usage::default();

        stream_events(body, abort, &secrets, emit, |data, emit| {
            if let Some(used) = data.get("usage").filter(|used| used.is_object()) {
                let count = |at: &str, known: u64| {
                    used.pointer(at).and_then(Value::as_u64).unwrap_or(known)
                };

                usage.input = count("/prompt_tokens", usage.input);
                usage.output = count("/completion_tokens", usage.output);
                usage.cache_read = count("/prompt_tokens_details/cached_tokens", usage.cache_read);
                usage.cache_creation = count(
                    "/prompt_tokens_details/cache_write_tokens",
                    usage.cache_creation,
                );
                usage.cost = used
                    .get("cost")
                    .and_then(Value::as_f64)
                    .filter(|cost| cost.is_finite() && *cost >= 0.0)
                    .or(usage.cost);
            }

            let Some(choice) = data.pointer("/choices/0") else {
                return Ok(());
            };
            let delta = choice.get("delta").unwrap_or(&Value::Null);

            if let Some(piece) = delta
                .get("content")
                .and_then(Value::as_str)
                .filter(|piece| !piece.is_empty())
            {
                text.push_str(piece);
                emit(Delta::Text(piece.into()));
            }

            // Servers that show their reasoning call the field one of these.
            if let Some(piece) = ["reasoning_content", "reasoning"]
                .iter()
                .find_map(|key| delta.get(key).and_then(Value::as_str))
                .filter(|piece| !piece.is_empty())
            {
                emit(Delta::Thought(piece.into()));
            }

            for call in delta
                .get("tool_calls")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let tool = tools
                    .entry(call.get("index").and_then(Value::as_u64).unwrap_or(0))
                    .or_default();

                if let Some(id) = call.get("id").and_then(Value::as_str) {
                    tool.id = id.into();
                }

                if let Some(name) = call.pointer("/function/name").and_then(Value::as_str) {
                    tool.name.push_str(name);
                }

                if let Some(piece) = call.pointer("/function/arguments").and_then(Value::as_str) {
                    tool.raw.push_str(piece);
                }
            }

            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                // A server that fails in the middle of a reply (the gateway does) ends it with this reason, then its usage and
                // `[DONE]`, and no error frame: that is a failed call, not a short answer.
                if reason == "error" {
                    return Err(ProviderError::Transient(
                        "the model stopped with an error".into(),
                    ));
                }

                clean_end = normal_end(reason);
                finish = Some(match reason {
                    "tool_calls" | "function_call" => Stop::ToolUse,
                    "length" => Stop::Length,
                    _ => Stop::End,
                });
            }

            Ok(())
        })?;

        // The stream ends with `[DONE]` or, for a server that skips it, a closed connection after a finish reason.
        let stop = finish.ok_or_else(incomplete)?;

        Ok(Completion {
            text,
            thinking: Vec::new(),
            tool_calls: tools
                .into_values()
                .enumerate()
                .map(|(position, mut tool)| {
                    // A server that sends no id still needs one for the result to point at.
                    if tool.id.is_empty() {
                        tool.id = format!("call_{position}");
                    }

                    tool
                })
                .collect(),
            stop,
            clean_end,
            usage,
        })
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, String> {
        let price = |model: &Value, key: &str| -> Option<f64> {
            let value = model.pointer(&format!("/pricing/{key}"))?;

            value.as_f64().or_else(|| value.as_str()?.parse().ok())
        };
        let headers: Vec<(&str, String)> = self
            .key
            .iter()
            .map(|key| ("authorization", format!("Bearer {key}")))
            .collect();

        fetch_models(
            &http_agent(self.limits),
            &format!("{}/models", self.base),
            &headers,
            |model| {
                let id = model.get("id")?.as_str()?;

                Some(ModelInfo {
                    id: id.into(),
                    name: model
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or(id)
                        .into(),
                    context: ["context_length", "context_window", "max_model_len"]
                        .iter()
                        .find_map(|key| model.get(key).and_then(Value::as_u64)),
                    price: price(model, "prompt").zip(price(model, "completion")),
                    cache_price: CachePrice::default(),
                })
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::super::provider::Message;
    use super::*;

    /// What a request was before the context arm existed, byte for byte: the arm off must send exactly this.
    #[test]
    fn the_request_body_without_the_context_arm_is_what_it_always_was() {
        let request = Request {
            model: "m".into(),
            system: "sys".into(),
            messages: crate::agent::provider::long_conversation(3, "result text"),
            tools: vec![crate::agent::provider::ToolSpec {
                name: "read_file".into(),
                description: "reads".into(),
                schema: json!({ "type": "object" }),
            }],
            effort: Effort::Low,
            max_tokens: 4_096,
            cache: false,
        };

        assert_eq!(
            request_body(&request, &Quirks::NONE).to_string(),
            GOLDEN_BODY
        );
    }

    const GOLDEN_BODY: &str = r#"{"max_completion_tokens":4096,"messages":[{"content":"sys","role":"system"},{"content":"fix the tests","role":"user"},{"content":"step 0","role":"assistant","tool_calls":[{"function":{"arguments":"{\"path\":\"src/f0.rs\"}","name":"read_file"},"id":"call0","type":"function"}]},{"content":"result text","role":"tool","tool_call_id":"call0"},{"content":"step 1","role":"assistant","tool_calls":[{"function":{"arguments":"{\"path\":\"src/f1.rs\"}","name":"read_file"},"id":"call1","type":"function"}]},{"content":"Error: result text","role":"tool","tool_call_id":"call1"},{"content":"step 2","role":"assistant","tool_calls":[{"function":{"arguments":"{\"path\":\"src/f2.rs\"}","name":"read_file"},"id":"call2","type":"function"}]},{"content":"result text","role":"tool","tool_call_id":"call2"},{"content":"done","role":"assistant"},{"content":"thanks, now the docs","role":"user"}],"model":"m","reasoning_effort":"low","stream":true,"stream_options":{"include_usage":true},"tools":[{"function":{"description":"reads","name":"read_file","parameters":{"type":"object"}},"type":"function"}]}"#;

    #[test]
    fn a_tool_result_is_a_message_of_its_own() {
        let request = Request {
            model: "m".into(),
            system: "s".into(),
            messages: vec![
                Message {
                    role: Role::Assistant,
                    blocks: vec![Block::ToolUse {
                        id: "c1".into(),
                        name: "read".into(),
                        input: json!({ "p": 1 }),
                    }],
                },
                Message {
                    role: Role::User,
                    blocks: vec![Block::ToolResult {
                        id: "c1".into(),
                        content: "boom".into(),
                        is_error: true,
                    }],
                },
            ],
            tools: vec![],
            effort: Effort::Medium,
            max_tokens: 100,
            cache: false,
        };
        let body = request_body(&request, &Quirks::NONE);
        let messages = body["messages"].as_array().unwrap();

        assert_eq!(
            messages[1]["tool_calls"][0]["function"]["arguments"],
            "{\"p\":1}"
        );
        assert_eq!(
            messages[2],
            json!({ "role": "tool", "tool_call_id": "c1", "content": "Error: boom" })
        );
        assert_eq!(body["reasoning_effort"], "medium");
    }

    fn request_of(model: &str, messages: Vec<Message>, schema: Value) -> Request {
        Request {
            model: model.into(),
            system: "s".into(),
            messages,
            tools: vec![crate::agent::provider::ToolSpec {
                name: "f".into(),
                description: "d".into(),
                schema,
            }],
            effort: Effort::Default,
            max_tokens: 100,
            cache: false,
        }
    }

    fn a_call_and_its_result(id: &str) -> Vec<Message> {
        vec![
            Message {
                role: Role::Assistant,
                blocks: vec![Block::ToolUse {
                    id: id.into(),
                    name: "f".into(),
                    input: json!({}),
                }],
            },
            Message {
                role: Role::User,
                blocks: vec![
                    Block::ToolResult {
                        id: id.into(),
                        content: "ok".into(),
                        is_error: false,
                    },
                    Block::Text("and then?".into()),
                ],
            },
        ]
    }

    #[test]
    fn a_provider_picks_its_quirks_from_its_host_and_the_model_and_a_named_profile_goes_first() {
        let limits = Limits {
            connect: std::time::Duration::from_secs(1),
            read: std::time::Duration::from_secs(1),
            total: std::time::Duration::from_secs(1),
        };
        let unlisted = OpenAi::new("https://llm.internal.example/v1", None, limits).unwrap();
        let local = OpenAi::new("http://localhost:8000/v1", None, limits).unwrap();

        assert_eq!(unlisted.quirks_for("gpt-5"), Quirks::NONE);
        assert_eq!(local.quirks_for("llama3"), Quirks::NONE);
        assert_ne!(local.quirks_for("mistral-large"), Quirks::NONE);

        let named = OpenAi::new("http://localhost:8000/v1", None, limits)
            .unwrap()
            .with_profile("gemini")
            .unwrap();

        assert!(named.quirks_for("llama3").gemini_schema);
        assert!(named.quirks_for("mistral-large").gemini_schema);

        let off = OpenAi::new("https://api.mistral.ai/v1", None, limits)
            .unwrap()
            .with_profile("none")
            .unwrap();

        assert_eq!(off.quirks_for("mistral-large"), Quirks::NONE);
        assert!(OpenAi::new("http://localhost:8000/v1", None, limits)
            .unwrap()
            .with_profile("nobody")
            .is_err());
    }

    #[test]
    fn a_mistral_request_has_ids_of_nine_characters_and_an_assistant_message_before_the_person() {
        let request = request_of(
            "mistral-large",
            a_call_and_its_result("call_abc123"),
            json!({ "type": "object" }),
        );
        let quirks = compat::quirks("http://localhost:8000/v1", &request.model);
        let body = request_body(&request, &quirks);
        let messages = body["messages"].as_array().unwrap();
        let roles: Vec<&str> = messages
            .iter()
            .map(|m| m["role"].as_str().unwrap())
            .collect();

        assert_eq!(roles, ["system", "assistant", "tool", "assistant", "user"]);
        assert_eq!(messages[1]["tool_calls"][0]["id"], "KZXsqjnao");
        assert_eq!(messages[2]["tool_call_id"], "KZXsqjnao");
        // What the host is not named for is not touched: the arguments, the text, the tool.
        assert_eq!(messages[1]["tool_calls"][0]["function"]["arguments"], "{}");
        assert_eq!(messages[4]["content"], "and then?");
        assert_eq!(
            body["tools"][0]["function"]["parameters"],
            json!({ "type": "object" })
        );
    }

    #[test]
    fn the_same_request_for_a_host_that_is_not_listed_is_what_it_always_was() {
        let request = request_of(
            "gpt-5",
            a_call_and_its_result("call_abc123"),
            json!({ "type": "object", "required": ["gone"] }),
        );
        let quirks = compat::quirks("https://llm.internal.example/v1", &request.model);
        let body = request_body(&request, &quirks);
        let roles: Vec<&str> = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["role"].as_str().unwrap())
            .collect();

        assert_eq!(roles, ["system", "assistant", "tool", "user"]);
        assert_eq!(body["messages"][1]["tool_calls"][0]["id"], "call_abc123");
        assert_eq!(body, request_body(&request, &Quirks::NONE));
        assert_eq!(
            body["tools"][0]["function"]["parameters"]["required"],
            json!(["gone"])
        );
    }

    #[test]
    fn a_gemini_request_sends_the_tools_in_the_schema_it_reads_and_nothing_else_differs() {
        let schema = json!({ "type": "object", "properties": { "a": { "type": "string" } }, "required": ["a", "gone"] });
        let request = request_of(
            "gemini-2.5-pro",
            a_call_and_its_result("call_abc123"),
            schema,
        );
        let quirks = compat::quirks(
            "https://generativelanguage.googleapis.com/v1beta/openai",
            &request.model,
        );
        let mut body = request_body(&request, &quirks);
        let plain = request_body(&request, &Quirks::NONE);

        assert_eq!(
            body["tools"][0]["function"]["parameters"]["required"],
            json!(["a"])
        );

        body["tools"] = plain["tools"].clone();

        assert_eq!(body, plain);
    }

    /// The tools the agent offers with every arm that adds one, as a model is sent them.
    fn every_tool() -> Vec<crate::agent::provider::ToolSpec> {
        let kit = crate::agent::toolkit::Toolkit::with_arms(
            Err("no policy".into()),
            crate::agent::Scrubber::default(),
            crate::agent::Arms {
                s4a: true,
                s4b: true,
                ..crate::agent::Arms::default()
            },
        );
        let tools = kit.tools();

        assert!(tools.len() >= 11, "the arms add their tools");

        tools.iter().map(|tool| tool.spec()).collect()
    }

    /// What an ordinary session sends: ids that fit every host, text in every message, and the person's words only after the
    /// assistant has answered.
    fn an_ordinary_conversation(id: &str) -> Vec<Message> {
        let mut messages = vec![Message {
            role: Role::User,
            blocks: vec![Block::Text("fix it".into())],
        }];

        messages.extend([
            Message {
                role: Role::Assistant,
                blocks: vec![
                    Block::Text("looking".into()),
                    Block::ToolUse {
                        id: id.into(),
                        name: "read_file".into(),
                        input: json!({ "path": "a.rs" }),
                    },
                ],
            },
            Message {
                role: Role::User,
                blocks: vec![Block::ToolResult {
                    id: id.into(),
                    content: "fn main() {}".into(),
                    is_error: false,
                }],
            },
            Message {
                role: Role::Assistant,
                blocks: vec![Block::Text("done".into())],
            },
            Message {
                role: Role::User,
                blocks: vec![Block::Text("thanks".into())],
            },
        ]);

        messages
    }

    #[test]
    fn an_ordinary_session_sends_the_same_body_to_every_kind_of_host_as_with_no_quirks() {
        for (profile, id) in [
            ("mistral", "Ab3dE6gH9"),
            ("claude", "toolu_01A09q90qw90lq917835lq9"),
            ("gemini", "call_abc123"),
            ("capped", "call_abc123"),
        ] {
            let mut request = request_of("m", an_ordinary_conversation(id), json!({}));

            request.tools = every_tool();

            let quirks = compat::profile_named(profile).unwrap().quirks();

            assert_ne!(quirks, Quirks::NONE);
            assert_eq!(
                request_body(&request, &quirks),
                request_body(&request, &Quirks::NONE),
                "{profile}"
            );
        }
    }
}
