//! A browser call, between the person's approval here and the panel in the desktop app. The panel says first what the call would
//! do, in words made from the page as it is (`describe`), and that is what the person is shown. Once they agreed it is told to do that
//! description, by the token it gave for it, and not the call again: a page that changed meanwhile is the panel's to notice.

use std::collections::HashMap;
use std::sync::mpsc::{channel, Sender};
use std::time::Instant;

use super::*;
use crate::browser_call::BrowserRequest;
use crate::envelope::CallEnvelope;

/// How long the panel may take to look at the page before the person is asked.
const DESCRIBE_WAIT: Duration = Duration::from_secs(15);
/// The longest an approved call may run.
const RUN_WAIT: Duration = Duration::from_secs(90);
const MAX_DETAIL_BYTES: usize = 16 * 1024;

const NO_ANSWER: &str = "the browser panel did not answer in time";
pub(crate) const SWITCHED_OFF: &str = "agents may not use the browser panel on this computer";

/// The questions the panel has not answered yet.
#[derive(Default)]
pub(super) struct BrowserLink {
    next_id: AtomicU64,
    waiting: Mutex<HashMap<u64, Sender<Result<Value, String>>>>,
}

/// What the panel would do, as the person is shown it.
pub(super) struct Described {
    pub(super) detail: String,
    token: String,
}

impl DeviceState {
    /// Asks the panel and waits. The question is over when this returns: a later answer finds nobody.
    fn ask_browser(&self, mut request: Value, wait: Duration) -> Result<Value, String> {
        let (sender, receiver) = channel();
        let id = self.browser.next_id.fetch_add(1, Ordering::SeqCst) + 1;

        self.browser.waiting.lock().unwrap().insert(id, sender);
        request["id"] = json!(id);

        // Looked at once the question is in the list: a switch turned off before that is seen here, one turned off after it
        // finds the question there (`browser_stop`).
        let answer = if self.settings().browser_tools {
            self.emit(Event::Browser { request });
            receiver
                .recv_timeout(wait)
                .unwrap_or_else(|_| Err(NO_ANSWER.into()))
        } else {
            Err(SWITCHED_OFF.into())
        };

        if self.browser.waiting.lock().unwrap().remove(&id).is_some() {
            // Not answered: whatever it is doing for this question, it is to stop.
            self.emit(Event::Browser {
                request: json!({ "id": id, "phase": "cancel" }),
            });
        }

        answer
    }

    /// Stops what agents do in the panel now, unless they still may: the switch was turned off, or the pairing it was given
    /// under is gone.
    pub(super) fn browser_stop_unless_allowed(&self) {
        if self.settings().browser_tools {
            return;
        }

        let waiting = std::mem::take(&mut *self.browser.waiting.lock().unwrap());

        for (id, sender) in waiting {
            self.emit(Event::Browser {
                request: json!({ "id": id, "phase": "cancel" }),
            });
            let _ = sender.send(Err(SWITCHED_OFF.into()));
        }
    }

    /// The panel's answer to one question: `{ "ok": … }` or `{ "error": "…" }`.
    pub fn browser_answer(&self, id: u64, answer: &str) -> Result<(), String> {
        let answer: Value =
            serde_json::from_str(answer).map_err(|_| "the answer is malformed".to_owned())?;
        let sender = self.browser.waiting.lock().unwrap().remove(&id);

        if let Some(sender) = sender {
            let _ = sender.send(match answer.get("error").and_then(Value::as_str) {
                Some(error) => Err(cap_utf8(error, 1000).0),
                None => Ok(answer["ok"].clone()),
            });
        }

        Ok(())
    }

    pub(super) fn describe_browser(
        &self,
        request: &BrowserRequest,
        call: &CallEnvelope,
    ) -> Result<Described, String> {
        let left = Duration::from_millis(call.expires_at.saturating_sub(now_ms()));
        // Whose assistant it is: the plain one has no id of its own, and must not find the logins of another account's.
        let account = self.settings().pairing.map(|pairing| pairing.account_label);
        let answer = self.ask_browser(
            json!({
                "phase": "describe", "tool": request.tool, "input": request.input, "threadId": call.thread_id,
                "agent": { "id": call.agent_id, "name": call.agent_name }, "account": account,
            }),
            DESCRIBE_WAIT.min(left),
        )?;
        let text = |key: &str| answer[key].as_str().filter(|text| !text.is_empty());

        match (text("detail"), text("token")) {
            // Never cut: a step the person is not shown is one they did not approve.
            (Some(detail), Some(_)) if detail.len() > MAX_DETAIL_BYTES => {
                Err("the steps are too long to show to the user; do them in smaller calls".into())
            }
            (Some(detail), Some(token)) => Ok(Described {
                detail: detail.to_owned(),
                token: token.to_owned(),
            }),
            _ => Err("the browser panel gave no description".into()),
        }
    }

