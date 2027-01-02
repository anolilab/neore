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

        // Arm `s10`: an instruction file that changed since the context was made is read again (nothing happens without it).
        self.refresh_instructions(session_id);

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
            guard: self.cfg.loop_guard.then(|| LoopGuard::new(cfg!(windows))),
            steers: Vec::new(),
            steer_chars: 0,
            repairs: HashMap::new(),
        };

        let prompt = text.join("\n");
        let session = self
            .sessions
            .get_mut(session_id)
            .expect("the session was just found");
        // A loaded session whose turn was cut off goes on with it: the words join the last message.
        let join = std::mem::take(&mut session.join_next_prompt);
        let carried = session.turn_start;
        let at = saved::add_prompt(&mut session.history, &prompt, join);

        // Words that go on a turn a load found cut off belong to that turn, which began earlier; any other prompt opens one.
        session.turn_start = if join { carried.min(at) } else { at };

        self.save(session_id, Record::Prompt { text: prompt });

        let end = self.run_turn(&mut turn);

        // A provider that refused the text of a request refuses it every time it is sent, so the turn that held it (the
        // prompt, or what a tool brought back) leaves the conversation, or every later prompt would be refused too: the
        // whole turn, from its opening prompt, so no call is left without its result. A load does the same for a turn whose
        // record ends `blocked`.
        if matches!(
            &end,
            End::Failed {
                code: "blocked",
                ..
            }
        ) {
            self.session(&turn).leave_turn();
        }

        // The pipe closed: nothing can be answered, and the turn has no `End` in the record, which is how a load knows it was
        // cut off.
        if matches!(end, End::Closed) {
            return self.close_turn(&mut turn);
        }

        // Whatever ended the turn, what it still shows as running is closed first, so the transcript is not left open.
        for open in std::mem::take(&mut turn.open) {
            self.tool_update(&mut turn, &open, ToolStatus::Failed, None);
        }

        self.save(
            session_id,
            Record::End {
                why: end.why().to_owned(),
            },
        );

        // Steers the turn never applied are answered before the prompt's own answer (the one writer), so the sender takes the
        // words back; with the arm off there are none.
        self.return_steers(&mut turn, &end);

        match end {
            End::Closed => unreachable!("handled above"),
            End::Done(reason) => self
                .out
                .send(json!({ "id": id, "result": { "stopReason": reason } })),
            End::Cancelled => self
                .out
                .send(json!({ "id": id, "result": { "stopReason": "cancelled" } })),
            // Whoever shows the turn words this reason itself, so the transcript does not say it a second time.
            End::Cap => self
                .out
                .send(json!({ "id": id, "result": { "stopReason": "max_turn_requests" } })),
            // The loop guard (an arm of the eval) ends a turn on the same path, with its own words and the reason `loop`.
            // Every call of the turn has its result by now, and nothing is running (the guard looks between calls).
            End::Loop => self.turn_failed(
                session_id,
                &id,
                "loop",
                "a turn was stopped for repeating the same failing step",
                loop_guard::STOP_MESSAGE,
            ),
            // An error answer would end the whole session on the host (and the conversation with it), so the reason is
            // told in the transcript and on standard error, and the turn ends as any other: the person can ask again.
            // The host is told in `_meta`, so it does not record the turn as one that finished (`TURN_FAILED_META` in the
            // desktop's session code).
            End::Failed { code, message } => self.turn_failed(
                session_id,
                &id,
                code,
                &message,
                &format!("\n\nThe model could not answer: {message}"),
            ),
        }
    }

    /// The answer of a turn that ended without its answer: `log` on standard error, `said` in the transcript, and the reason in
    /// `_meta`, so the host does not record the turn as one that finished and the session stays open.
    fn turn_failed(&mut self, session_id: &str, id: &Value, code: &str, log: &str, said: &str) {
        eprintln!("neore-host agent: {log}");
        self.chunk(session_id, "agent_message_chunk", said);
        self.out.send(json!({
            "id": id,
            "result": { "stopReason": "end_turn", "_meta": { "neore/turnFailed": { "reason": code } } },
        }));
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
                        raw: call.raw.clone(),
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

            let reply = Message {
                role: Role::Assistant,
                blocks,
            };

            // Written before the calls run: a call that is recorded and has no result is how a crash in it is told.
            self.save(
                &turn.session.clone(),
                Record::Reply {
                    message: reply.clone(),
                },
            );
            self.session(turn).history.push(reply);

            if prepared.is_empty() {
                // A steer that waits when the last, tool-free reply is in goes on with the turn: one more call, inside the cap. The next reply
                // is told apart from this one by a blank line, as any text the agent adds after a reply is; only the shown text gets it, so
                // the record and the history the model is sent stay what they were.
                if self.apply_steers(turn) {
                    let session = turn.session.clone();

                    self.chunk(&session, "agent_message_chunk", "\n\n");

                    continue;
                }

                return End::Done(if cut_off { "max_tokens" } else { "end_turn" });
            }

            let (results, end) = self.run_tools(turn, prepared);

            self.session(turn).history.push(Message {
                role: Role::User,
                blocks: results,
            });
            self.attach_handles(&turn.session.clone());

            if let Some(end) = end {
                return end;
            }

            // The safe point: every call has its result and nothing runs. Before the next request, so the context is sized with it.
            self.apply_steers(turn);
        }
    }

    /// Counts what a call that ended cost, saves the new total (before it is reported, so a load never reports less), and
    /// reports it with the context the call used.
    pub(super) fn usage(&mut self, turn: &Turn, completion: &Completion) {
        let usage = completion.usage;
        let size = self.window(turn);
        let (fallback_price, named_cache_price) = (self.cfg.price, self.cfg.cache_price);
        let session = self.session(turn);
        let entry = session
            .models
            .iter()
            .find(|entry| entry.value == session.model);
        let price = entry.and_then(|entry| entry.price).or(fallback_price);
        // A cache price the starter named goes before the list's.
        let cache_price = named_cache_price
            .map(|(read, write)| CachePrice {
                read: Some(read),
                write: Some(write),
            })
            .or(entry.map(|entry| entry.cache_price))
            .unwrap_or_default();
        let charge = cost::charge(&usage, price, cache_price);

        if let Some(charge) = charge {
            session.cost.add(charge.dollars);
        }

        let total = session.cost;

        self.save(&turn.session.clone(), Record::Cost { spent: total.spent });

        let used = usage.input + usage.output;

        if used == 0 {
            return;
        }

        let mut update = json!({
            "sessionUpdate": "usage_update",
            "used": used,
            "size": size,
        });

        // A cost is reported only where this call's is known, and only while every earlier one was counted: the host keeps the
        // cost it has when an update names none, and a part of the session's cost must not replace it.
        if let Some(charge) = charge {
            if !total.whole {
                update["_meta"] = json!({
                    "neore/costUnknown": "earlier calls of this session were saved without their cost",
                });
            } else {
                update["cost"] = json!({ "amount": total.dollars(), "currency": "USD" });

                if charge.approximate {
                    update["_meta"] = json!({
                        "neore/cacheTokens": { "read": usage.cache_read, "creation": usage.cache_creation },
                        "neore/costApproximate": "cached tokens with no price of their own are priced at the input rate",
                    });
                }
            }
        }

        self.update(&turn.session.clone(), update);
    }
}
