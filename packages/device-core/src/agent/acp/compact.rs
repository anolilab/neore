//! Folding and compaction before a model call (arm `s3a`; see `fold.rs` for what each is and when it starts).
//!
//! A fold changes nothing that is stored. A compaction replaces the stored history once, in one swap, by a summary the
//! model writes of the oldest messages followed by the messages that stay. It is made only if it pairs every call with its
//! result and gives back enough; **any failure leaves the history exactly as it was** and the turn goes on, with the
//! overflow retries of `model.rs` still behind it.

use super::fold::{self, Compaction, Folding, Title};
use super::model::{bytes, preamble_tokens, titler, CallError};
use super::*;

const SUMMARY_SYSTEM: &str = "You compress the earlier part of a coding session so the work can go on. Write a plain-text summary of about 400 words that keeps: what the person asked for and any rules they gave (quote them), what was done and decided and why, every file changed and how, commands run and their outcome, what you learned about the code, and what is still to do. Facts only, no preamble, no tool calls.";

/// What a request is judged against, in tokens: the model's window, the room in it once a reply is set aside (a server
/// that holds prompt and reply to the window together refuses a prompt over it), and what the system prompt and tools take.
#[derive(Clone, Copy)]
struct Sizes {
    window: usize,
    room: usize,
    overhead: usize,
}

impl Agent {
    /// Folds old results and compacts the oldest messages when the next request would be too full. Nothing happens unless
    /// the arm is on.
    pub(super) fn manage_context(&mut self, turn: &mut Turn) -> Result<(), End> {
        let Some(policy) = self.cfg.context_policy.clone() else {
            return Ok(());
        };

        // A request already being cut down because the model refused its size is the overflow ladder's.
        if turn.shrink > 0 {
            return Ok(());
        }

        let title = titler(&self.session(turn).tools);
        let step_cap = self.cfg.step_cap;
        let window = self.window(turn);
        let (system, tools) = self.preamble(turn);
        let sizes = Sizes {
            window,
            room: window.saturating_sub(self.cfg.max_tokens as usize),
            overhead: preamble_tokens(&system, &tools),
        };
        let session = self.session(turn);

        match fold::plan_fold(
            &session.history,
            &session.fold,
            &policy,
            sizes.room,
            sizes.overhead,
            &title,
        ) {
            Folding::Wait => {}
            Folding::Stalled(results) => session.fold.stalled = Some(results),
            Folding::Fold(spots) => {
                let sent = |state: &fold::FoldState, history: &[Message]| {
                    fold::size(
                        &fold::view(
                            history,
                            (&state.spots, &state.handles),
                            state.edited_at,
                            &title,
                        ),
                        sizes.overhead,
                    )
                };
                let before = sent(&session.fold, &session.history);

                session.fold.spots.extend(spots.iter().copied());
                session.fold.stalled = None;
                session.fold.edited_at = session.history.len();

                let text = format!(
                    "Folded {} older tool results to short notes (about {} tokens fewer)",
                    spots.len(),
                    before.saturating_sub(sent(&session.fold, &session.history))
                );

                self.progress(turn, text, None)?;
            }
        }

        let session = self.session(turn);
        let shown = fold::view(
            &session.history,
            (&session.fold.spots, &session.fold.handles),
            session.fold.edited_at,
            &title,
        );

        match fold::plan_compact(
            &shown,
            &session.fold,
            &policy,
            sizes.room,
            sizes.overhead,
            (turn.calls, step_cap),
        ) {
            Compaction::Wait => Ok(()),
            Compaction::Stalled => {
                session.fold.compact_stalled = Some(session.history.len());

                Ok(())
            }
            Compaction::Cut(cut) => self.compact(turn, &policy, cut, sizes, &title),
        }
    }

