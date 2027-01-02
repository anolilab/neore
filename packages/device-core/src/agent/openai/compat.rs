//! What a Chat Completions host refuses that OpenAI's own does not, and what is done so that it does not: the tool-call ids, a
//! message with no text, a tool result followed by the person, and a tool schema written in a newer or older draft than the host
//! reads.
//!
//! Nothing here is guessed from a failing answer. A request is changed only when [`quirks`] finds the host (the base URL's name)
//! or the model's id in [`PROFILES`], the one table, or when whoever built the provider named a profile
//! ([`super::OpenAi::with_profile`]). A host and a model the table does not name get [`Quirks::NONE`], and the body is then
//! byte for byte what it was (the golden body in `openai.rs`, `tests::a_host_or_a_model_the_table_names_is_found_and_no_other`).
//!
//! What each limit is, and where it comes from, is in `docs/agents/device-core.md`, "Hosts that are not OpenAI's".

use std::collections::{HashMap, HashSet};

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

/// How a tool-call id is made to fit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum IdRule {
    /// Sent as the model gave it.
    Keep,
    /// Exactly nine characters, letters and digits only.
    Nine,
    /// At most this many characters.
    MaxLen(usize),
    /// Letters, digits, `_` and `-` only.
    Charset,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Quirks {
    pub(super) ids: IdRule,
    /// An assistant message with no text is sent without its `content` (or not at all when it has no call either), and one with
    /// only blanks counts as having none.
    pub(super) drop_empty_text: bool,
    /// A tool result followed by the person's own words gets a short assistant message between them.
    pub(super) assistant_after_tool: bool,
    /// The tool schemas are rewritten by [`gemini_schema`].
    pub(super) gemini_schema: bool,
}

impl Quirks {
    pub(super) const NONE: Quirks = Quirks {
        ids: IdRule::Keep,
        drop_empty_text: false,
        assistant_after_tool: false,
        gemini_schema: false,
    };
}

/// A kind of host. `hosts` are names (`api.example.com` matches itself and any name under it); `models` are prefixes of a model's
/// id, lower case, tried on the whole id and on what follows its last `/`.
pub(super) struct Profile {
    name: &'static str,
    hosts: &'static [&'static str],
    models: &'static [&'static str],
    quirks: Quirks,
}

/// The one table. A request takes the first profile that names its host or its model.
pub(super) const PROFILES: &[Profile] = &[
    Profile {
        name: "mistral",
        hosts: &["api.mistral.ai"],
        models: &[
            "mistral",
            "mistralai/",
            "open-mistral",
            "open-mixtral",
            "codestral",
            "ministral",
            "pixtral",
            "magistral",
            "devstral",
        ],
        quirks: Quirks {
            ids: IdRule::Nine,
            drop_empty_text: true,
            assistant_after_tool: true,
            gemini_schema: false,
        },
    },
    Profile {
        name: "claude",
        hosts: &["api.anthropic.com"],
        models: &["claude", "anthropic/"],
        quirks: Quirks {
            ids: IdRule::Charset,
            drop_empty_text: true,
            assistant_after_tool: false,
            gemini_schema: false,
        },
    },
    Profile {
        name: "gemini",
        hosts: &[
            "generativelanguage.googleapis.com",
            "aiplatform.googleapis.com",
        ],
        models: &["gemini", "google/gemini"],
        quirks: Quirks {
            ids: IdRule::Keep,
            drop_empty_text: false,
            assistant_after_tool: false,
            gemini_schema: true,
        },
    },
    Profile {
        name: "capped",
        hosts: &["api.openai.com", "openai.azure.com"],
        models: &[],
        quirks: Quirks {
            ids: IdRule::MaxLen(40),
            drop_empty_text: false,
            assistant_after_tool: false,
            gemini_schema: false,
        },
    },
];

/// The profile a name asks for, for a provider built with profiles of its own.
pub(super) fn profile_named(name: &str) -> Option<&'static Profile> {
    PROFILES.iter().find(|profile| profile.name == name)
}

impl Profile {
    pub(super) fn quirks(&self) -> Quirks {
        self.quirks
    }
}

/// The host of a base URL, lower case and without its port (`check_base_url` has already judged the URL).
fn host_of(base: &str) -> String {
    let rest = base.split_once("://").map_or(base, |(_, rest)| rest);
    let authority = rest.split('/').next().unwrap_or("");

    authority
        .rsplit_once(':')
        .map_or(authority, |(host, _)| host)
        .to_ascii_lowercase()
}

/// What a request to `base` for `model` needs: the first profile of [`PROFILES`] that names the host or the model.
pub(super) fn quirks(base: &str, model: &str) -> Quirks {
    let host = host_of(base);
    let model = model.to_ascii_lowercase();
    let last = model.rsplit('/').next().unwrap_or(&model);

    PROFILES
        .iter()
        .find(|profile| {
            profile
                .hosts
                .iter()
                .any(|name| host == *name || host.ends_with(&format!(".{name}")))
                || profile
                    .models
                    .iter()
                    .any(|prefix| model.starts_with(prefix) || last.starts_with(prefix))
        })
        .map_or(Quirks::NONE, |profile| profile.quirks)
}

