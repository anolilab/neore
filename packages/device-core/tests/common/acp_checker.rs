//! What an agent may write, judged against `fixtures/acp_agent_frames.json`, and the rules of a conversation that a
//! schema cannot hold: an update only inside a turn, a permission request only for a tool call that was shown, an answer
//! only to a request that was made. No process: it is handed the frames.
#![allow(dead_code)]

use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

pub struct Schema(Value);

impl Schema {
    pub fn load() -> Schema {
        Schema(serde_json::from_str(include_str!("../fixtures/acp_agent_frames.json")).unwrap())
    }

    /// `v` is a `ty` (the grammar is described in the file), or why not.
    pub fn check(&self, ty: &Value, v: &Value, at: &str) -> Result<(), String> {
        let is = |ok: bool, what: &str| ok.then_some(()).ok_or(format!("{at}: {v} is not {what}"));

        match ty {
            Value::String(name) => match name.as_str() {
                "str" => is(v.is_string(), "a string"),
                "bool" => is(v.is_boolean(), "a boolean"),
                "uint" => is(v.is_u64(), "a non-negative integer"),
                "num" => is(v.is_number(), "a number"),
                "any" => Ok(()),
                def => self.check(&self.0["defs"][def.trim_start_matches('$')], v, at),
            },
            Value::Array(values) => is(values.contains(v), &format!("one of {ty}")),
            _ if ty.get("list").is_some() => v
                .as_array()
                .ok_or(format!("{at}: not an array"))?
                .iter()
                .enumerate()
                .try_for_each(|(index, item)| {
                    self.check(&ty["list"], item, &format!("{at}[{index}]"))
                }),
            _ if ty.get("obj").is_some() => self.fields(&ty["obj"], None, v, at),
            _ => {
                let tag = ty["tag"].as_str().unwrap();
                let name = v[tag].as_str().ok_or(format!("{at}: no {tag:?}"))?;
                let variant = ty["variants"]
                    .get(name)
                    .ok_or(format!("{at}: {tag} {name:?} is not in the schema"))?;

                self.fields(variant, Some(tag), v, at)
            }
        }
    }

    fn fields(&self, spec: &Value, tag: Option<&str>, v: &Value, at: &str) -> Result<(), String> {
        let spec = spec
            .as_str()
            .map_or(spec, |def| &self.0["defs"][def.trim_start_matches('$')]);
        let (map, spec) = (
            v.as_object().ok_or(format!("{at}: not an object"))?,
            spec.as_object().unwrap(),
        );
        let name = |key: &str| key.trim_end_matches('?').to_owned();
        let known: Vec<String> = spec.keys().map(|key| name(key)).collect();

        if let Some(key) = map
            .keys()
            .find(|key| *key != "_meta" && Some(key.as_str()) != tag && !known.contains(key))
        {
            return Err(format!("{at}: the key {key:?} is not in the schema"));
        }

        for (key, ty) in spec {
            match map.get(&name(key)) {
                Some(value) => self.check(ty, value, &format!("{at}.{}", name(key)))?,
                None if !key.ends_with('?') => return Err(format!("{at}: {key:?} is missing")),
                None => {}
            }
        }

        Ok(())
    }
}

/// The state of one conversation, seen from the client.
pub struct Checker {
    schema: Schema,
    /// Requests made and not yet answered, by id.
    pending: HashMap<u64, String>,
    /// The session whose prompt is running: updates are allowed only then.
    turn: Option<String>,
    shown: HashSet<String>,
}

impl Checker {
    pub fn new() -> Checker {
        Checker {
            schema: Schema::load(),
            pending: HashMap::new(),
            turn: None,
            shown: HashSet::new(),
        }
    }

    /// The client made a request.
    pub fn asked(&mut self, id: u64, method: &str) {
        self.pending.insert(id, method.to_owned());
    }

