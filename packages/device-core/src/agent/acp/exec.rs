//! The tools of a reply: permission, the run on a thread of its own, and the result that goes back to the model.

use super::*;

use crate::acp_permission::{ALLOW_ONCE, REJECT_ONCE};
use crate::agent::tools::PREVIEW_DROPPED;

/// The most details a request may carry for the person to be shown all of them. The permission window keeps 16 KiB of what the
/// desktop sends (`acp_permission.rs`, `MAX_DETAILS`), less a margin for how the two sides spell JSON; the desktop sends the
/// request's content, kind, locations, raw input and title (`permission.ts#describePermission`).
const DETAILS_SHOWN_BYTES: usize = 15 * 1024;

/// How long the details of a request are, as the desktop builds them from it.
fn details_len(call: &Value) -> usize {
    let keep = |key: &str| call.get(key).cloned().unwrap_or(Value::Null);

    serde_json::to_string_pretty(&json!({
        "content": keep("content"),
        "kind": keep("kind"),
        "locations": keep("locations"),
        "rawInput": keep("rawInput"),
        "title": keep("title"),
    }))
    .map_or(usize::MAX, |text| text.len())
}

/// The ids of the two options a request offers; the host answers with one of them.
const ALLOW_ID: &str = "allow";
const REJECT_ID: &str = "reject";

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Allow,
    Reject,
    Cancelled,
}

/// What the person answered. Only a selection of the one allow option is approval: a refusal, a cancel, another option's
/// id, an error and a malformed answer are all a refusal.
pub fn read_outcome(response: &Value, allow_id: &str) -> Outcome {
    let outcome = response.pointer("/result/outcome");
    let named = |key: &str| {
        outcome
            .and_then(|outcome| outcome.get(key))
            .and_then(Value::as_str)
    };

    match named("outcome") {
        Some("selected") if named("optionId") == Some(allow_id) => Outcome::Allow,
        Some("cancelled") => Outcome::Cancelled,
        _ => Outcome::Reject,
    }
}

/// The names of the offered tools, for an answer that tells the model what it may call.
fn tool_names(tools: &Tools) -> String {
    tools
        .iter()
        .map(|tool| tool.spec().name)
        .collect::<Vec<_>>()
        .join(", ")
}

/// What a call named, once the tool is found and the arguments read.
pub(super) enum Lookup {
    /// There is nothing to run: the call's answer.
    Answer(Answer),
    Call(Arc<dyn Tool>, Value),
}

/// What a call comes to once the person has been asked.
pub(super) enum Begun {
    Answer(Answer),
    /// Approved (or nothing to ask): run it in this context, which carries what the person said yes to.
    Run(Ctx),
}

/// How a call ends, for [`Agent::settle_call`].
pub(super) enum Fate {
    /// The call ran, or was answered without running: its answer, which the loop guard looks at.
    Answered(Answer),
    /// The call did not end, and this is what the model is told. A pipe that closed (`closed`) ended the process, so the record
    /// gets no result: a load tells the model the call was not run, or that its outcome is not known. A cancel is an answer.
    Cut { text: &'static str, closed: bool },
}

impl Agent {
    /// The one place a call's result is made final: the loop guard looks at an answer (in the order the calls are settled),
    /// and the text the model reads is the text that is written to the record, unless the pipe closed on a call that never
    /// ended. `looped` says whether the guard has already stopped this reply: what follows is not looked at.
    pub(super) fn settle_call(
        &mut self,
        turn: &mut Turn,
        call: &Call,
        fate: Fate,
        looped: &mut bool,
    ) -> Block {
        // Said once, after the guard has looked at the result, so the note is not part of what the guard compares.
        let repaired = turn
            .repairs
            .remove(&call.id)
            .filter(|_| matches!(fate, Fate::Answered(_)));
        let (mut content, is_error, keep) = match fate {
            Fate::Answered(answer) if *looped => (answer.text, answer.is_error, true),
            Fate::Answered(answer) => {
                let is_error = answer.is_error;
                let (content, stop) = self.watch(turn, &call.name, &call.input, &call.raw, answer);

                *looped = stop;

                (content, is_error, true)
            }
            Fate::Cut { text, closed } => (text.to_owned(), true, !closed),
        };

        if let Some(note) = repaired {
            content.push_str("\n\n");
            content.push_str(&note);
        }

        if keep {
            // Arm `s3a`, with the record and the `recall` tool: a result worth a note gets a handle, written in its own line.
            // The handle is the line's, so a result the record could not take has none and its note says it is gone.
            let handle = self.recall_handle(&turn.session, &call.name, content.len());
            let written = self.save(
                &turn.session.clone(),
                Record::Result {
                    id: call.id.clone(),
                    content: content.clone(),
                    is_error,
                    handle,
                },
            );

            if let Some(handle) = handle.filter(|_| written) {
                self.session(turn)
                    .fold
                    .pending
                    .insert(call.id.clone(), handle);
            }
        }

        Block::ToolResult {
            id: call.id.clone(),
            content,
            is_error,
        }
    }