fn fits(rule: IdRule, id: &str) -> bool {
    match rule {
        IdRule::Keep => true,
        IdRule::Nine => id.len() == 9 && id.bytes().all(|byte| byte.is_ascii_alphanumeric()),
        IdRule::MaxLen(most) => id.chars().count() <= most,
        IdRule::Charset => {
            !id.is_empty()
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        }
    }
}

fn digest(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

/// The id a rule makes of `id` on try `attempt` (0 is the first; a later one is for an id that another already took).
fn derive(rule: IdRule, id: &str, attempt: usize) -> String {
    match rule {
        IdRule::Keep => id.to_owned(),
        IdRule::Charset => {
            let plain: String = id
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            let plain = if plain.is_empty() {
                "call".into()
            } else {
                plain
            };

            if attempt == 0 {
                plain
            } else {
                format!("{plain}_{attempt}")
            }
        }
        IdRule::Nine => {
            const DIGITS: &[u8; 62] =
                b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

            let seed = if attempt == 0 {
                id.to_owned()
            } else {
                format!("{id}#{attempt}")
            };
            let hash = digest(&seed);
            let mut number = u64::from_be_bytes(hash[..8].try_into().expect("eight bytes"));
            let mut out = [b'0'; 9];

            for slot in out.iter_mut().rev() {
                *slot = DIGITS[(number % 62) as usize];
                number /= 62;
            }

            String::from_utf8(out.to_vec()).expect("ASCII")
        }
        IdRule::MaxLen(most) => {
            let seed = if attempt == 0 {
                id.to_owned()
            } else {
                format!("{id}#{attempt}")
            };
            let hash = digest(&seed);
            let tag: String = hash[..4].iter().map(|byte| format!("{byte:02x}")).collect();
            let head: String = id.chars().take(most.saturating_sub(9)).collect();

            format!("{head}_{tag}")
        }
    }
}

/// The ids of one request as the host will see them. The same id is the same id everywhere in the request, so a result still
/// names its call; an id that already fits is never changed; two ids never become one; and the id the host was sent can be turned
/// back into the one the conversation holds ([`IdMap::original`]). It is a function of the ids in the order they first appear, so
/// a conversation that grows keeps the ids it has already sent.
pub(super) struct IdMap {
    sent: HashMap<String, String>,
    original: HashMap<String, String>,
}

impl IdMap {
    pub(super) fn new<'a>(rule: IdRule, ids: impl IntoIterator<Item = &'a str>) -> IdMap {
        let mut order: Vec<&str> = Vec::new();
        let mut seen = HashSet::new();

        for id in ids {
            if seen.insert(id) {
                order.push(id);
            }
        }

        let mut map = IdMap {
            sent: HashMap::new(),
            original: HashMap::new(),
        };

        // What fits keeps its name first, so a made-up id can never take it.
        for id in order.iter().filter(|id| fits(rule, id)) {
            map.sent.insert((*id).to_owned(), (*id).to_owned());
            map.original.insert((*id).to_owned(), (*id).to_owned());
        }

        for id in order.iter().filter(|id| !fits(rule, id)) {
            let mut attempt = 0;
            let made = loop {
                let candidate = derive(rule, id, attempt);

                if !map.original.contains_key(&candidate) {
                    break candidate;
                }

                attempt += 1;
            };

            map.original.insert(made.clone(), (*id).to_owned());
            map.sent.insert((*id).to_owned(), made);
        }

        map
    }

    pub(super) fn sent<'a>(&'a self, id: &'a str) -> &'a str {
        self.sent.get(id).map_or(id, String::as_str)
    }

    #[cfg(test)]
    pub(super) fn original<'a>(&'a self, sent: &'a str) -> &'a str {
        self.original.get(sent).map_or(sent, String::as_str)
    }
}

/// What is said between a tool result and the person's next words, for a host that does not take one straight after the other.
const BETWEEN: &str = "Understood.";

/// The messages of a request made to fit a host (`messages` are as `messages_json` made them).
pub(super) fn fit_messages(mut messages: Vec<Value>, quirks: &Quirks) -> Vec<Value> {
    if *quirks == Quirks::NONE {
        return messages;
    }

    if quirks.drop_empty_text {
        messages = messages.into_iter().filter_map(drop_empty_text).collect();
    }

    if quirks.assistant_after_tool {
        let mut spaced = Vec::with_capacity(messages.len());

        for message in messages {
            let after_tool = spaced
                .last()
                .is_some_and(|last: &Value| last["role"] == "tool");

            if after_tool && message["role"] == "user" {
                spaced.push(json!({ "role": "assistant", "content": BETWEEN }));
            }

            spaced.push(message);
        }

        messages = spaced;
    }

    if quirks.ids != IdRule::Keep {
        let ids: Vec<String> = messages
            .iter()
            .flat_map(|message| {
                let calls = message["tool_calls"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|call| call["id"].as_str());
                let result = message["tool_call_id"].as_str();

                calls.chain(result).map(str::to_owned).collect::<Vec<_>>()
            })
            .collect();
        let map = IdMap::new(quirks.ids, ids.iter().map(String::as_str));

        for message in &mut messages {
            if let Some(calls) = message.get_mut("tool_calls").and_then(Value::as_array_mut) {
                for call in calls {
                    if let Some(id) = call["id"].as_str().map(str::to_owned) {
                        call["id"] = json!(map.sent(&id));
                    }
                }
            }

            if let Some(id) = message["tool_call_id"].as_str().map(str::to_owned) {
                message["tool_call_id"] = json!(map.sent(&id));
            }
        }
    }

    messages
}

