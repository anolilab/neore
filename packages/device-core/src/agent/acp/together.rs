//! The calls of one reply, run together (the `s4b` arm; `Config::parallel`).
//!
//! One loop on the main thread, which is still the only writer, takes the calls **in the order the model wrote them**, one at a
//! time: it finds the tool, asks what the call touches ([`Tool::footprint`]) and, if an earlier call of the reply that is still
//! going holds a file this one needs, waits for it ([`Locks::blocked`]); a call that needs a question also waits until no call holds
//! any file ([`Locks::holds_any`]). Only then is the call shown to the person and, when it needs it, asked about, so every question
//! is judged on the files as they are *after* what it depends on, no claim exists while a question is open, a command (which can
//! touch anything) is a barrier, and the questions come one at a time, in call order. An approved call takes its claim and goes to
//! the queue; up to [`MAX_TOGETHER`] queued calls run at the same time, each on a thread of its own, while the loop goes on to
//! the next call. A result that arrives while the person is being asked (from a call that holds no file) is kept (`Turn::done`) and
//! shown when the question is answered. The results go back in the order of the calls, one for each, whatever order they finished in.
//!
//! A cancel (or the end of the input) ends the loop at once: whatever has not finished is answered as cancelled, and the claims go
//! with the loop, so nothing is left held.

use std::collections::VecDeque;

use super::exec::{Begun, Fate, Lookup};
use super::*;
use crate::agent::locks::Locks;

/// How many calls of one reply run at the same time. The plan gives no number: four keeps a reply of reads quick without letting
/// a model that writes twenty calls start twenty threads.
pub(super) const MAX_TOGETHER: usize = 4;

/// A call that was approved and holds its claim, waiting for a place to run.
struct Approved {
    index: usize,
    tool: Arc<dyn Tool>,
    ctx: Ctx,
    input: Value,
}

struct Running {
    index: usize,
    tool: Arc<dyn Tool>,
    input: Value,
}