    /// Runs the calls of one reply: together when the arm is on (`together.rs`), else one at a time, in order. Every call
    /// gets a result, also those a cancel or a failure cut short, and each result is written to the record.
    pub(super) fn run_tools(
        &mut self,
        turn: &mut Turn,
        calls: Vec<Call>,
    ) -> (Vec<Block>, Option<End>) {
        // A new reply: what a tool budgets across its calls starts over.
        for tool in &self.session(turn).tools {
            tool.begin_batch();
        }

        if self.cfg.parallel && calls.len() > 1 {
            return self.run_together(turn, calls);
        }

        let mut results: Vec<Block> = Vec::new();
        let mut ended = None;
        let mut looped = false;

        for call in &calls {
            if let Some(end) = &ended {
                // What never started: with a pipe that closed it has no result in the record, and a load tells the model that
                // it was not run.
                let fate = Fate::Cut {
                    text: "cancelled before it ran",
                    closed: matches!(end, End::Closed),
                };

                results.push(self.settle_call(turn, call, fate, &mut looped));

                continue;
            }

            match self.run_tool(turn, &call.id, &call.name, &call.input) {
                Ok(answer) => {
                    results.push(self.settle_call(turn, call, Fate::Answered(answer), &mut looped));

                    // The result is in, so the history is whole; the rest of this reply's calls get their own below.
                    if looped {
                        ended = Some(End::Loop);
                    }
                }
                Err(end) => {
                    // The call may have finished before the pipe closed, so a closed pipe leaves it no result, and a load marks
                    // its outcome unknown instead of saying it did not finish.
                    let fate = Fate::Cut {
                        text: "cancelled before it finished",
                        closed: matches!(end, End::Closed),
                    };

                    results.push(self.settle_call(turn, call, fate, &mut looped));
                    ended = Some(end);
                }
            }
        }

        (results, ended)
    }

    /// The loop guard's look at a finished call (nothing when the arm is off): the result the model reads, with the note
    /// the guard adds to it, and whether the turn ends here. The arguments are scrubbed of the agent's keys before they are
    /// hashed; a call whose arguments could not be read is keyed on what the model sent (`raw`).
    pub(super) fn watch(
        &self,
        turn: &mut Turn,
        name: &str,
        input: &Result<Value, String>,
        raw: &str,
        answer: Answer,
    ) -> (String, bool) {
        let Answer {
            text: mut content,
            is_error,
            command_failed,
        } = answer;
        let Some(guard) = turn.guard.as_mut() else {
            return (content, false);
        };
        let mut arguments = match input {
            Ok(input) => guard.arguments(input),
            Err(_) => loop_guard::Arguments::raw(raw.to_owned()),
        };

        arguments.text = self.cfg.scrub.scrub(&arguments.text);

        let verdict = guard.observe(&loop_guard::Call {
            tool: name,
            arguments: &arguments,
            result: &content,
            failed: is_error || command_failed,
        });

        match verdict {
            loop_guard::Verdict::Pass => {}
            loop_guard::Verdict::Warn(note) => {
                content.push_str("\n\n");
                content.push_str(note);
            }
            loop_guard::Verdict::Stop => {
                content.push_str("\n\n");
                content.push_str(loop_guard::STOPPED);

                return (content, true);
            }
        }

        (content, false)
    }

