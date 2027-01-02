//! `shell_run` with background jobs (`jobs.rs`), and the two tools that read and stop them. Only a call whose signed
//! envelope says the backend can stop jobs (`shellJobs`) takes this path; any other runs as it always did, and its
//! command is stopped at the timeout.

use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::{usable_pairing, DeviceState, Outcome};
use crate::actions::{self, cap_utf8, now_ms, Action, JobCall, Worded, MAX_OUTPUT_BYTES};
use crate::envelope::{self, CallEnvelope, Domain, Signed};
use crate::jobs::{Start, Wake, WAKE_DEFAULT_LIFETIME, WAKE_LIFETIME};

pub(super) const READ_TOOL: &str = "shell_job_output";
pub(super) const STOP_TOOL: &str = "shell_job_stop";
/// The longest a read waits for a job to end.
const MAX_READ_WAIT: Duration = Duration::from_secs(120);
/// How long a command started in the background is watched for failing at once.
const START_WAIT: Duration = Duration::from_secs(2);
/// Kept free before a call expires, so its result still arrives in time.
const ANSWER_MARGIN: Duration = Duration::from_secs(10);
/// Room left in a result for the line that names the job.
const NOTE_ROOM: usize = 512;

/// The job tools of this computer's manifest. Their presence is also how the backend knows it can ask for jobs.
pub(super) fn tools() -> [Value; 2] {
    let job = json!({ "type": "string", "description": "The job id shell_run returned" });

    [
        json!({ "name": READ_TOOL, "kind": "shell", "readOnly": true,
            "description": "Return the new output of a shell command that is running in the background, and whether it ended. Set waitSeconds to wait for it to end instead of asking repeatedly.",
            "inputSchema": { "type": "object", "properties": { "jobId": job,
                "waitSeconds": { "type": "integer", "minimum": 0, "maximum": MAX_READ_WAIT.as_secs() } }, "required": ["jobId"] } }),
        json!({ "name": STOP_TOOL, "kind": "shell", "readOnly": false,
            "description": "Stop a shell command that is running in the background.",
            "inputSchema": { "type": "object", "properties": { "jobId": job }, "required": ["jobId"] } }),
    ]
}

/// What the `shell_run` tool says about background commands.
pub(super) const RUN_NOTE: &str = " A command still running at its timeout may keep running in the background: the result then names a job id for shell_job_output and shell_job_stop. A background command stops after 30 minutes, or after 10 minutes without a read. Set background to true to start one that way (a server, a watcher): it can then keep running after your answer, for up to 12 hours, but may still stop after 10 minutes without a read, so read its output before you rely on it.";

