//! The tools of a reply: permission, the run on a thread of its own, and the result that goes back to the model.

use super::*;

use crate::acp_permission::{ALLOW_ONCE, REJECT_ONCE};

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

/// What a finished call is, as the loop guard and the history read it.
pub(super) struct Answer {
    content: String,
    is_error: bool,
    /// A command that ran and still failed (see [`Ran`]).
    command_failed: bool,
}

impl From<(String, bool)> for Answer {
    fn from((content, is_error): (String, bool)) -> Answer {
        Answer {
            content,
            is_error,
            command_failed: false,
        }
    }
}

impl Agent {
    /// Runs the calls of one reply in order. Every call gets a result, also those a cancel or a failure cut short.
    pub(super) fn run_tools(
        &mut self,
        turn: &mut Turn,
        calls: Vec<(String, String, Result<Value, String>, String)>,
    ) -> (Vec<Block>, Option<End>) {
        let mut results: Vec<Block> = Vec::new();
        let mut ended = None;

        for (id, name, input, raw) in &calls {
            if ended.is_some() {
                results.push(Block::ToolResult {
                    id: id.clone(),
                    content: "cancelled before it ran".into(),
                    is_error: true,
                });

                continue;
            }

            match self.run_tool(turn, id, name, input) {
                Ok(answer) => {
                    let is_error = answer.is_error;
                    let (content, stop) = self.watch(turn, name, input, raw, answer);

                    results.push(Block::ToolResult {
                        id: id.clone(),
                        content,
                        is_error,
                    });

                    // The result is in, so the history is whole; the rest of this reply's calls get their own below.
                    if stop {
                        ended = Some(End::Loop);
                    }
                }
                Err(end) => {
                    results.push(Block::ToolResult {
                        id: id.clone(),
                        content: "cancelled before it finished".into(),
                        is_error: true,
                    });
                    ended = Some(end);
                }
            }
        }

        (results, ended)
    }

    /// The loop guard's look at a finished call (nothing when the arm is off): the result the model reads, with the note
    /// the guard adds to it, and whether the turn ends here. The arguments are scrubbed of the agent's keys before they are
    /// hashed; a call whose arguments could not be read is keyed on what the model sent (`raw`).
    fn watch(
        &self,
        turn: &mut Turn,
        name: &str,
        input: &Result<Value, String>,
        raw: &str,
        answer: Answer,
    ) -> (String, bool) {
        let Answer {
            mut content,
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
        let Some(tool) = tools::find(&self.cfg.tools, name).cloned() else {
            let known: Vec<String> = self.cfg.tools.iter().map(|tool| tool.spec().name).collect();
            let message = format!(
                "there is no tool named {name}; the tools are: {}",
                known.join(", ")
            );

            self.tool_call(
                turn,
                id,
                &format!("Unknown tool {name}"),
                "other",
                ToolStatus::Failed,
                None,
            );

            return Ok((message, true).into());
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

                return Ok((message.clone(), true).into());
            }
        };
        let title = tool.title(&input);
        let mut ctx = self.ctx(turn);

        self.tool_call(
            turn,
            id,
            &title,
            tool.kind(),
            ToolStatus::Pending,
            Some(&input),
        );

        if tool.needs_permission(&ctx, &input) {
            let preview = match tool.preview(&ctx, &input) {
                Ok(preview) => preview,
                // A call that cannot be made is answered with the reasons, not asked about.
                Err(reason) => return Ok(self.refuse_unasked(turn, id, &reason).into()),
            };
            let request = self.request_call(id, &title, tool.kind(), &input, preview.as_ref());

            if preview.is_some() && details_len(&request) > DETAILS_SHOWN_BYTES {
                return Ok(self.refuse_unasked(turn, id, "this call is too large for the person to be shown in full before it is made, so it was not made: split it into smaller calls (fewer files, or fewer changes in each)").into());
            }

            match self.ask(turn, request)? {
                // What was said yes to: the plan the person was shown.
                Outcome::Allow => ctx.approved = preview.map(|preview| preview.digest),
                Outcome::Reject | Outcome::Cancelled => {
                    self.tool_update(turn, id, ToolStatus::Failed, Some("declined"));

                    return Ok((
                        "the person declined this call; do not repeat it, ask what to do instead"
                            .into(),
                        true,
                    )
                        .into());
                }
            }
        }

        self.tool_update(turn, id, ToolStatus::InProgress, None);

        // What the person is shown, what is recorded and what the model reads are all this text. A tool that cuts its
        // output (`bash`) scrubs it first, so a key that straddles the cut is not left whole in either half.
        let ran = self.run_on_thread(turn, tool, ctx, input)?;
        let command_failed = ran.command_failed;
        let result = ran
            .result
            .map(|text| self.cfg.scrub.scrub(&text))
            .map_err(|text| self.cfg.scrub.scrub(&text));

        match &result {
            Ok(text) => self.tool_update(turn, id, ToolStatus::Completed, Some(text)),
            Err(text) => self.tool_update(turn, id, ToolStatus::Failed, Some(text)),
        }

        let (content, is_error) = match result {
            Ok(text) => (text, false),
            Err(text) => (text, true),
        };

        Ok(Answer {
            content,
            is_error,
            command_failed,
        })
    }

    /// What a call is made in: the session and the mode, from the agent's own state.
    pub(super) fn ctx(&mut self, turn: &Turn) -> Ctx {
        let session = self.session(turn);

        Ctx {
            session: turn.session.clone(),
            cwd: session.cwd.clone(),
            read_only: session.mode == "plan",
            approved: None,
        }
    }

    pub(super) fn run_on_thread(
        &mut self,
        turn: &mut Turn,
        tool: Arc<dyn Tool>,
        ctx: Ctx,
        input: Value,
    ) -> Result<Ran, End> {
        self.next_call += 1;

        let run = self.next_call;
        let (tx, cancel) = (self.tx.clone(), Arc::clone(&turn.cancel));

        turn.tool = run;

        thread::spawn(move || {
            crate::thread_hardening::this_thread();
            let ran = catch_unwind(AssertUnwindSafe(|| tool.run_checked(&ctx, input, &cancel)))
                .unwrap_or_else(|_| Ran {
                    result: Err("the tool failed unexpectedly".into()),
                    command_failed: false,
                });

            let _ = tx.send(Ev::Tool(run, ran));
        });

        loop {
            match self.wait(turn, None) {
                Wake::Tool(result) => {
                    turn.tool = 0;

                    return Ok(result);
                }
                Wake::Cancelled => return Err(End::Cancelled),
                Wake::Closed => return Err(End::Closed),
                _ => {}
            }
        }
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
    fn refuse_unasked(&mut self, turn: &mut Turn, id: &str, reason: &str) -> (String, bool) {
        let reason = self.cfg.scrub.scrub(reason);

        self.tool_update(turn, id, ToolStatus::Failed, Some(&reason));

        (reason, true)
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

        loop {
            if let Some(answer) = turn.answers.remove(&request) {
                return Ok(read_outcome(&answer, ALLOW_ID));
            }

            match self.wait(turn, None) {
                Wake::Cancelled => return Err(End::Cancelled),
                Wake::Closed => return Err(End::Closed),
                _ => {}
            }
        }
    }
}