    pub(super) fn run_tool(
        &mut self,
        turn: &mut Turn,
        id: &str,
        name: &str,
        input: &Result<Value, String>,
    ) -> Result<Answer, End> {
        let (tool, input) = match self.lookup(turn, id, name, input) {
            Lookup::Answer(answer) => return Ok(answer),
            Lookup::Call(tool, input) => (tool, input),
        };
        let asks = tool.needs_permission(&self.ctx(turn), &input);
        let ctx = match self.begin_call(turn, id, &tool, &input, asks)? {
            Begun::Answer(answer) => return Ok(answer),
            Begun::Run(ctx) => ctx,
        };

        self.tool_update(turn, id, ToolStatus::InProgress, None);

        let ran = self.run_on_thread(turn, id, Arc::clone(&tool), ctx, input.clone())?;

        Ok(self.end_tool(turn, id, tool.as_ref(), &input, ran))
    }

    /// The tool a call names and its arguments, or the answer when there is no such tool or the arguments were not read.
    pub(super) fn lookup(
        &mut self,
        turn: &mut Turn,
        id: &str,
        name: &str,
        input: &Result<Value, String>,
    ) -> Lookup {
        let offered = &self.session(turn).tools;
        let found = repair::resolve(offered, name);
        let mut fixes = match &found {
            Some(found) if found.changed => repair::Fixes::of_name(name, &found.tool.spec().name),
            _ => repair::Fixes::default(),
        };
        let Some(tool) = found.map(|found| Arc::clone(found.tool)) else {
            let message = format!(
                "there is no tool named {name}; the tools are: {}",
                tool_names(offered)
            );

            self.tool_call(
                turn,
                id,
                &format!("Unknown tool {name}"),
                "other",
                ToolStatus::Failed,
                None,
            );

            return Lookup::Answer(Answer::error(message));
        };
        let input = match input {
            Ok(input) => input.clone(),
            Err(message) => {
                self.tool_call(
                    turn,
                    id,
                    &tool.spec().name,
                    tool.kind(),
                    ToolStatus::Failed,
                    None,
                );

                let known = tool_names(&self.session(turn).tools);

                return Lookup::Answer(Answer::error(format!("{message}; the tools are: {known}")));
            }
        };
        // What the schema allows is read as the schema asks, before the person is asked about the call and before it runs,
        // so what they approve is what runs. Whatever changed is told to the model with the result.
        let input = repair::coerce(&tool.spec().schema, input, &mut fixes);

        if let Some(note) = fixes.note() {
            turn.repairs.insert(id.to_owned(), note);
        }

        Lookup::Call(tool, input)
    }

