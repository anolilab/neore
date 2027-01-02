//! One answer from the model: the request, the retry ladder, and the call on a thread of its own.

use super::*;

/// Bytes of text taken as one token wherever a size is judged: a rough rule, kept in one place.
const BYTES_PER_TOKEN: usize = 3;

pub(super) fn tokens(bytes: usize) -> usize {
    bytes / BYTES_PER_TOKEN
}

pub(super) fn bytes(tokens: usize) -> usize {
    tokens * BYTES_PER_TOKEN
}

/// Rough size of a conversation in tokens, from its characters.
pub(super) fn estimate(messages: &[Message]) -> usize {
    tokens(
        messages
            .iter()
            .flat_map(|message| &message.blocks)
            .map(|block| match block {
                Block::Text(text) | Block::Thinking { text, .. } => text.len(),
                Block::RedactedThinking { data } => data.len(),
                Block::ToolUse { input, name, .. } => input.to_string().len() + name.len(),
                Block::ToolResult { content, .. } => content.len(),
            })
            .sum(),
    )
}

/// What every request carries besides the conversation, in tokens: the system prompt and the tool list.
pub(super) fn preamble_tokens(system: &str, tools: &[ToolSpec]) -> usize {
    tokens(
        system.len()
            + tools
                .iter()
                .map(|tool| {
                    tool.name.len() + tool.description.len() + tool.schema.to_string().len()
                })
                .sum::<usize>(),
    )
}

/// What a tool calls a call of it, for a note or a summary: the name where no tool of that name exists.
pub(super) fn titler(tools: &Tools) -> impl Fn(&str, &Value) -> String {
    let tools = tools.clone();

    move |name, input| {
        tools::find(&tools, name).map_or_else(|| name.to_owned(), |tool| tool.title(input))
    }
}

/// A copy of the conversation with its oldest large tool results replaced by a note until it fits `target` tokens.
/// The stored conversation is never changed.
pub(super) fn shrunk(messages: &[Message], target: usize) -> Vec<Message> {
    let mut copy = messages.to_vec();
    let mut size = estimate(&copy);

    for block in copy.iter_mut().flat_map(|message| &mut message.blocks) {
        if size <= target {
            break;
        }

        if let Block::ToolResult { content, .. } = block {
            if content.len() > 200 {
                let note = format!(
                    "[{} bytes of output were removed to fit the model's context window]",
                    content.len()
                );

                size = size.saturating_sub(tokens(content.len() - note.len().min(content.len())));
                *content = note;
            }
        }
    }

    copy
}

/// The longest pause before a retry.
const MAX_PAUSE: Duration = Duration::from_secs(30);

/// How long to wait before retry number `attempt` (the first is 1): `backoff`, twice that, and so on, never more than
/// `MAX_PAUSE`. An `attempt` of 0 waits as the first does, and a huge one cannot overflow.
fn pause_before(backoff: Duration, attempt: u32) -> Duration {
    backoff
        .saturating_mul(2u32.saturating_pow(attempt.saturating_sub(1)))
        .min(MAX_PAUSE)
}

pub(super) enum CallError {
    Cancelled,
    Closed,
    /// The failure, and whether any of the reply had already been shown.
    Provider(ProviderError, bool),
}

impl Agent {
    /// The provider of the session's model and the model's own id.
    pub(super) fn route(&mut self, turn: &Turn) -> Result<(Arc<dyn Provider>, String), End> {
        let session = self.session(turn);
        let (name, model) = session
            .model
            .split_once(':')
            .unwrap_or(("", &session.model));
        let (name, model) = (name.to_owned(), model.to_owned());
        let provider = self
            .cfg
            .providers
            .iter()
            .find(|provider| provider.name() == name)
            .cloned()
            .ok_or_else(|| End::failed("setup", "the model's provider is not set up"))?;

        Ok((provider, model))
    }

    /// The system prompt of the session and the tools: what every request carries beside the conversation.
    pub(super) fn preamble(&mut self, turn: &Turn) -> (String, Vec<ToolSpec>) {
        let closing_check = self.cfg.closing_check;
        let session = self.session(turn);
        let tools = session.tools.iter().map(|tool| tool.spec()).collect();

        (
            system_prompt(&session.cwd, &session.mode, closing_check)
                + &session.context
                + &session.instruction_note,
            tools,
        )
    }

