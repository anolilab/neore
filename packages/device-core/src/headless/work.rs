//! The work of a paired machine (`neore-host run`): it asks the backend every few seconds, says it is online and what it
//! offers, takes the calls signed for it, judges them ([`Service::judge`], then the owner's [`Rules`]), runs what may run
//! and sends the signed result. It only connects out.
//!
//! A call is run at most once: its nonce is on disk before it starts. The backend may hand one out again (the answer
//! that carried it was lost, or this program restarted while it ran), and what is refused then as used is given back
//! with that reason, so the chat is told at once instead of waiting for the deadline.
//!
//! What it logs is fixed text, a call's id, its tool and how it ended: never a path, an input, an output or an address.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, Scope};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use super::client::{Answer, Backoff, Client};
use super::rules::Rules;
use super::serve::{Accepted, Service};
use crate::actions::now_ms;
use crate::engine::{progress_report, sign_result, Outcome};
use crate::envelope::{sign_value, Domain, Signed, BACKEND_PROTOCOL_VERSION};
use crate::host::{run_request_owned, RunParams};
use crate::sandbox::{self, Support};
use crate::shell::Group;

/// The backend says how soon to ask again; these bound what it may say.
const MIN_POLL: Duration = Duration::from_millis(250);
const MAX_POLL: Duration = Duration::from_secs(15);

/// How far apart attempts may get while the backend cannot be reached, and while it answers that it will not serve.
const UNREACHABLE_CAP: Duration = Duration::from_secs(60);
const NOT_SERVED_CAP: Duration = Duration::from_secs(5 * 60);

/// The backend takes a signature this far from its own clock (`DEVICE_SIGNATURE_WINDOW_MS`, ten minutes); from a little
/// less on, a refusal is blamed on the clock.
const CLOCK_WINDOW_MS: u64 = 9 * 60 * 1000;

/// Refusals in a row before the machine takes it that it is not paired any more: one could be a deployment's hiccup.
const FINAL_REFUSALS: u32 = 4;

/// After a stop is asked for: how long a running call may go on, and until when its result is sent. The service units
/// allow for both and for one request in flight (`service.rs`, 60 seconds).
const STOP_GRACE: Duration = Duration::from_secs(10);
const STOP_REPORTS: Duration = Duration::from_secs(25);

/// The backend refuses a longer result document (`MAX_RESULT_PAYLOAD_CHARS`): 64 KiB of output can grow past it when
/// it is mostly control characters.
const MAX_RESULT_DOCUMENT: usize = 128 * 1024;

const STOPPING: &str = "the service on this machine was stopped before the action was done";
const RESTARTED: &str =
    "the service on this machine restarted while it had this action, so it may or may not have run";

/// How the work ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Ending {
    /// It was asked to stop.
    Stopped,
    /// The backend no longer knows this machine: the owner removed it.
    Unpaired,
}

/// Asked for by a signal, seen by every wait.
#[derive(Default)]
pub struct Stop {
    at: Mutex<Option<Instant>>,
    wake: Condvar,
}

impl Stop {
    /// `false` when a stop had been asked for already.
    pub fn request(&self) -> bool {
        let mut at = self.at.lock().unwrap();
        let first = at.is_none();

        if first {
            *at = Some(Instant::now());
            self.wake.notify_all();
        }

        first
    }

    fn at(&self) -> Option<Instant> {
        *self.at.lock().unwrap()
    }

    /// Waits `duration`, or until a stop is asked for; not at all when one was.
    fn wait(&self, duration: Duration) {
        let at = self.at.lock().unwrap();

        drop(
            self.wake
                .wait_timeout_while(at, duration, |at| at.is_none())
                .unwrap(),
        );
    }

    /// The time left to send results in, which has no end until a stop is asked for.
    fn time_to_report(&self) -> Duration {
        self.at().map_or(Duration::MAX, |at| {
            STOP_REPORTS.saturating_sub(at.elapsed())
        })
    }
}

/// A call that is running, or whose result is being sent.
#[derive(Default)]
struct Running {
    /// Set before the group is killed, for a call that has not started its command yet.
    ended: AtomicBool,
    group: Group,
}

impl Running {
    fn end(&self) {
        self.ended.store(true, Ordering::SeqCst);
        self.group.kill_all();
    }
}

type Calls = Mutex<HashMap<String, Arc<Running>>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Handed {
    again: bool,
    call_id: String,
    envelope: String,
    signature: String,
}

/// The backend's answer to a `sync`, besides what [`Machine::sync`] reads of it about the manifest.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Synced {
    calls: Vec<Handed>,
    ended: Vec<String>,
    poll_ms: u64,
}

pub struct Machine<'a> {
    pub client: Client<'a>,
    pub device_id: &'a str,
    /// The pairing folder, which holds the rules.
    pub dir: &'a Path,
    pub log: &'a (dyn Fn(&str) + Sync),
    pub name: &'a str,
    pub secret: &'a str,
    pub stop: &'a Stop,
}

