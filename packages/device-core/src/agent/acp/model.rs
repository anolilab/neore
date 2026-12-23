//! One answer from the model: the request, the retry ladder, and the call on a thread of its own.

use super::*;

/// Rough size of a conversation in tokens, from its characters.
pub(super) fn estimate(messages: &[Message]) -> usize {
    messages
        .iter()
        .flat_map(|message| &message.blocks)
        .map(|block| match block {
            Block::Text(text) | Block::Thinking { text, .. } => text.len(),
            Block::RedactedThinking { data } => data.len(),
            Block::ToolUse { input, name, .. } => input.to_string().len() + name.len(),
            Block::ToolResult { content, .. } => content.len(),
        })
        .sum::<usize>()
        / 3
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

                size = size.saturating_sub((content.len() - note.len().min(content.len())) / 3);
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
    pub(super) fn request_for(&mut self, turn: &Turn) -> Result<(Arc<dyn Provider>, Request), End> {
        let targets = self.cfg.shrink_targets.clone();
        let max_tokens = self.cfg.max_tokens;
        let session = self.session(turn);
        let (name, model) = session
            .model
            .split_once(':')
            .unwrap_or(("", &session.model));
        let (name, model) = (name.to_owned(), model.to_owned());
        let messages = match turn.shrink {
            0 => session.history.clone(),
            level => {
                let fraction = targets.get(level - 1).copied().unwrap_or(0.25);

                shrunk(
                    &session.history,
                    (estimate(&session.history) as f64 * fraction) as usize,
                )
            }
        };
        let mut request = Request {
            model,
            system: system_prompt(&session.cwd, &session.mode) + &session.context,
            messages,
            tools: self.cfg.tools.iter().map(|tool| tool.spec()).collect(),
            effort: self.session(turn).effort,
            max_tokens,
        };
        let provider = self
            .cfg
            .providers
            .iter()
            .find(|provider| provider.name() == name)
            .cloned()
            .ok_or_else(|| End::failed("setup", "the model's provider is not set up"))?;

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

            match self.call_model(turn, provider, request) {
                Ok(completion) if completion.is_empty() => {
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
                Err(CallError::Provider(ProviderError::Transient(message), false))
                    if transient < self.cfg.retries =>
                {
                    transient += 1;

                    let pause = pause_before(self.cfg.backoff, transient);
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
                        ProviderError::Transient(_) => "busy",
                        ProviderError::ContextTooLong(_) => "context_too_long",
                        ProviderError::Blocked(_) => "blocked",
                        ProviderError::Fatal(_) | ProviderError::Refused { .. } => "rejected",
                    };
                    let (ProviderError::Transient(message)
                    | ProviderError::ContextTooLong(message)
                    | ProviderError::Blocked(message)
                    | ProviderError::Refused { message, .. }
                    | ProviderError::Fatal(message)) = error;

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
                        Delta::Text(text) => {
                            shown = true;
                            self.chunk(&session, "agent_message_chunk", &text);
                        }
                        Delta::Thought(text) => {
                            shown = true;
                            self.chunk(&session, "agent_thought_chunk", &text);
                        }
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
