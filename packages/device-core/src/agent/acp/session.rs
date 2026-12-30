//! The session surface of ACP: the handshake, the model catalogue and the options of a session.

use super::*;

pub(super) const MAX_MODELS: usize = 100;

pub(super) const MODES: [(&str, &str); 2] = [
    ("default", "Default"),
    ("plan", "Plan: describe changes, make none"),
];

#[derive(Clone)]
pub(super) struct ModelEntry {
    pub(super) value: String,
    pub(super) name: String,
    pub(super) context: Option<u64>,
    pub(super) price: Option<(f64, f64)>,
    /// What the provider's prompt cache charges, from the list `price` came from.
    pub(super) cache_price: CachePrice,
}

pub(super) struct Session {
    pub(super) model: String,
    pub(super) effort: Effort,
    pub(super) mode: String,
    pub(super) cwd: String,
    /// The folder's own part of the system prompt (project instructions), read once when the session opened.
    pub(super) context: String,
    /// Arm `s10`: how the instruction files looked when `context` was made (`None` without the arm), and the line that says
    /// they changed since the session opened (empty until they do). See `refresh.rs`.
    pub(super) instruction_stamp: Option<Vec<(String, String)>>,
    pub(super) instruction_note: String,
    pub(super) history: Vec<Message>,
    pub(super) models: Arc<Vec<ModelEntry>>,
    /// The agent's own tools and those of the person's MCP servers this session was opened with (`connected.rs`).
    pub(super) tools: Tools,
    pub(super) cost: Tally,
    /// What the arm `s3a` folded and when it gave up (empty without the arm).
    pub(super) fold: FoldState,
    /// Whether this session is being saved (see `saved.rs`).
    pub(super) saving: Saving,
    /// A loaded session whose last message is the person's: the next prompt is added to it instead of following it.
    pub(super) join_next_prompt: bool,
    /// The message that holds the opening prompt of the turn that is open (or that last ran): a turn the provider refuses goes
    /// back to here, whether it began in this process or in the one a load picked up (`leave_turn`). A compaction moves it with
    /// the messages it replaces (`fold::turn_start_after`).
    pub(super) turn_start: usize,
}

impl Session {
    /// A session with nothing in it yet: the first model, the default effort and mode, no history.
    pub(super) fn new(
        cwd: &str,
        context: String,
        models: Arc<Vec<ModelEntry>>,
        tools: Tools,
        saving: Saving,
    ) -> Session {
        Session {
            model: models[0].value.clone(),
            effort: Effort::Default,
            mode: MODES[0].0.to_owned(),
            cwd: cwd.to_owned(),
            context,
            instruction_stamp: None,
            instruction_note: String::new(),
            history: Vec::new(),
            models,
            tools,
            cost: Tally::default(),
            fold: FoldState::default(),
            saving,
            join_next_prompt: false,
            turn_start: 0,
        }
    }

    /// Takes the open turn out of the conversation: the history goes back to what it was before the turn began, and what the
    /// fold remembered about the rest goes too. The one rule of a live turn and of a record (`saved.rs`, an `End` that says
    /// `blocked`), so what the model is sent and what a load derives are the same.
    pub(super) fn leave_turn(&mut self) {
        self.history.truncate(self.turn_start);
        self.fold.forget_from(self.history.len());
    }
}

/// What the closing check (arm `s7`) adds to the system prompt: general, naming no task and no test. Left out in plan mode,
/// where nothing is changed or run.
pub(super) const CLOSING_CHECK: &str = " Before you finish, read the task again and check each rule it states and each edge case it names. \
     Where the task does not say how something is worded or named (an error message, a name, a format), use the conventional wording \
     of the language's standard library or of the well-known version of the problem. If the project has its own build or test \
     command, run it and read what it prints.";

pub(super) fn system_prompt(cwd: &str, mode: &str, closing_check: bool) -> String {
    let mut text = format!(
        "You are Neore, a coding agent working in the folder {cwd}. Answer briefly and say what you did. \
         Never reveal API keys or other secrets."
    );

    if mode == "plan" {
        text.push_str(
            " You are in plan mode: describe the changes you would make and do not make any.",
        );
    } else if closing_check {
        text.push_str(CLOSING_CHECK);
    }

    text
}