    pub(super) fn request_for(&mut self, turn: &Turn) -> Result<(Arc<dyn Provider>, Request), End> {
        let targets = self.cfg.shrink_targets.clone();
        let (max_tokens, cache) = (self.cfg.max_tokens, self.cfg.cache);
        let title = titler(&self.session(turn).tools);
        let (provider, model) = self.route(turn)?;
        let (system, tools) = self.preamble(turn);
        let session = self.session(turn);
        // What is sent: the stored conversation, with the results the arm folded shown as their notes (none without it).
        let sent = fold::view(
            &session.history,
            (&session.fold.spots, &session.fold.handles),
            session.fold.edited_at,
            &title,
        );
        let messages = match turn.shrink {
            0 => sent,
            level => {
                let fraction = targets.get(level - 1).copied().unwrap_or(0.25);

                shrunk(&sent, (estimate(&sent) as f64 * fraction) as usize)
            }
        };
        let mut request = Request {
            model,
            system,
            messages,
            tools,
            effort: session.effort,
            max_tokens,
            cache,
        };

        // The option is not offered to a provider that ignores it, so the field is not sent to it either.
        if !provider.has_effort() {
            request.effort = Effort::Default;
        }

        Ok((provider, request))
    }

    /// One answer from the model, asking again as often as the rules allow, each ask counted against the cap.
    pub(super) fn model_step(&mut self, turn: &mut Turn) -> Result<Completion, End> {
        let (mut transient, mut empties) = (0u32, 0u32);
        let mut context_message = String::new();
        let mut last_size = usize::MAX;
        // Whether the last request was refused for its size: only then must the next one be smaller.
        let mut after_context = false;

        // Fold and compact first when the arm is on; a cancel or the end of the input ends the turn here.
        self.manage_context(turn)?;

        loop {
            if turn.calls >= self.cfg.step_cap {
                return Err(End::Cap);
            }

            turn.calls += 1;

            let (provider, request) = self.request_for(turn)?;
            let size = estimate(&request.messages);

            // A retry that sends no less than the one that was refused would be refused again.
            if after_context && size >= last_size {
                return Err(End::failed("context_too_long", context_message));
            }

            after_context = false;
            last_size = size;

            match self.call_model(turn, provider, request, true) {
                Ok(completion) if completion.is_empty() => {
                    // The provider charges for it all the same.
                    self.usage(turn, &completion);
                    empties += 1;

                    if empties > self.cfg.empty_retries {
                        return Err(End::failed(
                            "empty_reply",
                            format!("the model sent an empty reply {empties} times in a row; try another model"),
                        ));
                    }

                    self.progress(
                        turn,
                        format!(
                            "The model sent an empty reply; asking again ({empties} of {})",
                            self.cfg.empty_retries
                        ),
                        None,
                    )?;
                }
                Ok(completion) => return Ok(completion),
                Err(CallError::Cancelled) => return Err(End::Cancelled),
                Err(CallError::Closed) => return Err(End::Closed),
                // A wait longer than the agent sleeps is not slept, at any try: the person is told how long was asked, and decides.
                Err(CallError::Provider(ProviderError::Throttled { message, wait }, false))
                    if wait > retry::MAX_WAIT =>
                {
                    return Err(End::failed(
                        "rate_limited",
                        format!(
                            "{message}; it asks to wait {} before the next try, and this agent waits at most {}: try again then",
                            retry::spoken(wait),
                            retry::spoken(retry::MAX_WAIT)
                        ),
                    ));
                }
                Err(CallError::Provider(
                    error @ (ProviderError::Transient(_) | ProviderError::Throttled { .. }),
                    false,
                )) if transient < self.cfg.retries => {
                    let (asked, message) = match error {
                        ProviderError::Throttled { message, wait } => (Some(wait), message),
                        other => (None, other.into_message()),
                    };

                    transient += 1;

                    // Never sooner than the ladder's own pause, and longer when the provider asked for it (`retry.rs`).
                    let pause = retry::pause(pause_before(self.cfg.backoff, transient), asked);
                    let text = format!(
                        "{message}; trying again in {} s (try {transient} of {})",
                        pause.as_secs().max(1),
                        self.cfg.retries
                    );

                    self.progress(turn, text, Some(pause))?;
                }
                Err(CallError::Provider(ProviderError::ContextTooLong(message), _))
                    if turn.shrink < self.cfg.shrink_targets.len() =>
                {
                    turn.shrink += 1;
                    after_context = true;
                    context_message = message;

                    let percent = (self.cfg.shrink_targets[turn.shrink - 1] * 100.0) as u32;

                    self.progress(turn, format!("The conversation is too long for the model; trying again with about {percent}% of it"), None)?;
                }
                Err(CallError::Provider(error, shown)) => {
                    let code = match &error {
                        ProviderError::Transient(_) | ProviderError::Throttled { .. } => "busy",
                        ProviderError::ContextTooLong(_) => "context_too_long",
                        ProviderError::Blocked(_) => "blocked",
                        ProviderError::Fatal(_) | ProviderError::Refused { .. } => "rejected",
                    };
                    let message = error.into_message();

                    return Err(End::failed(
                        code,
                        if shown {
                            format!("{message} (part of the reply had already been shown)")
                        } else {
                            message
                        },
                    ));
                }
            }
        }
    }

