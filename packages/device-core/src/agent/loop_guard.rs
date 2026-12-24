//! The loop guard (S6): a feature of the eval, **off unless `NEORE_AGENT_ARMS` names `s6`** (`Config::loop_guard`). It ends a
//! turn whose model keeps taking the same failing step, which would otherwise run to the cap of 50 model calls.
//!
//! **What counts.** Only a *failing* step: a tool that answered with an error, or a command that ran and ended non-zero, by
//! a signal or at its timeout (the shell tool says so with a typed flag, `Ran::command_failed`; its text is never parsed).
//! A step is *the same* when its tool, its arguments and its failure are the same, where
//!
//! - the **arguments** are the call's, with object keys sorted and every `path` spelled one way (a leading `./` dropped; on
//!   Windows also lower case and `/` for `\`), scrubbed of the agent's keys before they are hashed. A number is part of
//!   them, so paging through a file by `offset` is a different step each time;
//! - the **failure** is the set of the output's lines (the whole set, in no order, since tests print in any order), each
//!   without what changes between two identical runs: durations (`0.5s`, `12 ms`), clock times (`12:00:01`), dates and
//!   timestamps, long hex addresses, a thread id. Every other number is kept (an assertion's value, `line:column`, a count of
//!   errors), so any progress in the output makes another step. The path a failure quotes is spelled as the arguments' is.
//!   An output that always differs (a random name in it) is never found to repeat: a miss, never a false stop.
//!
//! **Repeat.** The same failing step again and again, whatever succeeded between the runs: the third is warned about on its
//! own result, the fifth ends the turn. A fix that works, or one that changes what the failure says, is another step and
//! starts the count again; an edit after which the same failure comes back does not.
//!
//! **Alternation.** One call (the same tool and arguments) that fails two ways in turn, A-B-A-B, whatever succeeded between
//! (an edit made, undone and made again is how two fixes undo each other): four in the pattern are warned about, six end the
//! turn. Two *different* calls that each keep failing the same way (a test run and a lint run) are not a pattern.
//!
//! Only 32-byte digests are kept, never an argument or an output, and nothing here prints.

use std::collections::{BTreeSet, VecDeque};

use serde_json::Value;
use sha2::{Digest, Sha256};

/// The identical failing step that is warned about, and the one that ends the turn.
const WARN_REPEAT: usize = 3;
const STOP_REPEAT: usize = 5;
/// The failing steps of an A-B-A-B pattern that are warned about, and the ones that end the turn.
const WARN_ALTERNATE: usize = 4;
const STOP_ALTERNATE: usize = 6;

/// Appended to the result of the third identical failing step.
const REPEAT_WARNING: &str = "[this is the third identical failing step; change approach]";
/// Appended to the result of the fourth failing step of an A-B-A-B pattern.
const ALTERNATE_WARNING: &str =
    "[the last four failing steps took turns between the same two failures; change approach]";
/// Appended to the result of the step that ends the turn.
pub(super) const STOPPED: &str = "[the turn was stopped here: repeating the same failing step]";
/// What the person reads in the transcript when the turn ends.
pub(super) const STOP_MESSAGE: &str = "\n\nI stopped here: I was repeating the same failing step. Tell me what to try instead, or how you want me to go on.";

type Key = [u8; 32];

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Verdict {
    Pass,
    /// Go on, with this note on the result.
    Warn(&'static str),
    Stop,
}

/// A call's arguments as the guard keys them: one text, and the spellings of the paths in it.
pub(super) struct Arguments {
    /// The normalised text; the caller scrubs it of the agent's keys before the guard sees it.
    pub(super) text: String,
    /// Each `path` as the model wrote it and as the guard spells it, where they differ.
    paths: Vec<(String, String)>,
}

impl Arguments {
    /// What the model sent when it could not be read as arguments (cut off, or not JSON): keyed as it is, so a model that
    /// sends the same broken call again is found, and one that sends another is not.
    pub(super) fn raw(text: String) -> Arguments {
        Arguments {
            text,
            paths: Vec::new(),
        }
    }
}

/// One finished call, as the guard reads it.
pub(super) struct Call<'a> {
    pub(super) tool: &'a str,
    pub(super) arguments: &'a Arguments,
    pub(super) result: &'a str,
    /// An error answer, or a command that ran and failed.
    pub(super) failed: bool,
}

