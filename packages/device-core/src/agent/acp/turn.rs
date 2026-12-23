//! A prompt, and the loop of the turn it starts.

use super::*;

/// How long a tool that is running may take to stop once the agent's input has ended.
const TOOL_STOP_WAIT: Duration = Duration::from_secs(5);

/// The arguments of a call as an object. A call cut off by the output limit is never repaired (a repair would run a
/// call the model did not finish writing); any other slip is repaired once.
pub(super) fn arguments(raw: &str, cut_off: bool) -> Result<Value, String> {
    let object = |value: Value| value.is_object().then_some(value);

    if let Some(value) = serde_json::from_str(raw).ok().and_then(object) {
        return Ok(value);
    }

    if cut_off {
        return Err("this call was cut off by the output limit and was never run; retry with smaller arguments (write large content in parts)".into());
    }

    tools::repair_json(raw)
        .and_then(object)
        .ok_or_else(|| "the arguments of this call were not valid JSON, so it was not run; send them again as one JSON object".into())
}

impl Agent {
    pub(super) fn prompt(&mut self, id: Value, params: &Value) {
        let Some(session_id) = params
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|sid| self.sessions.contains_key(*sid))
        else {
            return self.out.send(error_frame(id, -32602, "unknown session"));
        };
        crate::thread_hardening::all_threads();
        let text: Vec<&str> = params
            .get("prompt")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|block| block.get("text").and_then(Value::as_str))
            .collect();

        if text.is_empty() {
            return self
                .out
                .send(error_frame(id, -32602, "the prompt has no text"));
        }

        let mut turn = Turn {
            session: session_id.to_owned(),
            cancelled: false,
            calls: 0,
            shrink: 0,
            call: 0,
            tools: HashSet::new(),
            done: Vec::new(),
            cancel: Arc::new(AtomicBool::new(false)),
            answers: HashMap::new(),
            open: Vec::new(),
        };

        let history = &mut self
            .sessions
            .get_mut(session_id)
            .expect("the session was just found")
            .history;
        let before = history.len();

        history.push(Message {
            role: Role::User,
            blocks: vec![Block::Text(text.join("\n"))],
        });

        let end = self.run_turn(&mut turn);

        // A provider that refused the text of a request refuses it every time it is sent, so the turn that held it (the
        // prompt, or what a tool brought back) leaves the conversation, or every later prompt would be refused too.
        if matches!(
            &end,
            End::Failed {
                code: "blocked",
                ..
            }
        ) {
            self.session(&turn).history.truncate(before);
        }

        if matches!(end, End::Closed) {
            self.close_turn(&mut turn);
        }

        // Whatever ended the turn, what it still shows as running is closed first, so the transcript is not left open.
        if !matches!(end, End::Closed) {
            for open in std::mem::take(&mut turn.open) {
                self.tool_update(&mut turn, &open, ToolStatus::Failed, None);
            }
        }

        match end {
            End::Closed => {}
            End::Done(reason) => self
                .out
                .send(json!({ "id": id, "result": { "stopReason": reason } })),
            End::Cancelled => self
                .out
                .send(json!({ "id": id, "result": { "stopReason": "cancelled" } })),
            End::Cap => {
                let message = format!(
                    "\n\nI stopped here: this prompt used its limit of {} model calls. Say \"continue\" and I will go on.",
                    self.cfg.step_cap
                );

                self.chunk(session_id, "agent_message_chunk", &message);
                self.out
                    .send(json!({ "id": id, "result": { "stopReason": "max_turn_requests" } }));
            }
            // An error answer would end the whole session on the host (and the conversation with it), so the reason is
            // told in the transcript and on standard error, and the turn ends as any other: the person can ask again.
            // The host is told in `_meta`, so it does not record the turn as one that finished (`TURN_FAILED_META` in the
            // desktop's session code).
            End::Failed { code, message } => {
                eprintln!("neore-host agent: {message}");
                self.chunk(
                    session_id,
                    "agent_message_chunk",
                    &format!("\n\nThe model could not answer: {message}"),
                );
                self.out.send(json!({
                    "id": id,
                    "result": { "stopReason": "end_turn", "_meta": { "neore/turnFailed": { "reason": code } } },
                }));
            }
        }
    }

    /// The input or the output ended in the middle of a turn: what the turn started is ended as a cancel ends it, and a
    /// tool that is running is given a moment to stop before the agent does.
    fn close_turn(&mut self, turn: &mut Turn) {
        self.cancel(turn);

        let until = Instant::now() + TOOL_STOP_WAIT;

        while !turn.tools.is_empty() {
            match self
                .rx
                .recv_timeout(until.saturating_duration_since(Instant::now()))
            {
                Ok(Ev::Tool(run, _)) => {
                    turn.tools.remove(&run);
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
    }

    pub(super) fn run_turn(&mut self, turn: &mut Turn) -> End {
        loop {
            let completion = match self.model_step(turn) {
                Ok(completion) => completion,
                Err(end) => return end,
            };

            self.usage(turn, &completion);

            let cut_off = completion.stop == Stop::Length;
            let prepared: Vec<Call> = completion
                .tool_calls
                .iter()
                .enumerate()
                .map(|(position, call)| {
                    let last = position + 1 == completion.tool_calls.len();

                    Call {
                        id: call.id.clone(),
                        name: call.name.clone(),
                        input: arguments(&call.raw, cut_off && last),
                    }
                })
                .collect();
            // The reasoning leads the message, as it was sent: it goes back unchanged beside a tool call.
            let mut blocks = completion.thinking.clone();

            if !completion.text.trim().is_empty() {
                blocks.push(Block::Text(completion.text.clone()));
            }

            for call in &prepared {
                blocks.push(Block::ToolUse {
                    id: call.id.clone(),
                    name: call.name.clone(),
                    input: call.input.clone().unwrap_or_else(|_| json!({})),
                });
            }

            self.session(turn).history.push(Message {
                role: Role::Assistant,
                blocks,
            });

            if prepared.is_empty() {
                return End::Done(if cut_off { "max_tokens" } else { "end_turn" });
            }

            let (results, end) = self.run_tools(turn, prepared);

            self.session(turn).history.push(Message {
                role: Role::User,
                blocks: results,
            });

            if let Some(end) = end {
                return end;
            }
        }
    }

    pub(super) fn usage(&mut self, turn: &Turn, completion: &Completion) {
        let (input, output) = (completion.usage.input, completion.usage.output);

        if input + output == 0 {
            return;
        }

        let default_context = self.cfg.default_context;
        let fallback_price = self.cfg.price;
        let session = self.session(turn);
        let entry = session
            .models
            .iter()
            .find(|entry| entry.value == session.model)
            .cloned();
        let price = entry
            .as_ref()
            .and_then(|entry| entry.price)
            .or(fallback_price);
        let mut update = json!({
            "sessionUpdate": "usage_update",
            "used": input + output,
            "size": entry.and_then(|entry| entry.context).unwrap_or(default_context),
        });

        // A cost is reported only where a price is known.
        if let Some((per_input, per_output)) = price {
            session.cost += input as f64 * per_input + output as f64 * per_output;
            update["cost"] = json!({ "amount": session.cost, "currency": "USD" });
        }

        self.update(&turn.session.clone(), update);
    }
}