impl Agent {
    pub(super) fn run_together(
        &mut self,
        turn: &mut Turn,
        calls: Vec<Call>,
    ) -> (Vec<Block>, Option<End>) {
        // The answer of each call that ended and has not been settled, and the settled result of each call, in call order.
        let mut answers: Vec<Option<Answer>> = vec![None; calls.len()];
        let mut settled: Vec<Option<Block>> = calls.iter().map(|_| None).collect();
        let mut looped = false;
        let mut locks = Locks::default();
        let mut queue: VecDeque<Approved> = VecDeque::new();
        let mut running: HashMap<u64, Running> = HashMap::new();
        // The call the loop is at, once its tool is found, while it waits for a claim it needs.
        let mut head: Option<(Arc<dyn Tool>, Value)> = None;
        let mut next = 0;
        let mut asking = None;
        let mut ended = None;

        loop {
            self.take_finished(turn, &mut running, &mut locks, &mut answers, &calls);
            self.settle_ready(turn, &calls, &mut answers, &mut settled, &mut looped);

            while running.len() < MAX_TOGETHER {
                let Some(call) = queue.pop_front() else {
                    break;
                };
                let id = &calls[call.index].id;

                self.tool_update(turn, id, ToolStatus::InProgress, None);

                let run = self.spawn_tool(
                    turn,
                    id,
                    Arc::clone(&call.tool),
                    call.ctx,
                    call.input.clone(),
                );

                running.insert(
                    run,
                    Running {
                        index: call.index,
                        tool: call.tool,
                        input: call.input,
                    },
                );
            }

            if next < calls.len() {
                let Call {
                    id, name, input, ..
                } = &calls[next];

                if head.is_none() {
                    match self.lookup(turn, id, name, input) {
                        Lookup::Answer(answer) => {
                            answers[next] = Some(answer);
                            next += 1;

                            continue;
                        }
                        Lookup::Call(tool, input) => head = Some((tool, input)),
                    }
                }

                let (tool, input) = head.as_ref().expect("the head was just found");
                let ctx = self.ctx(turn);
                let footprint = tool.footprint(&ctx, input);

                // A call the person is asked about waits until no call holds a file at all, so no claim exists while a question
                // is open (a call that holds none, such as the plan, may still be running).
                let asks = tool.needs_permission(&ctx, input);

                if !locks.blocked(next, &footprint) && !(asks && locks.holds_any()) {
                    let (tool, input) = head.take().expect("the head was just found");

                    match self.begin_call(turn, id, &tool, &input, asks) {
                        Ok(Begun::Answer(answer)) => answers[next] = Some(answer),
                        // Taken now, after the person said yes and never before: a claim is not held across a question.
                        Ok(Begun::Run(ctx)) => {
                            locks.claim(next, footprint);
                            queue.push_back(Approved {
                                index: next,
                                tool,
                                ctx,
                                input,
                            });
                        }
                        Err(end) => {
                            asking = Some(next);
                            ended = Some(end);

                            break;
                        }
                    }

                    next += 1;

                    continue;
                }
            } else if queue.is_empty() && running.is_empty() {
                break;
            }

            match self.wait(turn, None) {
                Wake::Cancelled => {
                    ended = Some(End::Cancelled);

                    break;
                }
                Wake::Closed => {
                    ended = Some(End::Closed);

                    break;
                }
                _ => {}
            }
        }

        // What ended before the cancel came is a result, not a cancel.
        self.take_finished(turn, &mut running, &mut locks, &mut answers, &calls);

        self.settle_ready(turn, &calls, &mut answers, &mut settled, &mut looped);

        // What is left never ended, or (with the loop guard on) waited behind a call that did not: every call gets a result,
        // in the order of the calls. A cancel is an answer and is in the record; a pipe that closed is not, so what never
        // ended has no result there and a load tells the model its outcome is not known.
        let started: Vec<usize> = running.values().map(|call| call.index).collect();
        let closed = matches!(ended, Some(End::Closed));
        let mut results = Vec::with_capacity(calls.len());

        for (index, call) in calls.iter().enumerate() {
            let block = match settled[index].take() {
                Some(block) => block,
                None => {
                    let fate = match answers[index].take() {
                        Some(answer) => Fate::Answered(answer),
                        None => Fate::Cut {
                            text: if started.contains(&index) || asking == Some(index) {
                                "cancelled before it finished"
                            } else {
                                "cancelled before it ran"
                            },
                            closed,
                        },
                    };

                    self.settle_call(turn, call, fate, &mut looped)
                }
            };

            results.push(block);
        }

        if looped && ended.is_none() {
            ended = Some(End::Loop);
        }

        (results, ended)
    }

    /// Settles every call whose answer is in, as its call ends, so the record has each result at once and a crash loses only
    /// the calls still going. The loop guard (an arm of the eval) looks at the calls in the order the model wrote them and its
    /// note is part of the result, so with the guard on a result waits until every call before it is settled; the calls all
    /// ran together, so a stop ends the turn after this reply, with every result in the history.
    fn settle_ready(
        &mut self,
        turn: &mut Turn,
        calls: &[Call],
        answers: &mut [Option<Answer>],
        settled: &mut [Option<Block>],
        looped: &mut bool,
    ) {
        for (index, call) in calls.iter().enumerate() {
            if settled[index].is_some() {
                continue;
            }

            match answers[index].take() {
                Some(answer) => {
                    settled[index] =
                        Some(self.settle_call(turn, call, Fate::Answered(answer), looped));
                }
                None if turn.guard.is_some() => break,
                None => {}
            }
        }
    }

    /// The calls that have ended since: their results are shown and kept, and what waited for their claims may go.
    fn take_finished(
        &mut self,
        turn: &mut Turn,
        running: &mut HashMap<u64, Running>,
        locks: &mut Locks,
        answers: &mut [Option<Answer>],
        calls: &[Call],
    ) {
        for (run, result) in std::mem::take(&mut turn.done) {
            if let Some(call) = running.remove(&run) {
                answers[call.index] = Some(self.end_tool(
                    turn,
                    &calls[call.index].id,
                    call.tool.as_ref(),
                    &call.input,
                    result,
                ));
                locks.release(call.index);
            }
        }
    }
}