/// The inputs of `shell_run` that ask for a wake. The backend takes them out for a run that may not be woken.
pub(super) fn wake_inputs() -> [(&'static str, Value); 2] {
    [
        (
            "wake",
            json!({ "type": "boolean", "description": "Set to true for a long command whose result you need, such as a build or a test run: it runs in the background and, when it ends, this chat is woken once with its exit code and last output. Then finish your answer; do not wait for it or poll it. The woken reply has no tools. At most 2 such commands per chat." }),
        ),
        (
            "wakeMinutes",
            json!({ "type": "integer", "minimum": 1, "maximum": WAKE_LIFETIME.as_secs() / 60, "description": "With wake: how long the command may run before it is stopped and reported. Default 30." }),
        ),
    ]
}

pub(super) fn plan(tool: &str, input: &Value) -> Option<Result<Action, String>> {
    let id = input
        .get("jobId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let call = match tool {
        READ_TOOL => id.map(|id| JobCall::Read {
            id,
            wait: Duration::from_secs(
                input
                    .get("waitSeconds")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
            )
            .min(MAX_READ_WAIT),
        }),
        // `all` is the backend's own stop of a run; the tool's schema asks for an id.
        STOP_TOOL if input.get("all").and_then(Value::as_bool) == Some(true) => {
            Some(JobCall::StopChat)
        }
        STOP_TOOL => id.map(|id| JobCall::Stop { id }),
        _ => return None,
    };

    Some(
        call.map(Action::Job)
            .ok_or_else(|| "jobId is required".to_owned()),
    )
}

fn in_background(input: &Value) -> bool {
    input.get("background").and_then(Value::as_bool) == Some(true)
}

fn asks_wake(input: &Value) -> bool {
    input.get("wake").and_then(Value::as_bool) == Some(true)
}

/// The wake the call gets: it asked, and the backend signed that it takes the report.
fn wake_of(call: &CallEnvelope) -> Option<Wake> {
    if !(call.shell_jobs && call.shell_wake && asks_wake(&call.input)) {
        return None;
    }

    let limit = call
        .input
        .get("wakeMinutes")
        .and_then(Value::as_u64)
        .map_or(WAKE_DEFAULT_LIFETIME, |minutes| {
            Duration::from_secs(minutes.clamp(1, WAKE_LIFETIME.as_secs() / 60) * 60)
        });

    Some(Wake {
        call_id: call.call_id.clone(),
        limit,
    })
}

/// The prompt's text for a `shell_run` that may stay running.
pub(super) fn detail(action: &Action, call: &CallEnvelope) -> Worded {
    Some(call)
        .filter(|call| call.shell_jobs && call.thread_id.is_some())
        .and_then(|call| match wake_of(call) {
            Some(wake) => action.wake_detail(wake.limit),
            None => action.background_detail(in_background(&call.input)),
        })
        .unwrap_or_else(|| action.detail())
}

impl DeviceState {
    /// Runs an approved action that concerns jobs; any other comes back to run as usual.
    #[allow(clippy::result_large_err)]
    pub(super) fn run_job_action(
        &self,
        action: Action,
        call: &CallEnvelope,
        epoch: u64,
        deadline: Instant,
        decision: &'static str,
    ) -> Result<Outcome, Action> {
        let Some(thread) = call.thread_id.as_deref() else {
            return match action {
                Action::Job(_) => Ok(Outcome::failed(decision, crate::jobs::NO_SUCH_JOB)),
                other => Err(other),
            };
        };
        let left = deadline
            .saturating_duration_since(Instant::now())
            .saturating_sub(ANSWER_MARGIN);

        match action {
            Action::Job(JobCall::Read { id, wait }) => {
                Ok(self.read_job(thread, &id, wait.min(left), decision))
            }
            Action::Job(JobCall::Stop { id }) => Ok(match self.jobs.stop(thread, &id) {
                Ok(()) => self.read_job(thread, &id, Duration::ZERO, decision),
                Err(error) => Outcome::failed(decision, error),
            }),
            Action::Job(JobCall::StopChat) => {
                let stopped = self.jobs.stop_thread(thread, call.issued_at);

                Ok(Outcome::of(
                    decision,
                    actions::Outcome::completed(format!("stopped {stopped} commands")),
                ))
            }
            Action::Shell {
                command,
                cwd,
                sandbox,
                timeout,
                ..
            } if call.shell_jobs => {
                let wake = wake_of(call);
                let wakes = wake.is_some();
                let background = wakes || in_background(&call.input);
                let start = Start {
                    wake,
                    background,
                    command: &command,
                    cwd: &cwd,
                    epoch,
                    issued_at: call.issued_at,
                    sandbox: sandbox.as_ref(),
                    thread,
                };
                let (id, terminal, stopped) = match self.jobs.start(&start) {
                    Ok(started) => started,
                    Err(error) => return Ok(Outcome::failed(decision, error)),
                };
                let wait = if background { START_WAIT } else { timeout }.min(left);
                let ended = terminal.wait(wait);
                let read = terminal.read_from(0, MAX_OUTPUT_BYTES - NOTE_ROOM);
                let mut output = String::from_utf8_lossy(&read.bytes).into_owned();
                let mut outcome = Outcome::of(decision, actions::Outcome::completed(String::new()));

                outcome.truncated =
                    read.from > 0 || read.total > read.from + read.bytes.len() as u64;

                // Killed from outside: not a command that ended, whatever its exit looks like.
                if let Some(reason) = stopped.get() {
                    outcome.status = "failed";
                    outcome.error = Some(format!("stopped: {reason}"));
                } else if let Some(exit) = ended {
                    self.jobs.forget(&id);
                    outcome.exit_code = exit.exit_code;
                } else {
                    match self.jobs.keep(&id, read.from + read.bytes.len() as u64) {
                        Ok(()) => {
                            let waking = if wakes {
                                "; when it ends this chat is woken once with the result, so do not wait for it"
                            } else if asks_wake(&call.input) {
                                "; this chat will not be woken when it ends"
                            } else {
                                ""
                            };

                            add_note(&mut output, &format!(
                                "[still running in the background as job {id}{waking}; read new output with {READ_TOOL}, stop it with {STOP_TOOL}]"
                            ));
                            outcome.job = Some((id, true));
                        }
                        // Stopped at its timeout, as a command that cannot run in the background always is.
                        Err(why) => {
                            self.jobs.forget(&id);
                            outcome.status = "failed";
                            outcome.error = Some(match why {
                                Some(why) => format!("stopped after {} s: {why}", wait.as_secs()),
                                None => format!("stopped after {} s", wait.as_secs()),
                            });
                        }
                    }
                }

                outcome.output = Some(output);

                Ok(outcome)
            }
            other => Err(other),
        }
    }

    /// The ends of the commands that wake their chat which the backend has not taken, each signed for it, with its job id.
    pub fn shell_wake_reports(&self) -> Vec<(String, Signed)> {
        let Ok(pairing) = usable_pairing(&self.settings()) else {
            return Vec::new();
        };

        self.jobs
            .wake_reports()
            .into_iter()
            .map(|ended| {
                let payload = json!({
                    "v": 1, "kind": "job_end", "deviceId": pairing.device_id, "issuedAt": now_ms(),
                    "callId": ended.call_id, "jobId": ended.job_id, "threadId": ended.thread,
                    "exitCode": ended.exit_code, "reason": ended.reason, "endedSecondsAgo": ended.ended_seconds_ago,
                    "output": ended.output, "truncated": ended.truncated,
                });

                (
                    ended.job_id,
                    envelope::sign_value(&pairing.secret, Domain::JobEnd, &payload),
                )
            })
            .collect()
    }

    /// The backend took the end of this command: it is not told again.
    pub fn settle_shell_wake_report(&self, job_id: &str) {
        self.jobs.settle_wake(job_id);
    }

    fn read_job(&self, thread: &str, id: &str, wait: Duration, decision: &'static str) -> Outcome {
        match self
            .jobs
            .read(thread, id, wait, MAX_OUTPUT_BYTES - NOTE_ROOM)
        {
            Ok(read) => {
                // The model sees only the output, so the output says whether the command still runs.
                let mut output = read.output;

                add_note(
                    &mut output,
                    if read.running {
                        "[still running]"
                    } else {
                        "[ended]"
                    },
                );

                let mut outcome = Outcome::of(decision, actions::Outcome::completed(output));

                outcome.exit_code = read.exit_code;
                outcome.truncated = read.truncated;
                outcome.job = Some((id.to_owned(), read.running));
                outcome
            }
            Err(error) => Outcome::failed(decision, error),
        }
    }
}

/// Ends `output` with a line of our own. The output is cut first: bytes that are not UTF-8 grow when decoded, and the
/// result's cap must not take the note.
fn add_note(output: &mut String, note: &str) {
    let (mut kept, _) = cap_utf8(output, MAX_OUTPUT_BYTES - NOTE_ROOM);

    if !kept.is_empty() && !kept.ends_with('\n') {
        kept.push('\n');
    }

    kept.push_str(note);
    *output = kept;
}

#[cfg(all(test, unix))]
mod tests {
    use std::sync::mpsc::channel;
    use std::sync::Arc;

    use super::*;
    use crate::actions::now_ms;
    use crate::engine::{Event, SettingsUpdate};
    use crate::envelope::{sign_value, Domain};
    use crate::store::{self, Pairing, Settings};
    use crate::test_dir::TestDir;

    #[test]
    fn a_command_past_its_timeout_stays_running_only_for_a_backend_that_can_stop_it() {
        crate::store::test_keychain::install();

        let dir = TestDir::at("device-shell-jobs");
        std::fs::create_dir_all(&dir).unwrap();
        let secret = "0123456789abcdef".repeat(4);

        store::save(
            &dir.join("device.json"),
            &Settings {
                pairing: Some(Pairing {
                    account_label: "me".into(),
                    device_id: "dev1".into(),
                    secret: secret.clone(),
                }),
                roots: vec![dir.canonicalize().unwrap().to_string_lossy().into_owned()],
                allow_unsandboxed_shell: true,
                ..Settings::default()
            },
        )
        .unwrap();

        let (events, received) = channel();
        let state = Arc::new(DeviceState::new(
            &dir,
            Box::new(move |event| {
                let _ = events.send(event);
            }),
        ));
        let person = Arc::clone(&state);
        let prompts = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = Arc::clone(&prompts);

        std::thread::spawn(move || {
            while let Ok(event) = received.recv() {
                if let Event::Prompt { prompt } = event {
                    seen.lock().unwrap().push(prompt.id);
                    person.prompt_answer(prompt.id, "once").unwrap();
                }
            }
        });

        let mut calls = 0;
        let takes_wake = std::cell::Cell::new(false);
        let mut run = |tool: &str, input: Value, jobs: bool| -> Value {
            calls += 1;

            let signed = sign_value(
                &secret,
                Domain::Call,
                &json!({
                    "v": 1, "kind": "call", "callId": format!("c{calls}"), "deviceId": "dev1", "tool": tool,
                    "input": input, "threadId": "t1", "threadTitle": "T", "taintedBy": [], "shellJobs": jobs, "shellWake": takes_wake.get(),
                    "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": format!("n{calls}"),
                }),
            );

            serde_json::from_str(&state.execute(&signed).unwrap().payload).unwrap()
        };
        let command = json!({ "command": "echo hi; sleep 60", "timeoutSeconds": 1 });

        let killed = run("shell_run", command.clone(), false);

        assert_eq!(killed["error"], "stopped after 1 s");
        assert_eq!(state.running_jobs(), 0);

        let kept = run("shell_run", command, true);
        let id = kept["job"]["id"].as_str().unwrap().to_owned();

        assert_eq!(kept["status"], "completed");
        assert!(kept["output"]
            .as_str()
            .unwrap()
            .starts_with("hi\n[still running"));
        assert_eq!(kept["job"]["running"], true);

        let read = run(READ_TOOL, json!({ "jobId": id }), true);

        assert_eq!(
            (read["output"].as_str(), read["decision"].as_str()),
            (Some("[still running]"), Some("rule"))
        );
        assert_eq!(prompts.lock().unwrap().len(), 2, "a read asks nothing");

        for _ in 1..crate::jobs::MAX_RUNNING {
            let started = run(
                "shell_run",
                json!({ "command": "sleep 60", "background": true }),
                true,
            );

            assert_eq!(started["job"]["running"], true);
        }

        // Only those asked to start in the background are servers.
        assert_eq!(state.shell_servers().len(), crate::jobs::MAX_RUNNING - 1);
        assert!(state
            .shell_servers()
            .iter()
            .all(|(_, chat, _)| chat == "t1"));

        let refused = run(
            "shell_run",
            json!({ "command": "sleep 60", "background": true }),
            true,
        );

        assert_eq!(refused["status"], "failed");
        assert_eq!(state.running_jobs(), crate::jobs::MAX_RUNNING);

        let update = |value: Value| {
            state
                .settings_update(serde_json::from_value::<SettingsUpdate>(value).unwrap())
                .unwrap();
        };
        let other = TestDir::new("device-shell-jobs-other");

        update(json!({ "roots": [dir.to_path_buf(), other.to_path_buf()] }));
        assert_eq!(
            state.running_jobs(),
            crate::jobs::MAX_RUNNING,
            "a folder added stops nothing"
        );

        // The folder they were approved under is unshared.
        update(json!({ "roots": [] }));

        assert_eq!(state.running_jobs(), 0);
        assert_eq!(
            run(READ_TOOL, json!({ "jobId": id }), true)["status"],
            "failed"
        );

        update(json!({ "roots": [dir.to_path_buf()] }));

        // A backend that does not sign for it: the command is kept as any other and the model is told so.
        let quiet = run(
            "shell_run",
            json!({ "command": "sleep 60", "wake": true, "background": true }),
            true,
        );

        assert!(quiet["output"]
            .as_str()
            .unwrap()
            .contains("this chat will not be woken"));
        assert!(state.shell_servers().iter().all(|(_, _, wake)| !wake));

        takes_wake.set(true);

        let woken = run(
            "shell_run",
            json!({ "command": "sleep 3; echo built", "wake": true }),
            true,
        );

        assert!(woken["output"]
            .as_str()
            .unwrap()
            .contains("this chat is woken once"));

        let deadline = Instant::now() + Duration::from_secs(30);
        let (job, signed) = loop {
            if let Some(report) = state.shell_wake_reports().pop() {
                break report;
            }

            assert!(Instant::now() < deadline, "no report");
            std::thread::sleep(Duration::from_millis(100));
        };
        let report: Value = serde_json::from_str(&signed.payload).unwrap();

        assert!(envelope::verify(
            &secret,
            Domain::JobEnd,
            &signed.payload,
            &signed.signature
        ));
        assert_eq!(
            (&report["kind"], &report["deviceId"], &report["threadId"]),
            (&json!("job_end"), &json!("dev1"), &json!("t1"))
        );
        assert_eq!(report["callId"], woken["callId"]);
        assert_eq!(report["jobId"], woken["job"]["id"]);
        assert_eq!(
            (&report["exitCode"], &report["output"]),
            (&json!(0), &json!("built\n"))
        );
        state.settle_shell_wake_report(&job);
        assert!(state.shell_wake_reports().is_empty());
        state.stop_jobs();
    }
}