    /// Replaces the messages before `cut` by the model's summary of them, or leaves the history as it is.
    fn compact(
        &mut self,
        turn: &mut Turn,
        policy: &ContextPolicy,
        cut: usize,
        sizes: Sizes,
        title: Title,
    ) -> Result<(), End> {
        let session = self.session(turn);
        let length = session.history.len();
        let skip = usize::from(session.fold.lead.is_some());
        let before = fold::size(
            &fold::view(
                &session.history,
                (&session.fold.spots, &session.fold.handles),
                session.fold.edited_at,
                title,
            ),
            sizes.overhead,
        );
        // Written from what is stored, not from the notes: the summary replaces the results themselves.
        let told = fold::transcript(
            session.fold.lead.as_ref(),
            &session.history[skip..cut],
            skip,
            &session.fold.handles,
            bytes(sizes.window / 2),
            title,
        );
        let outcome = self
            .summarize(turn, policy, sizes.window, told)
            .and_then(|summary| {
                let session = self.session(turn);
                // The results this takes out that the record holds are listed after the summary (made here, not by the model),
                // so the originals can be read back whatever the summary kept.
                let entries =
                    fold::index_entries(&session.history, skip, cut, &session.fold.handles, title);
                let earlier = session
                    .fold
                    .lead
                    .as_ref()
                    .map_or("", |lead| lead.summary.as_str());
                let summary = fold::with_index(&summary, earlier, &entries);
                let lead =
                    fold::next_lead(&summary, &session.history, session.fold.lead.as_ref(), cut);
                let mut next = vec![fold::leading(&lead)];

                next.extend(session.history[cut..].iter().cloned());
                fold::pairs(&next).map_err(Failure::Invalid)?;

                let spots = fold::after_cut(&session.fold.spots, cut);
                let handles = fold::after_cut_handles(&session.fold.handles, cut);
                let after = fold::size(
                    &fold::view(&next, (&spots, &handles), next.len(), title),
                    sizes.overhead,
                );

                if (before.saturating_sub(after) as f64) < policy.min_reclaim * sizes.room as f64 {
                    return Err(Failure::Invalid(
                        "the summary would give back too little".into(),
                    ));
                }

                Ok((next, spots, handles, lead, after))
            });

        match outcome {
            Ok((next, spots, handles, lead, after)) => {
                let session = self.session(turn);

                session.fold.spots = spots;
                session.fold.handles = handles;
                session.fold.lead = Some(lead.clone());
                session.fold.stalled = None;
                session.fold.compact_stalled = None;
                session.fold.edited_at = next.len();
                session.history = next;
                session.turn_start = fold::turn_start_after(session.turn_start, cut);

                // The record keeps every message; the splice is what the model's history became.
                self.save(&turn.session.clone(), Record::Splice { cut, lead });
                self.progress(
                    turn,
                    format!(
                        "Compacted the earlier conversation: {cut} messages became a summary (about {before} tokens, now {after})"
                    ),
                    None,
                )
            }
            Err(Failure::Ended(end)) => Err(end),
            Err(Failure::Invalid(reason)) => {
                self.session(turn).fold.compact_stalled = Some(length);

                self.progress(
                    turn,
                    format!("The earlier conversation could not be compacted ({reason}); going on with it as it is"),
                    None,
                )
            }
        }
    }

    /// The model's summary of `told`, asked for quietly: nothing of it is shown, and no tools are offered. The request
    /// asks for no more output than a quarter of the window, so it fits wherever the model's window is small.
    fn summarize(
        &mut self,
        turn: &mut Turn,
        policy: &ContextPolicy,
        window: usize,
        told: String,
    ) -> Result<String, Failure> {
        let (provider, model) = self.route(turn).map_err(Failure::Ended)?;
        let request = Request {
            model,
            system: SUMMARY_SYSTEM.into(),
            messages: vec![Message {
                role: Role::User,
                blocks: vec![Block::Text(format!(
                    "The earlier part of the session:\n\n{told}"
                ))],
            }],
            tools: Vec::new(),
            effort: Effort::Default,
            max_tokens: policy
                .summary_tokens
                .min(u32::try_from(window / 4).unwrap_or(u32::MAX)),
            cache: false,
        };

        turn.calls += 1;

        let completion = match self.call_model(turn, provider, request, false) {
            Ok(completion) => completion,
            Err(CallError::Cancelled) => return Err(Failure::Ended(End::Cancelled)),
            Err(CallError::Closed) => return Err(Failure::Ended(End::Closed)),
            Err(CallError::Provider(error, _)) => {
                return Err(Failure::Invalid(error.into_message()))
            }
        };

        // What the call cost is counted like any other.
        self.usage(turn, &completion);

        let summary = self.cfg.scrub.scrub(completion.text.trim());

        // A reply that ended any other way than the normal one (the output limit, a refusal, a filter, a full context) may
        // be half a summary, and a summary replaces what it summarises for good.
        if !completion.clean_end {
            return Err(Failure::Invalid(
                "the model did not end the summary the normal way".into(),
            ));
        }

        if !completion.tool_calls.is_empty() || summary.is_empty() {
            return Err(Failure::Invalid("the model sent no summary".into()));
        }

        Ok(summary)
    }
}

/// Why a compaction was not made: the turn ended, or the history is simply left as it is.
enum Failure {
    Ended(End),
    Invalid(String),
}