    /// Everything before a call runs that the person is part of: the call is shown as pending and, when it needs it, asked
    /// about (`asks`: the caller already asked the tool whether it does). It is either answered here (declined) or approved to run. Judged on the files as they are now, so a call that
    /// depends on an earlier one is begun only after that one has finished.
    pub(super) fn begin_call(
        &mut self,
        turn: &mut Turn,
        id: &str,
        tool: &Arc<dyn Tool>,
        input: &Value,
        asks: bool,
    ) -> Result<Begun, End> {
        let mut ctx = self.ctx(turn);
        // A call that is not asked about (plan mode, a tool that is off) is not followed by a formatter: its title says no such thing.
        let mut title = if asks {
            tool.title_in(&ctx, input)
        } else {
            tool.title(input)
        };
        // What the request will show and the title the card carries are settled before the card is sent, so the two say the same.
        // Judged on the files as they are now.
        let mut shown = None;
        let mut refusal = None;

        if asks {
            match tool.preview(&ctx, input) {
                Ok(preview) => shown = preview,
                // A call that cannot be made is answered with the reasons, not asked about.
                Err(reason) => refusal = Some(reason),
            }

            if refusal.is_none()
                && shown.is_some()
                && details_len(&self.request_call(id, &title, tool.kind(), input, shown.as_ref()))
                    > DETAILS_SHOWN_BYTES
            {
                if tool.preview_is_extra() {
                    // A preview that only names a command (arm `s12`) is not worth refusing a call for that was asked about whole
                    // without it: the call is asked bare, with the title it always had. Nothing was said yes to, and the tool is
                    // told why, so that it does not say the person was shown something else.
                    shown = None;
                    title = tool.title(input);
                    ctx.approved = Some(PREVIEW_DROPPED.to_owned());
                } else {
                    refusal = Some("this call is too large for the person to be shown in full before it is made, so it was not made: split it into smaller calls (fewer files, or fewer changes in each)".to_owned());
                }
            }
        }

        self.tool_call(
            turn,
            id,
            &title,
            tool.kind(),
            ToolStatus::Pending,
            Some(input),
        );

        if let Some(reason) = refusal {
            // A call that is refused, or that the person declines, never ran: what was read differently is not said of it.
            turn.repairs.remove(id);

            return Ok(Begun::Answer(self.refuse_unasked(turn, id, &reason)));
        }

        if asks {
            let request = self.request_call(id, &title, tool.kind(), input, shown.as_ref());

            match self.ask(turn, request)? {
                // What was said yes to: the plan the person was shown.
                Outcome::Allow => {
                    ctx.approved = shown.map(|preview| preview.digest).or(ctx.approved);
                }
                Outcome::Reject | Outcome::Cancelled => {
                    turn.repairs.remove(id);
                    self.tool_update(turn, id, ToolStatus::Failed, Some("declined"));

                    return Ok(Begun::Answer(Answer::error(
                        "the person declined this call; do not repeat it, ask what to do instead",
                    )));
                }
            }
        }

        Ok(Begun::Run(ctx))
    }

    /// What a call that ran comes to. What the person is shown, what is recorded and what the model reads are all this text. A
    /// tool that cuts its output (`bash`) scrubs it first, so a key that straddles the cut is not left whole in either half.
    pub(super) fn end_tool(
        &mut self,
        turn: &mut Turn,
        id: &str,
        tool: &dyn Tool,
        input: &Value,
        ran: Ran,
    ) -> Answer {
        let command_failed = ran.command_failed;
        let result = ran
            .result
            .map(|text| self.cfg.scrub.scrub(&text))
            .map_err(|text| self.cfg.scrub.scrub(&text));

        // The checklist of a call that worked, sent before the call's own end so a client shows it with the call.
        if let (Ok(_), Some(entries)) = (&result, tool.plan_update(input)) {
            self.plan_update(&turn.session.clone(), &entries);
        }

        match &result {
            Ok(text) => self.tool_update(turn, id, ToolStatus::Completed, Some(text)),
            Err(text) => self.tool_update(turn, id, ToolStatus::Failed, Some(text)),
        }

        let mut answer = match result {
            Ok(text) => Answer::ok(text),
            Err(text) => Answer::error(text),
        };

        answer.command_failed = command_failed;

        answer
    }

    /// What a call is made in: the session and the mode, from the agent's own state.
    pub(super) fn ctx(&mut self, turn: &Turn) -> Ctx {
        // With arm `s3a` a result is capped at a share of the model's window.
        let result_cap = self
            .cfg
            .context_policy
            .clone()
            .map(|policy| policy.result_cap(self.window(turn)));
        let session = self.session(turn);

        Ctx {
            session: turn.session.clone(),
            cwd: session.cwd.clone(),
            read_only: session.mode == "plan",
            approved: None,
            result_cap,
        }
    }

    pub(super) fn run_on_thread(
        &mut self,
        turn: &mut Turn,
        id: &str,
        tool: Arc<dyn Tool>,
        ctx: Ctx,
        input: Value,
    ) -> Result<Ran, End> {
        let run = self.spawn_tool(turn, id, tool, ctx, input);

        loop {
            if let Some(at) = turn.done.iter().position(|(ended, _)| *ended == run) {
                return Ok(turn.done.remove(at).1);
            }

            match self.wait(turn, None) {
                Wake::Cancelled => return Err(End::Cancelled),
                Wake::Closed => return Err(End::Closed),
                _ => {}
            }
        }
    }