/// What the poll loop remembers between two requests.
#[derive(Default)]
struct Session {
    /// The tools the backend holds, as this run last sent them.
    acknowledged: Option<Vec<Value>>,
    backoff: Backoff,
    /// Sign the next manifest after this time: the backend refuses one that is not newer than the one it has.
    manifest_after: u64,
    refusals: u32,
    /// The last state that was logged, so a state is told once, not on every poll.
    told: String,
}

impl Machine<'_> {
    /// Serves until a stop or an unpairing. Every call it took is finished or ended, and reported, when it returns.
    pub fn serve(&self, service: &mut Service) -> Ending {
        let calls = Calls::default();
        let support = sandbox::support();

        thread::scope(|scope| {
            let ending = self.poll(scope, service, &calls, &support);
            // An unpaired machine may not go on with anything; a stopped one finishes what is nearly done.
            let deadline = match ending {
                Ending::Stopped => self.stop.at().map(|at| at + STOP_GRACE),
                Ending::Unpaired => None,
            };

            while deadline.is_some_and(|deadline| Instant::now() < deadline)
                && !calls.lock().unwrap().is_empty()
            {
                thread::sleep(Duration::from_millis(50));
            }

            for call in calls.lock().unwrap().values() {
                call.end();
            }

            ending
        })
    }

    fn poll<'scope, 'env>(
        &'env self,
        scope: &'scope Scope<'scope, 'env>,
        service: &mut Service,
        calls: &'env Calls,
        support: &'env Support,
    ) -> Ending {
        let mut session = Session::default();

        while self.stop.at().is_none() {
            let wait = match self.sync(&mut session, calls, support) {
                Answer::Done(body) => {
                    session.backoff.reset();
                    session.refusals = 0;

                    match serde_json::from_value::<Synced>(body) {
                        Ok(synced) => {
                            self.tell(&mut session, "online");

                            let wait = Duration::from_millis(synced.poll_ms);

                            for id in &synced.ended {
                                if let Some(call) = calls.lock().unwrap().get(id) {
                                    call.end();
                                }
                            }

                            for handed in synced.calls {
                                self.take(scope, service, calls, support, handed);
                            }

                            wait.clamp(MIN_POLL, MAX_POLL)
                        }
                        Err(_) => {
                            self.tell(
                                &mut session,
                                "the backend's answer could not be read; this version of neore-host may be too old",
                            );
                            session.backoff.next(NOT_SERVED_CAP)
                        }
                    }
                }
                Answer::Refused { server_now }
                    if server_now.abs_diff(now_ms()) > CLOCK_WINDOW_MS =>
                {
                    self.tell(
                        &mut session,
                        "this machine's clock is too far from the backend's, so its requests are refused; set the date and time",
                    );
                    session.backoff.next(UNREACHABLE_CAP)
                }
                Answer::Refused { .. } => {
                    session.refusals += 1;

                    if session.refusals >= FINAL_REFUSALS {
                        return Ending::Unpaired;
                    }

                    session.backoff.next(UNREACHABLE_CAP)
                }
                Answer::NotServed => {
                    self.tell(
                        &mut session,
                        "the backend does not serve machines paired by code; asking again now and then",
                    );
                    session.backoff.next(NOT_SERVED_CAP)
                }
                Answer::Malformed => {
                    self.tell(
                        &mut session,
                        "the backend does not take this request; this version of neore-host may be too old",
                    );
                    session.backoff.next(NOT_SERVED_CAP)
                }
                Answer::Unreachable => {
                    self.tell(&mut session, "the backend cannot be reached; trying again");
                    session.backoff.next(UNREACHABLE_CAP)
                }
            };

            self.stop.wait(wait);
        }

        Ending::Stopped
    }

    fn tell(&self, session: &mut Session, state: &str) {
        if session.told != state {
            session.told = state.to_owned();
            (self.log)(state);
        }
    }

    /// One poll: what is running here, and the signed tool list when the backend does not hold it yet.
    fn sync(&self, session: &mut Session, calls: &Calls, support: &Support) -> Answer {
        // Rules that cannot be read offer nothing, and `run_call` refuses for the same reason.
        let tools = Rules::load(self.dir, self.device_id)
            .map(|rules| rules.offered(self.dir, self.name, support))
            .unwrap_or_default();
        let manifest = (session.acknowledged.as_ref() != Some(&tools)).then(|| {
            sign_value(
                self.secret,
                Domain::Manifest,
                &json!({
                    "v": 1, "kind": "manifest", "deviceId": self.device_id,
                    "issuedAt": now_ms().max(session.manifest_after), "tools": tools,
                    "protocol": BACKEND_PROTOCOL_VERSION,
                }),
            )
        });
        let running: Vec<String> = calls.lock().unwrap().keys().cloned().collect();
        let answer = self.client.send(
            json!({ "op": "sync", "running": running }),
            manifest.as_ref(),
        );

        if let Answer::Done(body) = &answer {
            session.manifest_after = body["manifestIssuedAt"].as_u64().unwrap_or(0) + 1;

            if manifest.is_some() && body["manifestStored"] == json!(true) {
                session.acknowledged = Some(tools);
            }
        }

        answer
    }

    /// Judges one call the backend handed over and starts it, or gives it back.
    fn take<'scope, 'env>(
        &'env self,
        scope: &'scope Scope<'scope, 'env>,
        service: &mut Service,
        calls: &'env Calls,
        support: &'env Support,
        handed: Handed,
    ) {
        if calls.lock().unwrap().contains_key(&handed.call_id) {
            return;
        }

        let signed = Signed {
            payload: handed.envelope,
            signature: handed.signature,
        };
        let judged = if self.stop.at().is_some() {
            Err(STOPPING.to_owned())
        } else {
            service.judge(&signed, now_ms())
        };

        match judged {
            Ok(call) => {
                let running = Arc::new(Running::default());

                calls
                    .lock()
                    .unwrap()
                    .insert(call.call_id.clone(), Arc::clone(&running));

                scope.spawn(move || {
                    let signed = self.run_call(scope, &call, &running, support);

                    self.report(&call, &signed);
                    calls.lock().unwrap().remove(&call.call_id);
                });
            }
            Err(reason) => {
                let reason = if handed.again && reason != STOPPING {
                    RESTARTED.to_owned()
                } else {
                    reason
                };

                (self.log)("a call was given back without running it");

                // Not repeated here: the backend hands a call out again until it is answered or over.
                self.client.send(
                    json!({ "op": "release", "callId": handed.call_id, "reason": reason }),
                    None,
                );
            }
        }
    }

    /// Runs a verified call as far as the owner's rules let it, and signs what came of it.
    fn run_call<'scope, 'env>(
        &'env self,
        scope: &'scope Scope<'scope, 'env>,
        call: &Accepted,
        running: &Running,
        support: &Support,
    ) -> Signed {
        // Taken before the check below, so an end that comes after the check still reaches the command.
        let owner = running.group.owner();
        let allowed = Rules::load(self.dir, self.device_id)
            .map_err(|_| "this machine's rules cannot be read, so it allows nothing".to_owned())
            .and_then(|rules| {
                rules.judge(call, self.dir, support)?;

                Ok((
                    rules.roots(self.dir),
                    RunParams {
                        allow_unsandboxed_shell: false,
                        allow_shell_network: rules.network,
                        chat: call.chat.clone(),
                        input: call.input.clone(),
                        remaining_ms: call.expires_at.saturating_sub(now_ms()),
                        // Checked already, and handed over beside this.
                        roots: Vec::new(),
                        tool: call.tool.clone(),
                    },
                ))
            });

        let outcome = match allowed {
            Err(reason) => Outcome::failed("denied", reason),
            Ok(_) if running.ended.load(Ordering::SeqCst) => Outcome::failed("rule", STOPPING),
            Ok((roots, params)) => {
                let report = progress_report(
                    self.secret,
                    self.device_id,
                    &call.call_id,
                    "running",
                    now_ms(),
                );
                let call_id = call.call_id.clone();

                // Beside the work, not before it: it is only shown in the chat, and a slow connection must not delay it.
                scope.spawn(move || {
                    self.client.send(
                        json!({ "op": "progress", "callId": call_id }),
                        Some(&Signed {
                            payload: report.payload,
                            signature: report.signature,
                        }),
                    );
                });

                let done = run_request_owned(params, &roots, owner);

                if owner.ended() && done.status != "completed" {
                    Outcome::failed("rule", STOPPING)
                } else {
                    Outcome::of("rule", done)
                }
            }
        };

        (self.log)(&format!(
            "call {}: {} {}",
            call.call_id,
            call.tool,
            if outcome.decision == "denied" {
                "refused by the rules"
            } else {
                outcome.status
            }
        ));

        self.sign(call, outcome)
    }

    /// The signed result, its output shortened until the backend takes the document.
    fn sign(&self, call: &Accepted, mut outcome: Outcome) -> Signed {
        loop {
            let signed = sign_result(self.secret, self.device_id, &call.call_id, outcome.clone());
            let Some(output) = outcome
                .output
                .as_ref()
                .filter(|_| signed.payload.len() > MAX_RESULT_DOCUMENT)
            else {
                return signed;
            };

            outcome.output = Some(crate::actions::cap_utf8(output, output.len() / 2).0);
            outcome.truncated = true;
        }
    }

    /// Sends a result until the backend answered it, the call is over, or a stop leaves no more time.
    fn report(&self, call: &Accepted, signed: &Signed) {
        let mut backoff = Backoff::default();

        loop {
            match self.client.send(
                json!({ "op": "result", "callId": call.call_id }),
                Some(signed),
            ) {
                Answer::Unreachable | Answer::NotServed => {}
                Answer::Done(_) => return,
                Answer::Malformed | Answer::Refused { .. } => {
                    (self.log)("the backend did not take a result");

                    return;
                }
            }

            let wait = backoff.next(Duration::from_secs(10));

            if now_ms() >= call.expires_at || wait > self.stop.time_to_report() {
                (self.log)("a result could not be sent in time");

                return;
            }

            // After a stop there is nothing left to wake for, and the attempts must still be apart.
            if self.stop.at().is_some() {
                thread::sleep(wait);
            } else {
                self.stop.wait(wait);
            }
        }
    }
}