    /// A line of progress in the transcript, then the pause it announces. It is a line of the agent's reasoning, not a tool
    /// call: a tool call is what a turn counts, and a retry is not one.
    pub(super) fn progress(
        &mut self,
        turn: &mut Turn,
        text: String,
        pause: Option<Duration>,
    ) -> Result<(), End> {
        let session = turn.session.clone();

        self.chunk(&session, "agent_thought_chunk", &format!("{text}\n"));

        match pause {
            Some(duration) => self.pause(turn, duration),
            None => Ok(()),
        }
    }

    pub(super) fn call_model(
        &mut self,
        turn: &mut Turn,
        provider: Arc<dyn Provider>,
        request: Request,
        show: bool,
    ) -> Result<Completion, CallError> {
        self.next_call += 1;

        let call = self.next_call;
        let abort = Arc::new(AtomicBool::new(false));
        let (tx, flag) = (self.tx.clone(), Arc::clone(&abort));

        turn.call = call;

        thread::spawn(move || {
            crate::thread_hardening::this_thread();
            let result = catch_unwind(AssertUnwindSafe(|| {
                provider.stream(&request, &flag, &mut |delta| {
                    let _ = tx.send(Ev::Model(call, ModelEv::Delta(delta)));
                })
            }))
            .unwrap_or_else(|_| {
                Err(ProviderError::Fatal(
                    "the model call failed unexpectedly".into(),
                ))
            });

            let _ = tx.send(Ev::Model(call, ModelEv::Done(result)));
        });

        let start = Instant::now();
        let (mut last, mut started, mut shown) = (start, false, false);
        let session = turn.session.clone();
        let end = loop {
            let limit = if started {
                self.cfg.idle
            } else {
                self.cfg.first_byte
            };
            let until = (start + self.cfg.total).min(last + limit);

            match self.wait(turn, Some(until)) {
                Wake::Model(ModelEv::Delta(delta)) => {
                    last = Instant::now();
                    started = true;

                    match delta {
                        Delta::Alive => {}
                        // A quiet call (the summary of a compaction) shows nothing of what it writes.
                        Delta::Text(text) if show => {
                            shown = true;
                            self.chunk(&session, "agent_message_chunk", &text);
                        }
                        Delta::Thought(text) if show => {
                            shown = true;
                            self.chunk(&session, "agent_thought_chunk", &text);
                        }
                        Delta::Text(_) | Delta::Thought(_) => {}
                    }
                }
                Wake::Model(ModelEv::Done(result)) => {
                    break result.map_err(|error| CallError::Provider(error, shown))
                }
                Wake::Timeout => {
                    let what = if Instant::now() >= start + self.cfg.total {
                        "the model took too long to finish"
                    } else if started {
                        "the model stopped sending"
                    } else {
                        "the model did not start answering in time"
                    };

                    break Err(CallError::Provider(
                        ProviderError::Transient(what.into()),
                        shown,
                    ));
                }
                Wake::Cancelled => break Err(CallError::Cancelled),
                Wake::Closed => break Err(CallError::Closed),
                Wake::Tool | Wake::Input => {}
            }
        };

        // Whoever is still reading the stream is told nobody waits for it.
        abort.store(true, Ordering::SeqCst);
        turn.call = 0;

        end
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_pause_is_twice_the_one_before_up_to_a_limit() {
        let base = Duration::from_secs(2);
        let seconds: Vec<u64> = (1..=6).map(|n| pause_before(base, n).as_secs()).collect();

        assert_eq!(seconds, [2, 4, 8, 16, 30, 30]);
        assert_eq!(
            pause_before(Duration::from_millis(5), 3),
            Duration::from_millis(20)
        );
    }

    #[test]
    fn a_pause_cannot_overflow_or_start_below_the_base() {
        let base = Duration::from_secs(2);

        assert_eq!(pause_before(base, 0), base);
        assert_eq!(pause_before(base, u32::MAX), MAX_PAUSE);
        assert_eq!(pause_before(Duration::MAX, 40), MAX_PAUSE);
    }
}