/// A failing step: the call, and how it failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Step {
    call: Key,
    failure: Key,
}

/// What one turn has done so far. A new turn starts a new guard.
#[derive(Debug, Default)]
pub(super) struct LoopGuard {
    /// Paths are case-insensitive and either separator works (Windows).
    windows: bool,
    /// The newest failing steps, oldest first (calls that succeeded are not in it).
    steps: VecDeque<Step>,
}

impl LoopGuard {
    pub(super) fn new(windows: bool) -> LoopGuard {
        LoopGuard {
            windows,
            steps: VecDeque::new(),
        }
    }

    /// A call's arguments, keyed one way whatever order the model wrote its keys in or how it spelled a path.
    pub(super) fn arguments(&self, value: &Value) -> Arguments {
        let mut value = value.clone();
        let mut paths = Vec::new();

        spell_paths(&mut value, self.windows, &mut paths);

        Arguments {
            text: value.to_string(),
            paths,
        }
    }

    pub(super) fn observe(&mut self, call: &Call<'_>) -> Verdict {
        if !call.failed {
            return Verdict::Pass;
        }

        let step = Step {
            call: key_of(&[call.tool, &call.arguments.text]),
            failure: key_of(&[&failure_text(call.result, call.arguments, self.windows)]),
        };

        if self.steps.len() == STOP_ALTERNATE {
            self.steps.pop_front();
        }

        self.steps.push_back(step);

        let repeats = self
            .steps
            .iter()
            .rev()
            .take_while(|last| **last == step)
            .count();
        let turns = alternation(&self.steps);

        if repeats >= STOP_REPEAT || turns >= STOP_ALTERNATE {
            Verdict::Stop
        } else if repeats == WARN_REPEAT {
            Verdict::Warn(REPEAT_WARNING)
        } else if turns == WARN_ALTERNATE {
            Verdict::Warn(ALTERNATE_WARNING)
        } else {
            Verdict::Pass
        }
    }
}

/// How many of the newest failing steps are one call failing two ways in turn (0 when they are not).
fn alternation(steps: &VecDeque<Step>) -> usize {
    let count = steps.len();

    if count < 2
        || steps[count - 1].call != steps[count - 2].call
        || steps[count - 1] == steps[count - 2]
    {
        return 0;
    }

    let mut length = 2;

    while length < count && steps[count - 1 - length] == steps[count + 1 - length] {
        length += 1;
    }

    length
}

fn key_of(parts: &[&str]) -> Key {
    let mut hash = Sha256::new();

    for part in parts {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part.as_bytes());
    }

    hash.finalize().into()
}

/// A model's path as one spelling: a leading `./` is nothing, and where paths are case-insensitive and either separator
/// works (Windows) it is lower case with `/`.
fn normal_path(path: &str, windows: bool) -> String {
    let mut path = path.trim().to_owned();

    if windows {
        path = path.replace('\\', "/").to_lowercase();
    }

    while let Some(rest) = path.strip_prefix("./") {
        path = rest.to_owned();
    }

    path
}