/// An assistant message whose text is blank has none; with no call either it is not sent.
fn drop_empty_text(mut message: Value) -> Option<Value> {
    if message["role"] != "assistant" {
        return Some(message);
    }

    let blank = message["content"]
        .as_str()
        .is_some_and(|text| text.trim().is_empty());

    if blank {
        message["content"] = Value::Null;
    }

    let calls = message["tool_calls"]
        .as_array()
        .is_some_and(|calls| !calls.is_empty());

    (calls || !message["content"].is_null()).then_some(message)
}

/// How deep a schema is read: what a schema reaches through references is cut off here.
const DEPTH: usize = 32;

/// How many schemas one tool's rewrite may write. References written out where they stand can multiply (each of thirty
/// definitions naming the next twice is two to the thirtieth schemas), and a connected server's tools are not ours: past this the
/// rest is `{}`.
const BUDGET: usize = 2_000;

/// Keywords whose value is data, not a schema: it is kept as it is, whatever it holds.
const DATA: &[&str] = &["enum", "const", "default", "examples", "example"];

/// Keywords whose value is a map of names to schemas.
const MAPS: &[&str] = &["properties", "patternProperties", "dependentSchemas"];

/// A tool's schema in the subset a Gemini-style host reads: an object at the root, `required` naming only properties that exist,
/// numeric exclusive bounds, no tuples (an array of the union of what they hold), and no `$ref` (each is written out where it
/// stands, and a reference that leads back to itself is an object of any shape). Whatever else the schema says is kept.
pub(super) fn gemini_schema(schema: &Value) -> Value {
    let mut definitions = Map::new();

    for key in ["$defs", "definitions"] {
        if let Some(defined) = schema.get(key).and_then(Value::as_object) {
            for (name, value) in defined {
                definitions.insert(format!("#/{key}/{name}"), value.clone());
            }
        }
    }

    let mut rewriter = Rewriter {
        definitions,
        path: Vec::new(),
        left: BUDGET,
    };
    let mut rewritten = match rewriter.rewrite(schema, 0) {
        Value::Object(map) => map,
        _ => Map::new(),
    };

    rewritten.insert("type".into(), json!("object"));
    rewritten.entry("properties").or_insert_with(|| json!({}));

    Value::Object(rewritten)
}

struct Rewriter {
    /// The definitions of the root, by the reference that names each (`#/$defs/point`).
    definitions: Map<String, Value>,
    /// The references being written out, outermost first.
    path: Vec<String>,
    left: usize,
}