    /// Starts a call on a thread of its own and returns its number; its end comes back as `Ev::Tool`, and `wait` puts the
    /// result in `turn.done`. The `start` line is written first, for both paths: a call with it and no result is one whose
    /// effect is not known.
    pub(super) fn spawn_tool(
        &mut self,
        turn: &mut Turn,
        id: &str,
        tool: Arc<dyn Tool>,
        ctx: Ctx,
        input: Value,
    ) -> u64 {
        self.save(&turn.session.clone(), Record::Start { id: id.to_owned() });

        self.next_call += 1;

        let run = self.next_call;
        let (tx, cancel) = (self.tx.clone(), Arc::clone(&turn.cancel));

        turn.tools.insert(run);

        thread::spawn(move || {
            crate::thread_hardening::this_thread();
            let ran = catch_unwind(AssertUnwindSafe(|| tool.run_checked(&ctx, input, &cancel)))
                .unwrap_or_else(|_| Ran {
                    result: Err("the tool failed unexpectedly".into()),
                    command_failed: false,
                });

            let _ = tx.send(Ev::Tool(run, ran));
        });

        run
    }

    /// The call a permission request shows. A tool that has a preview adds the files it names and what changes in each, as
    /// ACP carries them: the request then shows the change, and a client that judges paths sees every one. File text is
    /// scrubbed like every other text that leaves the agent.
    fn request_call(
        &self,
        id: &str,
        title: &str,
        kind: &str,
        input: &Value,
        preview: Option<&Preview>,
    ) -> Value {
        let mut call = json!({ "toolCallId": id, "title": title, "kind": kind, "status": ToolStatus::Pending.as_str(), "rawInput": input });

        if let Some(preview) = preview {
            let scrub = |text: &str| self.cfg.scrub.scrub(text);

            call["locations"] = preview
                .locations
                .iter()
                .map(|path| json!({ "path": path }))
                .collect();
            call["content"] = preview
                .content
                .iter()
                .map(|shown| match shown {
                    Shown::Diff { new, old, path } => json!({ "type": "diff", "path": path, "oldText": old.as_deref().map(scrub), "newText": scrub(new) }),
                    Shown::Text(text) => text_block(&scrub(text)),
                })
                .collect();
        }

        call
    }

    /// Answers a call that is not asked about because the person could not be told what it does: it cannot be made, or it
    /// is too large to show.
    fn refuse_unasked(&mut self, turn: &mut Turn, id: &str, reason: &str) -> Answer {
        let reason = self.cfg.scrub.scrub(reason);

        self.tool_update(turn, id, ToolStatus::Failed, Some(&reason));

        Answer::error(reason)
    }

    /// `session/request_permission`: always an allow-once and a reject-once, never an "always".
    pub(super) fn ask(&mut self, turn: &mut Turn, tool_call: Value) -> Result<Outcome, End> {
        self.next_request += 1;

        let request = self.next_request;

        self.out.send(json!({
            "id": request,
            "method": "session/request_permission",
            "params": {
                "sessionId": turn.session,
                "toolCall": tool_call,
                "options": [
                    { "optionId": ALLOW_ID, "name": "Allow once", "kind": ALLOW_ONCE },
                    { "optionId": REJECT_ID, "name": "Reject", "kind": REJECT_ONCE },
                ],
            },
        }));

        let until = self
            .cfg
            .permission_timeout
            .map(|limit| Instant::now() + limit);

        loop {
            if let Some(answer) = turn.answers.remove(&request) {
                return Ok(read_outcome(&answer, ALLOW_ID));
            }

            match self.wait(turn, until) {
                Wake::Cancelled => return Err(End::Cancelled),
                Wake::Closed => return Err(End::Closed),
                // The permission timeout of a standalone start: no answer is a refusal, and a late one finds no waiting
                // call and is dropped with the turn's other answers.
                Wake::Timeout => return Ok(Outcome::Reject),
                _ => {}
            }
        }
    }
}