/// Every `path` member of `value`, in any object of it, spelled as [`normal_path`] spells it; `paths` gets the old and the new
/// spelling of each that changed.
fn spell_paths(value: &mut Value, windows: bool, paths: &mut Vec<(String, String)>) {
    match value {
        Value::Object(map) => {
            for (name, member) in map.iter_mut() {
                match member {
                    Value::String(text) if name == "path" => {
                        let normal = normal_path(text, windows);

                        if *text != normal {
                            paths.push((std::mem::replace(text, normal.clone()), normal));
                        }
                    }
                    _ => spell_paths(member, windows, paths),
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                spell_paths(item, windows, paths);
            }
        }
        _ => {}
    }
}

/// How a call failed, as text to hash: the set of the output's lines without what changes between identical runs, with the
/// paths it quotes spelled as the arguments' are.
fn failure_text(result: &str, arguments: &Arguments, windows: bool) -> String {
    let lines: BTreeSet<String> = result
        .lines()
        .map(|line| {
            let mut line = if windows {
                line.to_lowercase().replace('\\', "/")
            } else {
                line.to_owned()
            };

            for (written, normal) in &arguments.paths {
                let written = if windows {
                    written.to_lowercase().replace('\\', "/")
                } else {
                    written.clone()
                };

                line = line.replace(&written, normal);
            }

            without_volatile(&line)
        })
        .filter(|line| !line.is_empty())
        .collect();

    lines.into_iter().collect::<Vec<_>>().join("\n")
}

/// A line without what is different on every run (see the module's doc), its spaces collapsed.
fn without_volatile(line: &str) -> String {
    let words: Vec<&str> = line.split_whitespace().collect();
    let mut kept: Vec<&str> = Vec::new();
    let mut index = 0;

    while index < words.len() {
        let word = words[index];
        let core = trimmed(word);
        let next = words.get(index + 1).map(|next| trimmed(next));

        index += 1;

        if is_duration(core) || is_clock(core) || is_timestamp(core) || is_address(core) {
            continue;
        }

        // `12 ms`: a number and its unit as two words.
        if is_decimal(core) && next.is_some_and(is_unit) {
            index += 1;

            continue;
        }

        // `thread 'name' (57749677) panicked`: the id of the thread that ran the test.
        if word.starts_with('(')
            && word.ends_with(')')
            && is_decimal(core)
            && kept.last().is_some_and(|last| last.ends_with('\''))
        {
            continue;
        }

        kept.push(word);

        // `duration_ms: 12.3`: a field that is a duration by its name.
        if core.ends_with("_ms") && next.is_some_and(is_decimal) {
            index += 1;
        }
    }

    kept.join(" ")
}

/// A word without the punctuation that surrounds it in a sentence.
fn trimmed(word: &str) -> &str {
    word.trim_matches(|c| {
        matches!(
            c,
            '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';' | ':' | '"' | '\''
        )
    })
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `12` or `0.5`.
fn is_decimal(text: &str) -> bool {
    match text.split_once('.') {
        Some((whole, fraction)) => is_digits(whole) && is_digits(fraction),
        None => is_digits(text),
    }
}

fn is_unit(word: &str) -> bool {
    matches!(
        word,
        "s" | "ms"
            | "us"
            | "µs"
            | "ns"
            | "sec"
            | "secs"
            | "second"
            | "seconds"
            | "millisecond"
            | "milliseconds"
    )
}

/// `0.5s`, `12ms`, `1m30s`: numbers each followed by a unit.
fn is_duration(word: &str) -> bool {
    let mut rest = word;

    loop {
        let whole = rest.bytes().take_while(u8::is_ascii_digit).count();

        if whole == 0 {
            return false;
        }

        let mut end = whole;

        if rest[end..].starts_with('.') {
            let fraction = rest[end + 1..]
                .bytes()
                .take_while(u8::is_ascii_digit)
                .count();

            if fraction == 0 {
                return false;
            }

            end += 1 + fraction;
        }

        rest = &rest[end..];

        let Some(unit) = ["ms", "µs", "us", "ns", "h", "m", "s"]
            .into_iter()
            .find(|unit| rest.starts_with(unit))
        else {
            return false;
        };

        rest = &rest[unit.len()..];

        if rest.is_empty() {
            return true;
        }
    }
}

/// `12:00:01` or `12:00:01.250`: hours, minutes and seconds (two fields are a line and a column, and stay).
fn is_clock(word: &str) -> bool {
    let parts: Vec<&str> = word.split(':').collect();

    parts.len() == 3
        && (1..=2).contains(&parts[0].len())
        && is_digits(parts[0])
        && parts[1].len() == 2
        && is_digits(parts[1])
        && parts[2].split_once('.').map_or_else(
            || parts[2].len() == 2 && is_digits(parts[2]),
            |(whole, fraction)| whole.len() == 2 && is_digits(whole) && is_digits(fraction),
        )
}

/// `2026-03-02` or `2026-03-02T12:00:01.250Z` (with an offset, too).
fn is_timestamp(word: &str) -> bool {
    let Some((date, time)) = word.split_at_checked(10) else {
        return false;
    };
    let parts: Vec<&str> = date.split('-').collect();

    if parts.len() != 3
        || parts[0].len() != 4
        || parts[1].len() != 2
        || parts[2].len() != 2
        || !parts.iter().all(|part| is_digits(part))
    {
        return false;
    }

    let Some(time) = time.strip_prefix('T') else {
        return time.is_empty();
    };
    let time = time.strip_suffix('Z').unwrap_or(time);
    let time = time
        .rfind(['+', '-'])
        .map_or(time, |offset| &time[..offset]);

    is_clock(time)
}

/// `0x7ffd5c0a1b2c`: an address, different on every run.
fn is_address(word: &str) -> bool {
    word.strip_prefix("0x")
        .is_some_and(|hex| hex.len() >= 6 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn guard() -> LoopGuard {
        LoopGuard::default()
    }

    /// A shell command's call, failing (`exit code` is only the text a command's answer starts with).
    fn run(guard: &mut LoopGuard, arguments: &Value, result: &str) -> Verdict {
        let arguments = guard.arguments(arguments);

        guard.observe(&Call {
            tool: "bash",
            arguments: &arguments,
            result,
            failed: true,
        })
    }

    fn same(guard: &mut LoopGuard, result: &str) -> Verdict {
        run(guard, &json!({ "command": "cargo test" }), result)
    }

    /// The verdicts of a run of results, each failing.
    fn verdicts(results: &[&str]) -> Vec<Verdict> {
        let mut guard = guard();

        results
            .iter()
            .map(|result| same(&mut guard, result))
            .collect()
    }

    /// A call that does not fail: a file edited, a command that ran well.
    fn succeeds(guard: &mut LoopGuard, tool: &str) -> Verdict {
        let arguments = guard.arguments(&json!({}));

        guard.observe(&Call {
            tool,
            arguments: &arguments,
            result: "done",
            failed: false,
        })
    }

    const BROKEN: &str = "exit code 1\nrunning 2 tests\ntest snaps_up ... FAILED\n";
    const WARNED: Verdict = Verdict::Warn(REPEAT_WARNING);

    #[test]
    fn the_third_identical_failing_step_is_warned_about_and_the_fifth_ends_the_turn() {
        assert_eq!(
            verdicts(&[BROKEN; 5]),
            [
                Verdict::Pass,
                Verdict::Pass,
                WARNED,
                Verdict::Pass,
                Verdict::Stop
            ]
        );
    }

    #[test]
    fn durations_clock_times_dates_and_addresses_are_not_part_of_a_failure() {
        let run = |n: u32| {
            format!(
                "exit code 1\nFAILED after 0.00{n}s at 12:00:0{n}: expected 5 weekdays, got 4\nran in {n}.5 ms ({n}ms) on 2026-03-0{n}T12:00:0{n}.25Z at 0x7ffd5c0a1b2{n}\nthread 'a' (5776{n}) panicked at src/lib.rs:5:9:\n"
            )
        };
        let results: Vec<String> = (1..=5).map(run).collect();
        let results: Vec<&str> = results.iter().map(String::as_str).collect();

        assert_eq!(verdicts(&results)[4], Verdict::Stop);
    }

    #[test]
    fn a_count_a_value_or_a_position_is_progress_and_the_turn_goes_on() {
        // One fix per edit: 10 problems, then 9, 8, 7, 6.
        let counts: Vec<String> = (6..=10)
            .rev()
            .map(|n| format!("exit code 1\n✖ {n} problems (2 errors, {n} warnings)\n"))
            .collect();
        let counts: Vec<&str> = counts.iter().map(String::as_str).collect();

        assert!(verdicts(&counts)
            .iter()
            .all(|verdict| *verdict == Verdict::Pass));

        // The value an assertion got.
        let values: Vec<String> = [7, 6, 3, 9, 4]
            .iter()
            .map(|n| format!("exit code 1\nAssertionError: {n} != 5\n"))
            .collect();
        let values: Vec<&str> = values.iter().map(String::as_str).collect();

        assert!(verdicts(&values)
            .iter()
            .all(|verdict| *verdict == Verdict::Pass));

        // The line and the column of a lint error: `12:34` is a position, not a time.
        let positions = [
            "exit code 1\n  12:34  error  no-unused\n",
            "exit code 1\n  12:35  error  no-unused\n",
        ];

        assert_eq!(verdicts(&positions), [Verdict::Pass, Verdict::Pass]);
    }

    #[test]
    fn a_different_failing_line_resets_the_count_and_one_failing_test_fewer_is_progress() {
        let down = "exit code 1\ntest snaps_down ... FAILED\n";

        assert_eq!(
            verdicts(&[BROKEN, BROKEN, down, down, down]),
            [
                Verdict::Pass,
                Verdict::Pass,
                Verdict::Pass,
                Verdict::Pass,
                WARNED
            ]
        );

        let two = "exit code 1\ntest a ... FAILED\ntest b ... FAILED\n";
        let swapped = "exit code 1\ntest b ... FAILED\ntest a ... FAILED\n";
        let one = "exit code 1\ntest a ... FAILED\n";

        // The same two failures in another order are the same step; one fewer is another.
        assert_eq!(
            verdicts(&[two, swapped, two, one, one, one]),
            [
                Verdict::Pass,
                Verdict::Pass,
                WARNED,
                Verdict::Pass,
                Verdict::Pass,
                WARNED
            ]
        );
    }

    #[test]
    fn the_whole_output_is_judged_not_its_first_lines() {
        // 230 errors, fixed from the last one in the sorted order: five different outputs.
        let errors = |count: usize| {
            (0..count)
                .map(|n| format!("error TS{n:04}: cannot find name\n"))
                .collect::<String>()
        };
        let steps: Vec<String> = (226..=230)
            .rev()
            .map(|count| format!("exit code 2\n{}", errors(count)))
            .collect();
        let steps: Vec<&str> = steps.iter().map(String::as_str).collect();

        assert!(verdicts(&steps)
            .iter()
            .all(|verdict| *verdict == Verdict::Pass));
    }

    #[test]
    fn a_different_exit_status_or_argument_is_a_different_step() {
        let mut guard = guard();

        for round in 0..6 {
            // Only a number in the arguments changes (paging): never a repeat.
            assert_eq!(
                run(&mut guard, &json!({ "offset": round }), BROKEN),
                Verdict::Pass
            );
        }

        let steps: Vec<String> = (1..8)
            .map(|code| format!("exit code {code}\nboom\n"))
            .collect();
        let steps: Vec<&str> = steps.iter().map(String::as_str).collect();

        assert!(verdicts(&steps)
            .iter()
            .all(|verdict| *verdict == Verdict::Pass));
    }

    #[test]
    fn names_that_differ_only_by_their_digit_are_different_steps() {
        let steps: Vec<String> = (1..=6)
            .map(|n| format!("exit code 1\ntest_{n} ... FAILED\n"))
            .collect();
        let steps: Vec<&str> = steps.iter().map(String::as_str).collect();

        assert!(verdicts(&steps)
            .iter()
            .all(|verdict| *verdict == Verdict::Pass));
    }

    #[test]
    fn a_call_that_succeeds_in_between_does_not_hide_a_repeat() {
        let mut guard = guard();
        let seen: Vec<Verdict> = ["edit_file", "read_file", "bash"]
            .iter()
            .cycle()
            .take(5)
            .map(|between| {
                let verdict = same(&mut guard, BROKEN);

                assert_eq!(succeeds(&mut guard, between), Verdict::Pass);

                verdict
            })
            .collect();

        assert_eq!(
            seen,
            [
                Verdict::Pass,
                Verdict::Pass,
                WARNED,
                Verdict::Pass,
                Verdict::Stop
            ]
        );
    }

    #[test]
    fn a_call_that_did_not_fail_is_never_counted_whatever_its_text_says() {
        let mut guard = guard();
        let arguments = guard.arguments(&json!({ "command": "echo \"exit code $?\"" }));

        for _ in 0..8 {
            let verdict = guard.observe(&Call {
                tool: "bash",
                arguments: &arguments,
                result: "exit code 0\n",
                failed: false,
            });

            assert_eq!(verdict, Verdict::Pass);
        }
    }

    #[test]
    fn one_call_failing_two_ways_in_turn_is_warned_about_at_four_steps_and_stopped_at_six() {
        let (a, b) = (
            "exit code 1\ntest snaps_up ... FAILED\n",
            "exit code 1\ntest snaps_down ... FAILED\n",
        );

        assert_eq!(
            verdicts(&[a, b, a, b, a, b]),
            [
                Verdict::Pass,
                Verdict::Pass,
                Verdict::Pass,
                Verdict::Warn(ALTERNATE_WARNING),
                Verdict::Pass,
                Verdict::Stop
            ]
        );

        // The edits that make the change and undo it between the runs do not hide it.
        let mut guard = guard();
        let seen: Vec<Verdict> = [a, b, a, b, a, b]
            .iter()
            .map(|result| {
                succeeds(&mut guard, "edit_file");

                same(&mut guard, result)
            })
            .collect();

        assert_eq!(seen[3], Verdict::Warn(ALTERNATE_WARNING));
        assert_eq!(seen[5], Verdict::Stop);
    }

    #[test]
    fn two_different_commands_that_each_keep_failing_are_not_a_pattern() {
        let mut guard = guard();

        for _ in 0..4 {
            assert_ne!(
                run(
                    &mut guard,
                    &json!({ "command": "npm test" }),
                    "exit code 1\ntests failed\n"
                ),
                Verdict::Stop
            );
            assert_ne!(
                run(
                    &mut guard,
                    &json!({ "command": "npm run lint" }),
                    "exit code 1\nlint failed\n"
                ),
                Verdict::Stop
            );
        }
    }

    #[test]
    fn a_run_of_failures_that_keep_changing_is_never_stopped() {
        let words = ["one", "two", "three", "four", "one", "five", "six", "seven"];
        let steps: Vec<String> = words
            .iter()
            .map(|word| format!("exit code 1\nboom {word}\n"))
            .collect();
        let steps: Vec<&str> = steps.iter().map(String::as_str).collect();

        assert!(verdicts(&steps)
            .iter()
            .all(|verdict| *verdict == Verdict::Pass));
    }

    #[test]
    fn two_spellings_of_a_path_are_one_step_in_the_arguments_and_in_the_failure() {
        let mut guard = guard();
        let spelled = ["./missing.txt", "missing.txt"];
        let seen: Vec<Verdict> = (0..5)
            .map(|round| {
                let path = spelled[round % 2];
                let arguments = guard.arguments(&json!({ "path": path }));

                guard.observe(&Call {
                    tool: "read_file",
                    arguments: &arguments,
                    result: &format!("/work/{path}: no such file"),
                    failed: true,
                })
            })
            .collect();

        assert_eq!(
            seen,
            [
                Verdict::Pass,
                Verdict::Pass,
                WARNED,
                Verdict::Pass,
                Verdict::Stop
            ]
        );
    }

    #[test]
    fn on_windows_a_path_is_one_name_in_either_case_and_with_either_separator() {
        let mut guard = LoopGuard::new(true);
        let spelled = ["Src\\Main.rs", ".\\src/main.rs", "SRC/MAIN.RS"];
        let seen: Vec<Verdict> = (0..5)
            .map(|round| {
                let path = spelled[round % 3];
                let arguments = guard.arguments(&json!({ "path": path }));

                guard.observe(&Call {
                    tool: "read_file",
                    arguments: &arguments,
                    result: &format!("C:\\work\\{path}: access is denied"),
                    failed: true,
                })
            })
            .collect();

        assert_eq!(seen[4], Verdict::Stop);

        // Elsewhere a case is a difference.
        let guard = self::guard();

        assert_ne!(
            guard.arguments(&json!({ "path": "Src/Main.rs" })).text,
            guard.arguments(&json!({ "path": "src/main.rs" })).text
        );
        // Only a `path` is a path.
        assert_ne!(
            LoopGuard::new(true)
                .arguments(&json!({ "command": "Echo A" }))
                .text,
            LoopGuard::new(true)
                .arguments(&json!({ "command": "echo a" }))
                .text
        );
    }

    #[test]
    fn a_call_that_could_not_be_read_is_keyed_on_what_was_sent() {
        let mut guard = guard();
        let sent = |text: &str| Arguments::raw(text.to_owned());
        let mut call = |arguments: &Arguments| {
            guard.observe(&Call {
                tool: "write_file",
                arguments,
                result: "this call was cut off by the output limit",
                failed: true,
            })
        };

        // Five different files, each cut off: five steps. The same broken call five times: a loop.
        for file in ["a", "b", "c", "d", "e"] {
            assert_eq!(
                call(&sent(&format!(r#"{{"path":"{file}","content":"x"#))),
                Verdict::Pass
            );
        }

        let same = sent(r#"{"path":"z","content":"x"#);
        let seen: Vec<Verdict> = (0..5).map(|_| call(&same)).collect();

        assert_eq!(seen[4], Verdict::Stop);
    }

    #[test]
    fn a_guard_holds_digests_and_nothing_of_the_call() {
        let mut guard = guard();

        run(
            &mut guard,
            &json!({ "command": "curl -H sk-secret-value" }),
            "exit code 1\nsk-secret-value rejected\n",
        );

        let shown = format!("{guard:?}");

        assert!(!shown.contains("secret"), "{shown}");
        assert!(!shown.contains("curl"), "{shown}");
    }
}
