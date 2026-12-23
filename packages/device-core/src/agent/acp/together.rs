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

use super::exec::{Begun, Lookup};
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
        let mut answers: Vec<Option<Answer>> = vec![None; calls.len()];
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

            while running.len() < MAX_TOGETHER {
                let Some(call) = queue.pop_front() else {
                    break;
                };

                self.tool_update(turn, &calls[call.index].id, ToolStatus::InProgress, None);
                // Before the tool starts: a call with this line and no result is one whose effect is not known.
                self.save(
                    &turn.session.clone(),
                    Record::Start {
                        id: calls[call.index].id.clone(),
                    },
                );

                let run =
                    self.spawn_tool(turn, Arc::clone(&call.tool), call.ctx, call.input.clone());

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

        let started: Vec<usize> = running.values().map(|call| call.index).collect();
        let closed = matches!(ended, Some(End::Closed));
        let session = turn.session.clone();
        let mut results = Vec::with_capacity(calls.len());
        let mut looped = false;

        for ((index, call), answer) in calls.iter().enumerate().zip(answers) {
            let real = answer.is_some();
            let answer = answer.unwrap_or_else(|| {
                let when = if started.contains(&index) || asking == Some(index) {
                    "finished"
                } else {
                    "ran"
                };

                Answer::error(format!("cancelled before it {when}"))
            });

            // The loop guard (an arm of the eval) looks at each finished call in the order the model wrote them; the calls
            // all ran together, so a stop ends the turn after this reply, with every result in the history.
            let answer = if real && !looped {
                let is_error = answer.is_error;
                let (text, stop) = self.watch(turn, &call.name, &call.input, &call.raw, answer);

                looped = stop;

                Answer {
                    text,
                    is_error,
                    command_failed: false,
                }
            } else {
                answer
            };

            // An answer the calls gave is in the record. A cancel is an answer too; a pipe that closed is not: what never ended
            // has no result there, and a load tells the model its outcome is not known.
            if real || !closed {
                self.save(
                    &session,
                    Record::Result {
                        id: call.id.clone(),
                        content: answer.text.clone(),
                        is_error: answer.is_error,
                    },
                );
            }

            results.push(Block::ToolResult {
                id: call.id.clone(),
                content: answer.text,
                is_error: answer.is_error,
            });
        }

        if looped && ended.is_none() {
            ended = Some(End::Loop);
        }

        (results, ended)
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