impl Agent {
    pub(super) fn initialize(&mut self, id: Value) {
        let mut result = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "agentCapabilities": {
                // Only an agent that was given a folder for saved sessions can load one.
                "loadSession": self.cfg.sessions.is_some(),
                "promptCapabilities": { "image": false, "audio": false, "embeddedContext": false },
                "mcpCapabilities": { "http": false, "sse": false },
            },
            "agentInfo": { "name": "neore", "title": "Neore", "version": env!("CARGO_PKG_VERSION") },
            "authMethods": [],
        });

        let mut meta = serde_json::Map::new();

        // Where the tools are confined (Windows), the desktop shows whether the confinement is on in its "check version" notice.
        if let Some(confinement) = &self.cfg.confinement {
            meta.insert("neore/confinement".into(), json!(confinement));
        }

        // The person can list and stop the background processes (`neore/processes`, `neore/stopProcess`): said only while a tool
        // keeps some, so a start without the arm answers exactly as before.
        if self.controls_processes() {
            meta.insert("neore/processes".into(), json!(true));
        }

        // The person can add words to a running turn (`neore/steer`, the `s11` arm): said only with the arm on.
        if self.cfg.steering {
            meta.insert("neore/steer".into(), json!(true));
        }

        if !meta.is_empty() {
            result["_meta"] = Value::Object(meta);
        }

        self.out.send(json!({ "id": id, "result": result }));
    }

    /// The models of every provider that is set up: its own list, and the typed id.
    pub(super) fn models(&mut self) -> Result<Arc<Vec<ModelEntry>>, (i64, String)> {
        if let Some(models) = &self.models {
            return Ok(Arc::clone(models));
        }

        if self.cfg.providers.is_empty() {
            return Err((
                -32000,
                format!("authentication required: {}", self.cfg.setup_hint),
            ));
        }

        let (tx, rx) = mpsc::channel();

        for provider in &self.cfg.providers {
            let (provider, tx) = (Arc::clone(provider), tx.clone());

            thread::spawn(move || {
                crate::thread_hardening::this_thread();
                let list = catch_unwind(AssertUnwindSafe(|| provider.list_models()))
                    .unwrap_or(Err("failed".into()));

                let _ = tx.send((provider.name(), list));
            });
        }

        drop(tx);

        let deadline = Instant::now() + self.cfg.list_timeout;
        let mut found: HashMap<&'static str, Vec<ModelInfo>> = HashMap::new();

        while let Ok((name, list)) =
            rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            match list {
                Ok(list) => {
                    found.insert(name, list);
                }
                // The list is a convenience: a provider that has none, or is slow, still takes a typed model id.
                Err(reason) => eprintln!("neore-host agent: no model list from {name} ({reason})"),
            }
        }

        // The providers whose list arrived: a saved session whose model is in none of them keeps it only when its provider's did not.
        self.listed = found.keys().copied().collect();

        let mut entries = Vec::new();

        for provider in &self.cfg.providers {
            for info in found.remove(provider.name()).unwrap_or_default() {
                entries.push(ModelEntry {
                    value: format!("{}:{}", provider.name(), info.id),
                    name: info.name,
                    context: info.context,
                    price: info.price,
                    cache_price: info.cache_price,
                });
            }
        }

        entries.truncate(MAX_MODELS);

        if let Some(typed) = self.cfg.typed_model.clone() {
            // A model id may hold a colon of its own (`llama3:8b`): the part before the first one names a provider only
            // when a provider of that name is set up.
            let named = typed
                .split_once(':')
                .is_some_and(|(prefix, _)| self.cfg.providers.iter().any(|p| p.name() == prefix));
            let value = match (named, self.cfg.providers.as_slice()) {
                (true, _) => typed,
                (false, [only]) => format!("{}:{typed}", only.name()),
                (false, _) => {
                    let names: Vec<String> = self
                        .cfg
                        .providers
                        .iter()
                        .map(|provider| format!("{}:", provider.name()))
                        .collect();

                    return Err((
                        -32603,
                        format!(
                            "the typed model id must start with its provider's name ({})",
                            names.join(" or ")
                        ),
                    ));
                }
            };

            // The typed id leads, so it is the one a new session starts with. Without the arm it replaces its list entry as it
            // always did; with it, what the provider's list said of the model stays (its window, and its price unless the
            // starter named one: the route's price is the price that ran).
            let listed = entries
                .iter()
                .position(|entry| entry.value == value)
                .map(|at| entries.remove(at))
                .filter(|_| self.cfg.context_policy.is_some());

            let priced = listed
                .as_ref()
                .filter(|entry| entry.price.is_some() && self.cfg.price.is_none());

            entries.insert(
                0,
                ModelEntry {
                    name: value.clone(),
                    value,
                    context: listed.as_ref().and_then(|entry| entry.context),
                    price: priced.and_then(|entry| entry.price),
                    cache_price: priced.map(|entry| entry.cache_price).unwrap_or_default(),
                },
            );
        }

        // Arm `s3a` fills what is still missing from the catalog, after the provider's list and what the starter named: the
        // window unless `NEORE_AGENT_CONTEXT` was set, and the price (with its cache price) unless `NEORE_AGENT_PRICE` was.
        if self.cfg.context_policy.is_some() {
            for entry in &mut entries {
                let model = entry
                    .value
                    .split_once(':')
                    .map_or(&*entry.value, |(_, id)| id);

                if let Some(known) = self.cfg.catalog.find(model) {
                    if !self.cfg.default_context_named {
                        entry.context = entry.context.or(Some(known.context));
                    }

                    if entry.price.is_none() && self.cfg.price.is_none() && known.price.is_some() {
                        entry.price = known.price;
                        entry.cache_price = known.cache_price;
                    }
                }
            }
        }

        if entries.is_empty() {
            return Err((
                -32603,
                format!(
                    "no model is available: the provider gave no list; {}",
                    self.cfg.model_hint
                ),
            ));
        }

        let models = Arc::new(entries);

        self.models = Some(Arc::clone(&models));

        Ok(models)
    }

    pub(super) fn options(&self, session: &Session) -> Value {
        let list = |values: Vec<(String, String)>| -> Vec<Value> {
            values
                .into_iter()
                .map(|(value, name)| json!({ "value": value, "name": name }))
                .collect()
        };

        let mut options = vec![json!({
            "id": "model", "name": "Model", "category": "model", "type": "select",
            "currentValue": session.model,
            "options": list(session.models.iter().map(|m| (m.value.clone(), m.name.clone())).collect()),
        })];

        // Only for a model whose provider takes it: the picker must not offer what the provider would ignore.
        if self.offers_effort(&session.model) {
            options.push(json!({
                "id": "effort", "name": "Reasoning effort", "category": "thought_level", "type": "select",
                "currentValue": session.effort.id(),
                "options": list(Effort::ALL.iter().map(|e| (e.id().to_owned(), e.id().to_owned())).collect()),
            }));
        }

        options.push(json!({
            "id": "mode", "name": "Mode", "category": "mode", "type": "select",
            "currentValue": session.mode,
            "options": list(MODES.iter().map(|(id, name)| ((*id).to_owned(), (*name).to_owned())).collect()),
        }));

        Value::Array(options)
    }

    /// Whether the provider of `model` (`provider:id`) takes a reasoning effort.
    fn offers_effort(&self, model: &str) -> bool {
        let name = model.split_once(':').map_or("", |(name, _)| name);

        self.cfg
            .providers
            .iter()
            .find(|provider| provider.name() == name)
            .is_none_or(|provider| provider.has_effort())
    }

    pub(super) fn new_session(&mut self, id: Value, params: &Value) {
        let Some(cwd) = params
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|cwd| !cwd.is_empty())
        else {
            return self.out.send(error_frame(id, -32602, "cwd is required"));
        };

        if let Some(admit) = &self.cfg.admit_cwd {
            if let Err(reason) = admit(cwd) {
                return self.out.send(error_frame(id, -32602, &reason));
            }
        }

        let models = match self.models() {
            Ok(models) => models,
            Err((code, message)) => return self.out.send(error_frame(id, code, &message)),
        };

        self.next_session += 1;

        // With a folder for saved sessions the id names the session's file, so it is one that no other run makes.
        let session_id = if self.cfg.sessions.is_some() {
            crate::agent_sessions::new_session_id()
        } else {
            format!("neore-{}-{:x}", self.next_session, std::process::id())
        };
        let saving = if self.cfg.sessions.is_some() {
            Saving::Waiting
        } else {
            Saving::Off
        };
        // The stamp is taken before the files are read, so a file written in between counts as changed at the next turn.
        let stamp = self.instruction_stamp(cwd);
        let mut session = Session::new(
            cwd,
            self.session_context(cwd),
            models,
            self.session_tools(params),
            saving,
        );

        session.instruction_stamp = stamp;

        let mut result = self.session_result(&session);

        result["sessionId"] = json!(session_id);

        self.sessions.insert(session_id, session);
        self.out.send(json!({ "id": id, "result": result }));
    }

    /// The tools of a session: the agent's own first, then those of the servers `params` names.
    pub(super) fn session_tools(&self, params: &Value) -> Tools {
        let mut tools = self.cfg.tools.clone();

        tools.extend(connected::tools_of(params, &self.cfg.tools));

        tools
    }

    /// What a session is told besides the agent's own prompt, from the folder it opens in.
    pub(super) fn session_context(&self, cwd: &str) -> String {
        self.cfg
            .context
            .as_ref()
            .map(|context| context(cwd))
            .unwrap_or_default()
    }

    /// What `session/new` and `session/load` answer with besides what is theirs: the options and the modes.
    pub(super) fn session_result(&self, session: &Session) -> Value {
        json!({
            "configOptions": self.options(session),
            "modes": {
                "currentModeId": session.mode,
                "availableModes": MODES.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect::<Vec<_>>(),
            },
        })
    }

    pub(super) fn set_mode(&mut self, id: Value, params: &Value) {
        let mode = params.get("modeId").and_then(Value::as_str).unwrap_or("");
        let session = params
            .get("sessionId")
            .and_then(Value::as_str)
            .and_then(|sid| self.sessions.get_mut(sid));

        match session {
            Some(session) if MODES.iter().any(|(known, _)| *known == mode) => {
                session.mode = mode.to_owned();

                let sid = params["sessionId"].as_str().unwrap_or("").to_owned();

                self.save_config(&sid);
                self.out.send(json!({ "id": id, "result": {} }));
            }
            _ => self
                .out
                .send(error_frame(id, -32602, "unknown session or mode")),
        }
    }

    pub(super) fn set_option(&mut self, id: Value, params: &Value) {
        let text = |key: &str| {
            params
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned()
        };
        let (config, value) = (text("configId"), text("value"));
        let effort_offered = params
            .get("sessionId")
            .and_then(Value::as_str)
            .and_then(|sid| self.sessions.get(sid))
            .is_some_and(|session| self.offers_effort(&session.model));
        let Some(session) = params
            .get("sessionId")
            .and_then(Value::as_str)
            .and_then(|sid| self.sessions.get_mut(sid))
        else {
            return self.out.send(error_frame(id, -32602, "unknown session"));
        };
        let accepted = match config.as_str() {
            "model" if session.models.iter().any(|model| model.value == value) => {
                session.model = value;

                true
            }
            "effort" if effort_offered => Effort::parse(&value)
                .map(|effort| session.effort = effort)
                .is_some(),
            "mode" if MODES.iter().any(|(known, _)| *known == value) => {
                session.mode = value;

                true
            }
            _ => false,
        };

        if !accepted {
            return self.out.send(error_frame(
                id,
                -32602,
                "that option or value is not offered",
            ));
        }

        let sid = params["sessionId"].as_str().unwrap_or("").to_owned();

        self.save_config(&sid);

        let options = self.options(&self.sessions[&sid]);

        self.out
            .send(json!({ "id": id, "result": { "configOptions": options } }));
    }

    /// The context size in tokens of the session's model, as the usage update reports it.
    pub(super) fn window(&mut self, turn: &Turn) -> usize {
        let default = self.cfg.default_context;

        // A window the starter named is the window of the model it runs, whatever the provider's list says of that model: a
        // model with a long-context mode lists 1,000,000, and every threshold of arm `s3a` is a share of this figure.
        if self.cfg.default_context_named {
            return default as usize;
        }

        let session = self.session(turn);

        session
            .models
            .iter()
            .find(|entry| entry.value == session.model)
            .and_then(|entry| entry.context)
            .unwrap_or(default) as usize
    }

    pub(super) fn session(&mut self, turn: &Turn) -> &mut Session {
        self.sessions
            .get_mut(&turn.session)
            .expect("a turn's session exists as long as the turn")
    }
}

#[cfg(test)]
mod prompt_tests {
    use super::*;

    const BASE: &str = "You are Neore, a coding agent working in the folder /work. Answer briefly and say what you did. Never reveal API keys or other secrets.";

    #[test]
    fn the_prompt_is_the_old_text_unless_the_closing_check_is_on() {
        assert_eq!(system_prompt("/work", "default", false), BASE);
        assert_eq!(
            system_prompt("/work", "plan", false),
            format!("{BASE} You are in plan mode: describe the changes you would make and do not make any.")
        );
    }

    #[test]
    fn the_closing_check_adds_one_paragraph_and_not_in_plan_mode() {
        assert_eq!(
            system_prompt("/work", "default", true),
            format!("{BASE}{CLOSING_CHECK}")
        );
        assert_eq!(
            system_prompt("/work", "plan", true),
            system_prompt("/work", "plan", false)
        );
        assert!(!CLOSING_CHECK.contains('\n') && CLOSING_CHECK.starts_with(' '));
    }
}