impl Rewriter {
    fn rewrite(&mut self, node: &Value, depth: usize) -> Value {
        match node {
            Value::Object(object) => self.schema(object, depth),
            Value::Array(items) => Value::Array(
                items
                    .iter()
                    .map(|item| self.rewrite(item, depth + 1))
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    fn schema(&mut self, object: &Map<String, Value>, depth: usize) -> Value {
        if depth > DEPTH || self.left == 0 {
            return json!({});
        }

        self.left -= 1;

        if let Some(target) = object.get("$ref").and_then(Value::as_str) {
            return self.reference(target, object, depth);
        }

        let mut out = Map::new();

        for (key, value) in object {
            match key.as_str() {
                "$schema" | "$id" | "$defs" | "definitions" | "additionalItems" => {}
                key if DATA.contains(&key) => {
                    out.insert(key.into(), value.clone());
                }
                key if MAPS.contains(&key) => {
                    let written = match value.as_object() {
                        Some(named) => Value::Object(
                            named
                                .iter()
                                .map(|(name, schema)| {
                                    (name.clone(), self.rewrite(schema, depth + 1))
                                })
                                .collect(),
                        ),
                        None => value.clone(),
                    };

                    out.insert(key.into(), written);
                }
                "items" | "prefixItems" => {
                    let items = match value {
                        Value::Array(tuple) => self.union(tuple, depth),
                        single => self.rewrite(single, depth + 1),
                    };

                    // `prefixItems` and a tuple `items` say the same thing; a single `items` beside `prefixItems` is what follows them.
                    if key == "items" || !object.contains_key("items") {
                        out.insert("items".into(), items);
                    }
                }
                // Every other keyword is read for the schemas it holds: `anyOf`, `not`, `additionalProperties`, `if`, `then`.
                _ => {
                    out.insert(key.clone(), self.rewrite(value, depth + 1));
                }
            }
        }

        bounds(&mut out, "minimum", "exclusiveMinimum");
        bounds(&mut out, "maximum", "exclusiveMaximum");
        only_existing(&mut out);

        Value::Object(out)
    }

    /// A reference written out where it stands, with what stands beside it (a description) the place's own.
    fn reference(&mut self, target: &str, beside: &Map<String, Value>, depth: usize) -> Value {
        let Some(defined) = self.definitions.get(target).cloned() else {
            return json!({});
        };

        // A reference that leads back into itself has no end to write out.
        if self.path.iter().any(|open| open == target) {
            return json!({ "type": "object" });
        }

        self.path.push(target.to_owned());

        let mut written = self.rewrite(&defined, depth + 1);

        self.path.pop();

        if let Some(written) = written.as_object_mut() {
            for (key, value) in beside.iter().filter(|(key, _)| key.as_str() != "$ref") {
                written.insert(key.clone(), value.clone());
            }
        }

        written
    }

    /// A tuple as one schema: what every place holds, when they all hold the same, else any of them.
    fn union(&mut self, tuple: &[Value], depth: usize) -> Value {
        let mut kinds: Vec<Value> = Vec::new();

        for place in tuple {
            let kind = self.rewrite(place, depth + 1);

            if !kinds.contains(&kind) {
                kinds.push(kind);
            }
        }

        match kinds.len() {
            0 => json!({}),
            1 => kinds.remove(0),
            _ => json!({ "anyOf": kinds }),
        }
    }
}

/// Draft 4 writes a bound that leaves its number out as `minimum: n, exclusiveMinimum: true`; later drafts write
/// `exclusiveMinimum: n`. `false` says nothing and is dropped.
fn bounds(schema: &mut Map<String, Value>, inclusive: &str, exclusive: &str) {
    let Some(Value::Bool(leaves_out)) = schema.get(exclusive).cloned() else {
        return;
    };

    schema.remove(exclusive);

    if leaves_out {
        if let Some(number) = schema.remove(inclusive).filter(Value::is_number) {
            schema.insert(exclusive.into(), number);
        }
    }
}

/// `required` names only properties the schema has, and is left out when that is none.
fn only_existing(schema: &mut Map<String, Value>) {
    let Some(required) = schema.get("required").and_then(Value::as_array).cloned() else {
        return;
    };
    let kept: Vec<Value> = required
        .into_iter()
        .filter(|name| {
            name.as_str().is_some_and(|name| {
                schema
                    .get("properties")
                    .and_then(Value::as_object)
                    .is_some_and(|properties| properties.contains_key(name))
            })
        })
        .collect();

    if kept.is_empty() {
        schema.remove("required");
    } else {
        schema.insert("required".into(), Value::Array(kept));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MISTRAL: Quirks = Quirks {
        ids: IdRule::Nine,
        drop_empty_text: true,
        assistant_after_tool: true,
        gemini_schema: false,
    };

    fn ids_of(messages: &[Value]) -> Vec<String> {
        messages
            .iter()
            .flat_map(|message| {
                let calls = message["tool_calls"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|call| call["id"].as_str());

                calls
                    .chain(message["tool_call_id"].as_str())
                    .map(str::to_owned)
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    fn conversation(ids: &[&str]) -> Vec<Value> {
        let mut messages = vec![json!({ "role": "system", "content": "s" })];

        for id in ids {
            messages.push(json!({
                "role": "assistant",
                "content": null,
                "tool_calls": [{ "id": id, "type": "function", "function": { "name": "f", "arguments": "{}" } }],
            }));
            messages.push(json!({ "role": "tool", "tool_call_id": id, "content": "ok" }));
        }

        messages
    }

    #[test]
    fn a_host_or_a_model_the_table_names_is_found_and_no_other() {
        let of = |base: &str, model: &str| quirks(base, model);

        assert_eq!(of("https://api.mistral.ai/v1", "anything"), MISTRAL);
        assert_eq!(of("https://api.mistral.ai:443/v1", "anything"), MISTRAL);
        assert_eq!(of("https://eu.api.mistral.ai/v1", "anything"), MISTRAL);
        assert_eq!(
            of("http://192.168.1.5:8000/v1", "mistral-large-latest"),
            MISTRAL
        );
        assert_eq!(
            of(
                "http://localhost:11434/v1",
                "mistralai/Mistral-7B-Instruct-v0.3"
            ),
            MISTRAL
        );
        assert_eq!(of("http://localhost:11434/v1", "Codestral-22B"), MISTRAL);
        assert_eq!(
            of("https://openrouter.ai/api/v1", "mistralai/mistral-large"),
            MISTRAL
        );
        assert_eq!(
            of("https://openrouter.ai/api/v1", "anthropic/claude-sonnet").ids,
            IdRule::Charset
        );
        assert_eq!(of("https://api.anthropic.com/v1", "x").ids, IdRule::Charset);
        assert!(
            of(
                "https://generativelanguage.googleapis.com/v1beta/openai",
                "x"
            )
            .gemini_schema
        );
        assert!(of("https://openrouter.ai/api/v1", "google/gemini-2.5-pro").gemini_schema);
        assert!(of("http://localhost:1234/v1", "gemini-2.5-flash").gemini_schema);
        assert_eq!(
            of("https://acme.openai.azure.com/openai/v1", "gpt-4o").ids,
            IdRule::MaxLen(40)
        );
        assert_eq!(
            of("https://api.openai.com/v1", "gpt-5").ids,
            IdRule::MaxLen(40)
        );

        for (base, model) in [
            ("https://llm.internal.example/v1", "gpt-5"),
            ("http://localhost:11434/v1", "llama3.1"),
            ("https://openrouter.ai/api/v1", "meta-llama/llama-3-70b"),
            // A name that only ends like a listed host, or holds a listed name, is not that host.
            ("https://notapi.mistral.ai.example.com/v1", "gpt-5"),
            ("https://evilopenai.azure.com.example.org/v1", "gpt-5"),
            ("https://example.com/mistral/v1", "gpt-5"),
        ] {
            assert_eq!(quirks(base, model), Quirks::NONE, "{base} {model}");
        }
    }

    #[test]
    fn a_named_profile_is_found_and_an_unknown_one_is_not() {
        for name in ["mistral", "claude", "gemini", "capped"] {
            assert!(profile_named(name).is_some(), "{name}");
        }

        assert!(profile_named("none").is_none());
        assert!(profile_named("Mistral").is_none());
    }

    #[test]
    fn nine_characters_of_letters_and_digits_and_an_id_that_fits_is_never_changed() {
        let map = IdMap::new(
            IdRule::Nine,
            ["call_abc123", "toolu_01A09q90qw90lq917835lq9", "Ab3dE6gH9"],
        );

        assert_eq!(map.sent("call_abc123"), "KZXsqjnao");
        assert_eq!(map.sent("toolu_01A09q90qw90lq917835lq9"), "eP3MuIZbT");
        assert_eq!(map.sent("Ab3dE6gH9"), "Ab3dE6gH9");
        assert_eq!(map.original("KZXsqjnao"), "call_abc123");
        assert_eq!(map.original("Ab3dE6gH9"), "Ab3dE6gH9");

        // A shape that is nearly right is made over: eight, ten, or a separator.
        for id in ["Ab3dE6gH", "Ab3dE6gH90", "Ab3dE6g_9", ""] {
            let sent = IdMap::new(IdRule::Nine, [id]).sent(id).to_owned();

            assert!(fits(IdRule::Nine, &sent), "{id:?} -> {sent:?}");
        }
    }

    #[test]
    fn many_ids_stay_apart_and_the_same_ids_make_the_same_map() {
        let ids: Vec<String> = (0..2_000).map(|n| format!("call_{n}")).collect();
        let first = IdMap::new(IdRule::Nine, ids.iter().map(String::as_str));
        let again = IdMap::new(IdRule::Nine, ids.iter().map(String::as_str));
        let sent: HashSet<&str> = ids.iter().map(|id| first.sent(id)).collect();

        assert_eq!(sent.len(), ids.len());

        for id in &ids {
            assert_eq!(first.sent(id), again.sent(id));
            assert_eq!(first.original(first.sent(id)), id);
        }
    }

    #[test]
    fn a_made_up_id_never_takes_the_name_of_one_that_fits() {
        // `a.b` and ` a_b` both read `a_b` once the bad characters go, and `a_b` is itself a fine id that comes last.
        let map = IdMap::new(IdRule::Charset, ["a.b", "a b", "a_b"]);

        assert_eq!(map.sent("a_b"), "a_b");
        assert_eq!(map.sent("a.b"), "a_b_1");
        assert_eq!(map.sent("a b"), "a_b_2");
        assert_eq!(map.original("a_b_1"), "a.b");
        assert_eq!(map.original("a_b_2"), "a b");
    }

    #[test]
    fn the_id_of_a_claude_style_host_has_only_letters_digits_underscore_and_hyphen() {
        let map = IdMap::new(IdRule::Charset, ["call.1|x", "toolu_01-ok", "функция", ""]);

        assert_eq!(map.sent("call.1|x"), "call_1_x");
        assert_eq!(map.sent("toolu_01-ok"), "toolu_01-ok");
        assert_eq!(map.sent("функция"), "_______");
        assert_eq!(map.sent(""), "call");
    }

    #[test]
    fn an_id_over_the_cap_is_cut_and_tagged_and_one_within_it_is_left() {
        let map = IdMap::new(
            IdRule::MaxLen(40),
            [
                &"x".repeat(60)[..],
                &format!("call_{}", "a".repeat(50))[..],
                &"y".repeat(40)[..],
                "short",
            ],
        );

        assert_eq!(
            map.sent(&"x".repeat(60)),
            "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx_42f2d973"
        );
        assert_eq!(
            map.sent(&format!("call_{}", "a".repeat(50))),
            "call_aaaaaaaaaaaaaaaaaaaaaaaaaa_a840c1ea"
        );
        assert_eq!(map.sent(&"y".repeat(40)), "y".repeat(40));
        assert_eq!(map.sent("short"), "short");
        assert_eq!(map.sent(&"x".repeat(60)).chars().count(), 40);

        // Two ids that share a first 31 characters are still two ids.
        let shared = IdMap::new(
            IdRule::MaxLen(40),
            [
                &format!("{}1", "z".repeat(50))[..],
                &format!("{}2", "z".repeat(50))[..],
            ],
        );

        assert_ne!(
            shared.sent(&format!("{}1", "z".repeat(50))),
            shared.sent(&format!("{}2", "z".repeat(50)))
        );
    }

    #[test]
    fn a_call_and_its_result_carry_the_same_made_id_and_the_rest_is_as_it_was() {
        let long = "call_".to_owned() + &"q".repeat(40);
        let messages = conversation(&[&long, "fits1234A", &long]);
        let sent = fit_messages(messages.clone(), &MISTRAL);
        let ids = ids_of(&sent);

        // Three calls and three results, and the first and last pairs are one id.
        assert_eq!(ids.len(), 6);
        assert_eq!(ids[0], ids[1]);
        assert_eq!(ids[4], ids[5]);
        assert_eq!(ids[0], ids[4]);
        assert_eq!(ids[2], "fits1234A");
        assert!(ids.iter().all(|id| fits(IdRule::Nine, id)));
        assert_eq!(sent.len(), messages.len());
        assert_eq!(sent[0], messages[0]);
    }

    #[test]
    fn a_conversation_that_grows_keeps_the_ids_it_has_sent() {
        let short = fit_messages(conversation(&["call_1", "call_2"]), &MISTRAL);
        let longer = fit_messages(conversation(&["call_1", "call_2", "call_3"]), &MISTRAL);

        assert_eq!(ids_of(&short), ids_of(&longer)[..4]);
    }

    #[test]
    fn a_tool_result_followed_by_the_person_gets_an_assistant_message_between() {
        let mut messages = conversation(&["call_1"]);

        messages.push(json!({ "role": "user", "content": "and now?" }));

        let sent = fit_messages(messages, &MISTRAL);
        let roles: Vec<&str> = sent
            .iter()
            .map(|message| message["role"].as_str().unwrap())
            .collect();

        assert_eq!(roles, ["system", "assistant", "tool", "assistant", "user"]);
        assert_eq!(sent[3]["content"], BETWEEN);

        // A result followed by the assistant's own reply, or by nothing, is left as it is.
        let mut plain = conversation(&["call_1"]);

        plain.push(json!({ "role": "assistant", "content": "done" }));
        plain.push(json!({ "role": "user", "content": "thanks" }));

        assert_eq!(fit_messages(plain.clone(), &MISTRAL).len(), plain.len());
        assert_eq!(fit_messages(conversation(&["call_1"]), &MISTRAL).len(), 3);
    }

    #[test]
    fn an_assistant_message_with_no_text_loses_its_content_and_with_nothing_at_all_is_not_sent() {
        let calls = json!([{ "id": "c", "type": "function", "function": { "name": "f", "arguments": "{}" } }]);
        let messages = vec![
            json!({ "role": "system", "content": "" }),
            json!({ "role": "user", "content": "go" }),
            json!({ "role": "assistant", "content": "  \n", "tool_calls": calls }),
            json!({ "role": "assistant", "content": "" }),
            json!({ "role": "assistant", "content": null }),
            json!({ "role": "assistant", "content": " kept " }),
        ];
        let sent = fit_messages(
            messages,
            &Quirks {
                ids: IdRule::Keep,
                ..MISTRAL
            },
        );

        assert_eq!(sent.len(), 4);
        assert_eq!(sent[0]["content"], "");
        assert_eq!(sent[2]["content"], Value::Null);
        assert!(sent[2]["tool_calls"].is_array());
        assert_eq!(sent[3]["content"], " kept ");
    }

    #[test]
    fn with_no_quirk_the_messages_are_returned_as_they_came() {
        let mut messages = conversation(&["a.b", "a_b"]);

        messages.push(json!({ "role": "assistant", "content": "" }));
        messages.push(json!({ "role": "user", "content": "x" }));

        assert_eq!(fit_messages(messages.clone(), &Quirks::NONE), messages);
    }

    fn sanitized(schema: Value) -> Value {
        gemini_schema(&schema)
    }

    #[test]
    fn the_root_is_an_object_whatever_the_tool_wrote() {
        assert_eq!(
            sanitized(json!({})),
            json!({ "type": "object", "properties": {} })
        );
        assert_eq!(
            sanitized(json!({ "type": "string" })),
            json!({ "type": "object", "properties": {} })
        );
        assert_eq!(
            sanitized(json!({ "properties": { "a": { "type": "string" } } })),
            json!({ "type": "object", "properties": { "a": { "type": "string" } } })
        );
        assert_eq!(
            sanitized(json!(null)),
            json!({ "type": "object", "properties": {} })
        );
    }

    #[test]
    fn required_names_only_properties_that_exist_at_every_depth() {
        let out = sanitized(json!({
            "type": "object",
            "properties": {
                "a": { "type": "string" },
                "inner": {
                    "type": "object",
                    "properties": { "x": { "type": "integer" } },
                    "required": ["x", "gone"],
                },
                "empty": { "type": "object", "required": ["nothing"] },
                "required": { "type": "string" },
            },
            "required": ["a", "missing", "inner", 7],
        }));

        assert_eq!(out["required"], json!(["a", "inner"]));
        assert_eq!(out["properties"]["inner"]["required"], json!(["x"]));
        assert!(out["properties"]["empty"].get("required").is_none());
        // A property that is itself called `required` is a property.
        assert_eq!(out["properties"]["required"], json!({ "type": "string" }));

        assert!(sanitized(json!({ "type": "object", "required": ["a"] }))
            .get("required")
            .is_none());
    }

    #[test]
    fn draft_four_bounds_become_numbers() {
        let out = sanitized(json!({ "type": "object", "properties": {
            "low": { "type": "integer", "minimum": 1, "exclusiveMinimum": true },
            "high": { "type": "number", "maximum": 9.5, "exclusiveMaximum": true },
            "closed": { "type": "integer", "minimum": 1, "exclusiveMinimum": false, "maximum": 5, "exclusiveMaximum": false },
            "later": { "type": "integer", "exclusiveMinimum": 0 },
            "orphan": { "type": "integer", "exclusiveMinimum": true },
        } }));
        let property = |name: &str| out["properties"][name].clone();

        assert_eq!(
            property("low"),
            json!({ "type": "integer", "exclusiveMinimum": 1 })
        );
        assert_eq!(
            property("high"),
            json!({ "type": "number", "exclusiveMaximum": 9.5 })
        );
        assert_eq!(
            property("closed"),
            json!({ "type": "integer", "minimum": 1, "maximum": 5 })
        );
        assert_eq!(
            property("later"),
            json!({ "type": "integer", "exclusiveMinimum": 0 })
        );
        assert_eq!(property("orphan"), json!({ "type": "integer" }));
    }

    #[test]
    fn a_tuple_becomes_an_array_of_what_its_places_hold() {
        let out = sanitized(json!({ "type": "object", "properties": {
            "pair": { "type": "array", "items": [{ "type": "number" }, { "type": "number" }], "additionalItems": false },
            "mixed": { "type": "array", "items": [{ "type": "string" }, { "type": "integer" }, { "type": "string" }], "minItems": 2 },
            "modern": { "type": "array", "prefixItems": [{ "type": "string" }, { "type": "boolean" }] },
            "one": { "type": "array", "items": { "type": "string" } },
            "none": { "type": "array", "items": [] },
        } }));
        let property = |name: &str| out["properties"][name].clone();

        assert_eq!(
            property("pair"),
            json!({ "type": "array", "items": { "type": "number" } })
        );
        assert_eq!(
            property("mixed"),
            json!({ "type": "array", "minItems": 2, "items": { "anyOf": [{ "type": "string" }, { "type": "integer" }] } })
        );
        assert_eq!(
            property("modern"),
            json!({ "type": "array", "items": { "anyOf": [{ "type": "string" }, { "type": "boolean" }] } })
        );
        assert_eq!(
            property("one"),
            json!({ "type": "array", "items": { "type": "string" } })
        );
        assert_eq!(property("none"), json!({ "type": "array", "items": {} }));
    }

    #[test]
    fn a_reference_is_written_out_where_it_stands() {
        let out = sanitized(json!({
            "$schema": "http://json-schema.org/draft-07/schema#",
            "type": "object",
            "properties": {
                "from": { "$ref": "#/$defs/point", "description": "where it starts" },
                "to": { "$ref": "#/definitions/point" },
                "path": { "type": "array", "items": { "$ref": "#/$defs/point" } },
                "other": { "anyOf": [{ "$ref": "#/$defs/point" }, { "type": "null" }] },
            },
            "required": ["from", "ghost"],
            "$defs": { "point": { "type": "object", "properties": { "x": { "type": "number" } }, "required": ["x", "y"] } },
            "definitions": { "point": { "type": "object", "properties": { "y": { "type": "number" } } } },
        }));
        let point = json!({ "type": "object", "properties": { "x": { "type": "number" } }, "required": ["x"] });

        assert_eq!(out["properties"]["from"]["properties"], point["properties"]);
        assert_eq!(out["properties"]["from"]["description"], "where it starts");
        assert_eq!(out["properties"]["from"]["required"], json!(["x"]));
        assert_eq!(
            out["properties"]["to"],
            json!({ "type": "object", "properties": { "y": { "type": "number" } } })
        );
        assert_eq!(out["properties"]["path"]["items"], point);
        assert_eq!(out["properties"]["other"]["anyOf"][0], point);
        assert_eq!(out["required"], json!(["from"]));

        for gone in ["$schema", "$defs", "definitions", "$ref"] {
            assert!(!out.to_string().contains(gone), "{gone} is still in {out}");
        }
    }

    #[test]
    fn a_reference_that_leads_back_to_itself_is_cut_and_a_missing_one_is_empty() {
        let out = sanitized(json!({
            "type": "object",
            "properties": {
                "tree": { "$ref": "#/$defs/node" },
                "lost": { "$ref": "#/$defs/missing" },
                "remote": { "$ref": "https://example.com/schema.json" },
            },
            "$defs": {
                "node": { "type": "object", "properties": {
                    "value": { "type": "string" },
                    "children": { "type": "array", "items": { "$ref": "#/$defs/node" } },
                    "parent": { "$ref": "#/$defs/other" },
                } },
                "other": { "type": "object", "properties": { "back": { "$ref": "#/$defs/node" } } },
            },
        }));
        let node = &out["properties"]["tree"];

        assert_eq!(
            node["properties"]["children"]["items"],
            json!({ "type": "object" })
        );
        assert_eq!(
            node["properties"]["parent"]["properties"]["back"],
            json!({ "type": "object" })
        );
        assert_eq!(out["properties"]["lost"], json!({}));
        assert_eq!(out["properties"]["remote"], json!({}));
        assert!(!out.to_string().contains("$ref"));
    }

    #[test]
    fn a_schema_that_refers_to_itself_in_a_long_chain_ends() {
        // Forty definitions each holding the next, and a tool that names the first: cut at the depth, never followed for ever.
        let mut definitions = Map::new();

        for n in 0..40 {
            definitions.insert(
                format!("d{n}"),
                json!({ "type": "object", "properties": { "next": { "$ref": format!("#/$defs/d{}", n + 1) } } }),
            );
        }

        let out = sanitized(json!({
            "type": "object",
            "properties": { "start": { "$ref": "#/$defs/d0" } },
            "$defs": definitions,
        }));

        assert!(out.to_string().len() < 50_000);
        assert!(!out.to_string().contains("$ref"));
    }

    #[test]
    fn a_reference_under_any_keyword_is_written_out_and_data_is_not_read_as_a_schema() {
        let out = sanitized(json!({
            "type": "object",
            "properties": {
                "map": { "type": "object", "additionalProperties": { "$ref": "#/$defs/leaf" } },
                "by_name": { "type": "object", "patternProperties": { "^x": { "$ref": "#/$defs/leaf" } } },
                "not_it": { "not": { "$ref": "#/$defs/leaf" } },
                "maybe": { "if": { "$ref": "#/$defs/leaf" }, "then": { "$ref": "#/$defs/leaf" } },
                "mode": { "enum": [{ "$ref": "#/$defs/leaf" }], "default": { "required": ["x"] } },
            },
            "$defs": { "leaf": { "type": "string" } },
        }));
        let leaf = json!({ "type": "string" });

        assert_eq!(out["properties"]["map"]["additionalProperties"], leaf);
        assert_eq!(
            out["properties"]["by_name"]["patternProperties"]["^x"],
            leaf
        );
        assert_eq!(out["properties"]["not_it"]["not"], leaf);
        assert_eq!(out["properties"]["maybe"]["if"], leaf);
        assert_eq!(out["properties"]["maybe"]["then"], leaf);
        // An enum value and a default are what the tool said, even when they look like a reference or a `required`.
        assert_eq!(
            out["properties"]["mode"]["enum"],
            json!([{ "$ref": "#/$defs/leaf" }])
        );
        assert_eq!(
            out["properties"]["mode"]["default"],
            json!({ "required": ["x"] })
        );
    }

    #[test]
    fn definitions_that_name_the_next_twice_are_cut_at_a_budget_and_not_written_out_in_full() {
        let mut definitions = Map::new();

        for n in 0..31 {
            let next = json!({ "$ref": format!("#/$defs/d{}", n + 1) });

            definitions.insert(
                format!("d{n}"),
                json!({ "type": "object", "properties": { "left": next.clone(), "right": next } }),
            );
        }

        definitions.insert("d31".into(), json!({ "type": "string" }));

        let started = std::time::Instant::now();
        let out = sanitized(json!({
            "type": "object",
            "properties": { "start": { "$ref": "#/$defs/d0" } },
            "$defs": definitions,
        }));

        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        assert!(
            out.to_string().len() < 400_000,
            "{} bytes",
            out.to_string().len()
        );
        assert!(!out.to_string().contains("$ref"));
    }

    #[test]
    fn what_the_schema_says_besides_is_kept_and_a_second_pass_changes_nothing() {
        let schema = json!({
            "type": "object",
            "description": "a tool",
            "properties": {
                "mode": { "type": "string", "enum": ["a", "b"], "description": "which", "default": "a" },
                "n": { "type": "integer", "minimum": 1, "maximum": 10 },
                "list": { "type": "array", "items": { "type": "string" }, "maxItems": 3 },
            },
            "required": ["mode"],
            "additionalProperties": false,
        });
        let once = sanitized(schema.clone());

        assert_eq!(once, schema);
        assert_eq!(sanitized(once.clone()), once);
    }

    #[test]
    fn the_schema_of_each_builtin_tool_passes_through_untouched() {
        // The tools this agent has are already in the subset, so a Gemini-style host is sent exactly what any other is.
        for schema in [
            json!({ "type": "object", "properties": { "path": { "type": "string" }, "offset": { "type": "integer", "minimum": 1 } }, "required": ["path"] }),
            json!({ "type": "object", "properties": { "path": { "type": "string" } } }),
        ] {
            assert_eq!(sanitized(schema.clone()), schema);
        }
    }
}
