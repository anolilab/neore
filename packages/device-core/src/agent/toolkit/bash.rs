//! `bash`: one command, planned and run by the `actions` half as the chat-side `shell_run` is (sandbox required unless the
//! person turned that off, network off unless allowed), in the working folder of the session, with the confinement the
//! agent turns on. The model's own `cwd` is never read: the folder is the session's. What this adds is the output: a
//! long one is cut in the middle and kept whole in a file the model can read.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{json, Value};

use super::notes::{self, Exit, Fact};
use super::{refuse_in_plan_mode, text_arg, Toolkit};
use crate::actions::{self, cap_utf8, tail_utf8, RunAs, SHELL_MAX_TIMEOUT};
use crate::agent::tools::{Ctx, Ran};

/// How much of a command's output is captured at most; the rest is dropped and the result says so.
const CAPTURE_BYTES: usize = 8 * 1024 * 1024;
/// The most that goes back to the model; a longer output is cut in the middle (the head and the tail matter most).
pub(super) const INLINE_BYTES: usize = 30_000;

impl Toolkit {
    /// The command's answer, and whether the command failed (the loop guard reads that, not the text).
    pub(super) fn bash(
        &self,
        ctx: &Ctx,
        input: &Value,
        cancel: &AtomicBool,
        facts: &mut Vec<Fact>,
    ) -> Ran {
        match self.run_command(ctx, input, cancel, facts) {
            Ok((text, command_failed)) => Ran {
                result: Ok(text),
                command_failed,
            },
            Err(error) => Ran {
                result: Err(error),
                command_failed: false,
            },
        }
    }

    fn run_command(
        &self,
        ctx: &Ctx,
        input: &Value,
        cancel: &AtomicBool,
        facts: &mut Vec<Fact>,
    ) -> Result<(String, bool), String> {
        refuse_in_plan_mode(ctx)?;

        let active = self.active()?;
        let cwd = self.working(ctx)?;
        // Built here: only the command and the timeout are the model's.
        let mut call =
            json!({ "command": text_arg(input, "command")?, "cwd": cwd.to_string_lossy() });

        if let Some(timeout) = input.get("timeout").and_then(Value::as_u64) {
            call["timeoutSeconds"] = json!(timeout);
        }

        let planned = self.plan("shell_run", &call)?;
        // Taken before the cancel flag is read: a cancel sets the flag and then ends the group, so one of the two
        // sees every run that has not started yet.
        let owner = self.group.owner();

        // The folder as it is before the command, for the note on what the command changed (the arm `s2`). A cancel in
        // the middle of the walk is seen by the check below, which comes after it.
        let before = self
            .notes
            .as_ref()
            .map(|_| notes::snapshot(&cwd, &active.roots, active.scratch.path(), cancel));

        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }

        let outcome = actions::run_as(
            planned,
            &active.roots,
            Duration::from_secs(SHELL_MAX_TIMEOUT.as_secs()),
            None,
            RunAs {
                owner: Some(owner),
                output_cap: Some(CAPTURE_BYTES),
            },
        );
        let exit = exit_of(&outcome);

        // Ended non-zero, by a signal or at its timeout (the text says which; this is the fact itself).
        let failed = outcome.error.is_some() || outcome.exit_code != Some(0);
        // Scrubbed before it is cut, so a key that straddles the cut is not left whole in either half; the spill file
        // is written from this text as well.
        let (note, output) = match (outcome.error, outcome.output) {
            (Some(error), None) => return Err(error),
            // A command that was ended for taking too long.
            (Some(error), Some(output)) => (format!("{error} (the command was ended)\n"), output),
            (None, output) => (
                match outcome.exit_code {
                    Some(0) => String::new(),
                    Some(code) => format!("exit code {code}\n"),
                    None => "the command was ended by a signal\n".into(),
                },
                output.unwrap_or_default(),
            ),
        };

        // Only a command that started has a status and a change list; the second walk is made only if the first was.
        if let (Some(exit), Some(before)) = (exit, before) {
            facts.push(Fact::Command {
                exit,
                changes: notes::changes_between(before, || {
                    notes::snapshot(&cwd, &active.roots, active.scratch.path(), cancel)
                }),
            });
        }

        // Output cut at the capture limit may end inside a held key, which no scrub can see: what could be the start of one goes.
        let mut output = output;

        if outcome.truncated {
            let mut end = output.len() - self.scrubber.trailing_start(output.as_bytes());

            while !output.is_char_boundary(end) {
                end -= 1;
            }

            output.truncate(end);
        }

        let output = self.scrubber.scrub(&output);
        let mut text = note;

        if output.len() <= INLINE_BYTES {
            text.push_str(&output);
        } else {
            text.push_str(&cap_utf8(&output, INLINE_BYTES / 2).0);
            text.push_str(&format!(
                "\n[… {} bytes of output left out …]\n",
                output.len() - INLINE_BYTES
            ));
            text.push_str(tail_utf8(&output, INLINE_BYTES / 2));

            match self.keep_whole("bash", &output, cancel) {
                Ok(file) => text.push_str(&format!(
                    "\n[the whole output ({} bytes{}) is in {}; read it with read_file and an offset]",
                    output.len(),
                    if outcome.truncated {
                        ", cut at 8 MiB"
                    } else {
                        ""
                    },
                    file.display()
                )),
                Err(_) => text.push_str("\n[the whole output could not be saved]"),
            }
        }

        if text.is_empty() {
            text.push_str("(no output)");
        }

        Ok((text, failed))
    }
}

/// How a command ended, or `None` when it never started (a refusal, a failure to start): such a result has no status and
/// no changes to report.
fn exit_of(outcome: &actions::Outcome) -> Option<Exit> {
    match (outcome.exit_code, &outcome.error, &outcome.output) {
        (Some(code), None, _) => Some(Exit::Code(code)),
        (_, Some(_), None) => None,
        _ => Some(Exit::Ended),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outcome(
        exit_code: Option<i32>,
        error: Option<&str>,
        output: Option<&str>,
    ) -> actions::Outcome {
        actions::Outcome {
            error: error.map(str::to_owned),
            exit_code,
            output: output.map(str::to_owned),
            seen: None,
            status: "",
            truncated: false,
        }
    }

    #[test]
    fn a_command_that_never_started_has_no_exit_and_one_that_was_ended_has() {
        assert!(matches!(
            exit_of(&outcome(Some(0), None, Some(""))),
            Some(Exit::Code(0))
        ));
        assert!(matches!(
            exit_of(&outcome(Some(3), None, None)),
            Some(Exit::Code(3))
        ));
        // Ended by a signal, and ended for taking too long (an error with the output it had made).
        assert!(matches!(
            exit_of(&outcome(None, None, Some("x"))),
            Some(Exit::Ended)
        ));
        assert!(matches!(
            exit_of(&outcome(None, Some("timed out"), Some("x"))),
            Some(Exit::Ended)
        ));
        // A refusal, or a failure to start.
        assert!(exit_of(&outcome(None, Some("no sandbox"), None)).is_none());
    }
}