    /// The client sent a prompt for `session`.
    pub fn prompted(&mut self, session: &str) {
        self.turn = Some(session.to_owned());
    }

    /// The frame is one the schema and the conversation allow, or why not.
    pub fn accept(&mut self, frame: &Value) -> Result<(), String> {
        let map = frame.as_object().ok_or("a frame is not an object")?;
        let envelope = |allowed: &[&str]| {
            let version = map.get("jsonrpc") == Some(&json!("2.0"));

            (version && map.keys().all(|key| allowed.contains(&key.as_str())))
                .then_some(())
                .ok_or("the envelope is not JSON-RPC 2.0".to_owned())
        };

        match (map.get("method").and_then(Value::as_str), map.get("id")) {
            (Some(method), Some(id)) => {
                envelope(&["jsonrpc", "id", "method", "params"])?;

                if method != "session/request_permission" || !(id.is_u64() || id.is_string()) {
                    return Err(format!(
                        "the agent made a request it may not: {method} (id {id})"
                    ));
                }

                self.accept_permission(method, &map["params"])
            }
            (Some(method), None) => {
                envelope(&["jsonrpc", "method", "params"])?;

                if method != "session/update" {
                    return Err(format!(
                        "the agent sent a notification it may not: {method}"
                    ));
                }

                self.accept_update(&map["params"])
            }
            (None, Some(id)) => {
                envelope(&["jsonrpc", "id", "result", "error"])?;
                self.accept_answer(id, map.get("result"), map.get("error"))
            }
            (None, None) => {
                Err("a frame is neither a request, a notification nor an answer".into())
            }
        }
    }

    fn accept_permission(&mut self, method: &str, params: &Value) -> Result<(), String> {
        self.schema
            .check(&self.schema.0["params"][method], params, "params")?;

        let call = params["toolCall"]["toolCallId"]
            .as_str()
            .unwrap_or_default();
        let kinds: Vec<&str> = params["options"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|o| o["kind"].as_str())
            .collect();

        if self.turn.as_deref() != params["sessionId"].as_str() {
            return Err("a permission request outside a turn".into());
        }

        if !self.shown.contains(call) {
            return Err(format!(
                "a permission request for the tool call {call:?}, which was never shown"
            ));
        }

        if !["allow", "reject"]
            .iter()
            .all(|side| kinds.iter().any(|kind| kind.starts_with(side)))
        {
            return Err(format!(
                "the options have no allow and no reject: {kinds:?}"
            ));
        }

        Ok(())
    }

    fn accept_update(&mut self, params: &Value) -> Result<(), String> {
        self.schema
            .check(&self.schema.0["params"]["session/update"], params, "params")?;

        let update = &params["update"];
        let call = update["toolCallId"].as_str().unwrap_or_default().to_owned();

        if self.turn.as_deref() != params["sessionId"].as_str() {
            return Err("an update outside the turn of its session".into());
        }

        match update["sessionUpdate"].as_str() {
            Some("tool_call") => {
                self.shown.insert(call);
            }
            Some("tool_call_update") if !self.shown.contains(&call) => {
                return Err("an update of a tool call that was never shown".into())
            }
            _ => {}
        }

        Ok(())
    }

    fn accept_answer(
        &mut self,
        id: &Value,
        result: Option<&Value>,
        error: Option<&Value>,
    ) -> Result<(), String> {
        let method = id
            .as_u64()
            .and_then(|id| self.pending.remove(&id))
            .ok_or(format!("an answer to {id}, nobody asked"))?;

        if method == "session/prompt" {
            self.turn = None;
        }

        match (result, error) {
            (Some(result), None) => match self.schema.0["results"].get(&method) {
                Some(ty) => self
                    .schema
                    .check(ty, result, &format!("result of {method}")),
                None => Ok(()),
            },
            (None, Some(error)) => self.schema.check(&self.schema.0["error"], error, "error"),
            _ => Err("an answer has both a result and an error, or neither".into()),
        }
    }
}