    pub(super) fn run_browser(
        &self,
        described: &Described,
        deadline: Instant,
        decision: &'static str,
    ) -> Outcome {
        let left = deadline.saturating_duration_since(Instant::now());

        match self.ask_browser(
            json!({ "phase": "run", "token": described.token }),
            RUN_WAIT.min(left),
        ) {
            Ok(answer) => Outcome::of(
                decision,
                actions::Outcome::completed(answer["output"].as_str().unwrap_or_default().into()),
            ),
            Err(error) => Outcome::failed(decision, error),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{channel, Receiver};
    use std::sync::Arc;
    use std::thread::JoinHandle;

    use super::*;
    use crate::envelope::{self, Domain, Signed};
    use crate::store::Pairing;
    use crate::test_dir::TestDir;

    struct Fixture {
        _dir: TestDir,
        events: Receiver<Event>,
        secret: String,
        state: Arc<DeviceState>,
    }

    impl Fixture {
        fn new(name: &str, browser_tools: bool) -> Self {
            crate::store::test_keychain::install();

            let dir = TestDir::new(&format!("browser-{name}"));
            let secret = "0123456789abcdef".repeat(4);

            store::save(
                &dir.join("device.json"),
                &Settings {
                    browser_tools,
                    pairing: Some(Pairing {
                        account_label: "me".into(),
                        device_id: format!("dev-{name}"),
                        secret: secret.clone(),
                    }),
                    ..Settings::default()
                },
            )
            .unwrap();

            let (sender, events) = channel();
            let state = Arc::new(DeviceState::new(
                &dir,
                Box::new(move |event| {
                    let _ = sender.send(event);
                }),
            ));

            Fixture {
                _dir: dir,
                events,
                secret,
                state,
            }
        }

        fn call(&self, tool: &str, input: Value, tainted_by: &[&str]) -> JoinHandle<Value> {
            let device = self
                .state
                .settings()
                .pairing
                .map(|pairing| pairing.device_id);
            let signed: Signed = envelope::sign_value(
                &self.secret,
                Domain::Call,
                &json!({
                    "v": 1, "kind": "call", "callId": "c1", "deviceId": device, "tool": tool, "input": input,
                    "threadId": "t1", "threadTitle": "T", "taintedBy": tainted_by, "agentId": "bot1", "agentName": "Ada",
                    "issuedAt": now_ms(), "expiresAt": now_ms() + 60_000, "nonce": format!("{tool}-{input}"),
                }),
            );
            let state = Arc::clone(&self.state);

            std::thread::spawn(move || {
                serde_json::from_str(&state.execute(&signed).unwrap().payload).unwrap()
            })
        }

        fn question(&self) -> Value {
            loop {
                match self.events.recv_timeout(Duration::from_secs(30)).unwrap() {
                    Event::Browser { request } => return request,
                    Event::Prompt { .. } => {
                        panic!("asked the person before the panel said what it is")
                    }
                    _ => {}
                }
            }
        }

        fn answer(&self, question: &Value, answer: Value) {
            self.state
                .browser_answer(question["id"].as_u64().unwrap(), &answer.to_string())
                .unwrap();
        }

        fn prompt(&self) -> Prompt {
            loop {
                match self.events.recv_timeout(Duration::from_secs(30)).unwrap() {
                    Event::Prompt { prompt } => return prompt,
                    Event::Browser { .. } => {
                        panic!("the panel was told to act before the person agreed")
                    }
                    _ => {}
                }
            }
        }
    }

    #[test]
    fn shows_the_panels_words_and_runs_only_what_they_describe() {
        let fixture = Fixture::new("flow", true);
        let steps = json!({ "steps": [{ "do": "click", "ref": 3 }] });
        let worker = fixture.call("browser_act", steps.clone(), &["web"]);
        let asked = fixture.question();

        assert_eq!(asked["phase"], "describe");
        assert_eq!(asked["agent"], json!({ "id": "bot1", "name": "Ada" }));
        assert_eq!(asked["input"], steps);
        fixture.answer(
            &asked,
            json!({ "ok": { "detail": "Click the button “Buy”", "token": "k1" } }),
        );

        let prompt = fixture.prompt();
        let PromptBody::Call {
            allow_always,
            detail,
            tool_kind,
            ..
        } = &prompt.body
        else {
            panic!("not a call prompt");
        };

        assert_eq!(detail, "Click the button “Buy”");
        assert_eq!(tool_kind, "browser");
        assert!(!allow_always);
        fixture.state.prompt_answer(prompt.id, "once").unwrap();

        let run = fixture.question();

        // Told to do the description, and nothing of the call again.
        assert_eq!(run["phase"], "run");
        assert_eq!(run["token"], "k1");
        assert!(run.get("input").is_none());
        fixture.answer(&run, json!({ "ok": { "output": "Page: \"Thanks\"" } }));

        let result = worker.join().unwrap();

        assert_eq!(result["status"], "completed");
        assert_eq!(result["output"], "Page: \"Thanks\"");
    }

    #[test]
    fn does_nothing_after_a_refusal_and_asks_nothing_the_panel_cannot_describe() {
        let fixture = Fixture::new("refusal", true);
        let worker = fixture.call("browser_open", json!({ "url": "https://a.example/" }), &[]);
        let asked = fixture.question();

        fixture.answer(
            &asked,
            json!({ "ok": { "detail": "Open https://a.example/", "token": "k" } }),
        );
        fixture
            .state
            .prompt_answer(fixture.prompt().id, "deny")
            .unwrap();
        assert_eq!(worker.join().unwrap()["status"], "denied");

        let worker = fixture.call("browser_read", json!({}), &[]);

        fixture.answer(&fixture.question(), json!({ "error": "No page is open." }));

        let result = worker.join().unwrap();

        assert_eq!(result["status"], "failed");
        assert_eq!(result["error"], "No page is open.");
        assert!(!fixture
            .events
            .try_iter()
            .any(|event| matches!(event, Event::Prompt { .. } | Event::Browser { .. })));
    }

    #[test]
    fn refuses_a_description_too_long_to_show_whole() {
        let fixture = Fixture::new("long", true);
        let worker = fixture.call("browser_read", json!({}), &[]);
        let detail = format!(
            "1. Type “{}”\n2. Click “Delete”",
            "x".repeat(MAX_DETAIL_BYTES)
        );

        fixture.answer(
            &fixture.question(),
            json!({ "ok": { "detail": detail, "token": "k" } }),
        );

        let result = worker.join().unwrap();

        assert_eq!(result["status"], "failed");
        assert!(result["error"].as_str().unwrap().contains("too long"));
        assert!(!fixture
            .events
            .try_iter()
            .any(|event| matches!(event, Event::Prompt { .. })));
    }

    #[test]
    fn stops_a_running_call_when_the_switch_or_the_pairing_goes() {
        for (name, update) in [
            ("stop-switch", json!({ "browserTools": false })),
            ("stop-unpair", json!({ "unpair": true })),
        ] {
            let fixture = Fixture::new(name, true);
            let worker = fixture.call("browser_read", json!({}), &[]);
            let asked = fixture.question();

            assert_eq!(asked["account"], "me");
            fixture.answer(&asked, json!({ "ok": { "detail": "Read", "token": "k" } }));
            fixture
                .state
                .prompt_answer(fixture.prompt().id, "once")
                .unwrap();

            let run = fixture.question();

            assert_eq!(run["phase"], "run");
            fixture
                .state
                .settings_update(serde_json::from_value(update).unwrap())
                .unwrap();

            let stop = fixture.question();

            assert_eq!(stop, json!({ "id": run["id"], "phase": "cancel" }));
            assert_eq!(worker.join().unwrap()["status"], "failed");
        }
    }

    #[test]
    fn offers_and_takes_no_browser_call_until_the_person_switches_it_on() {
        let fixture = Fixture::new("switch", false);
        let offered = |state: &DeviceState| {
            state
                .manifest()
                .unwrap()
                .payload
                .contains("\"browser_open\"")
        };
        let result = fixture
            .call("browser_open", json!({ "url": "https://a.example/" }), &[])
            .join()
            .unwrap();

        assert!(!offered(&fixture.state));
        assert_eq!(result["status"], "failed");

        let set = |update: Value| {
            fixture
                .state
                .settings_update(serde_json::from_value(update).unwrap())
        };
        let epoch = fixture.state.pairing_epoch();

        assert!(set(json!({ "browserTools": true, "expectPairingEpoch": epoch + 1 })).is_err());
        assert!(
            set(json!({ "browserTools": true, "expectPairingEpoch": epoch }))
                .unwrap()
                .browser_tools
        );
        assert!(offered(&fixture.state));
        // The switch is that account's consent: it goes with the pairing.
        assert!(!set(json!({ "unpair": true })).unwrap().browser_tools);
    }
}
