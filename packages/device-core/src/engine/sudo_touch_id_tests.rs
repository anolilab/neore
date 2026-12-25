//! The password saved for Touch ID, with a stand-in for the sensor: the question in the window, the saved record, and everything
//! that ends it. The Mac's own side is tested in `packages/device-core-node`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use zeroize::Zeroizing;

use super::super::sudo_touch_id::Why;
use super::*;
use crate::store::{self, Pairing, Settings};
use crate::test_dir::TestDir;
use crate::touch_id::Readiness;

const PASSWORD: &str = "correct horse";

type Opened = Box<dyn FnMut(&(dyn Fn() -> bool + Sync)) -> Result<(), Held> + Send>;

/// A keychain, and a sensor that "encrypts" by turning the bytes over, and remembers the reason it was asked with.
struct Stand {
    fingers: Mutex<Readiness>,
    /// The keychain: the items by account, and what stands in the way of every change.
    items: Mutex<HashMap<String, Vec<u8>>>,
    keychain: Mutex<Result<(), String>>,
    /// What the person does when asked for a finger.
    person: Mutex<Opened>,
    reasons: Mutex<Vec<String>>,
}

impl Sensor for Stand {
    fn readiness(&self) -> Readiness {
        self.fingers.lock().unwrap().clone()
    }

    fn seal(&self, secret: &[u8], context: &[u8]) -> Result<Vec<u8>, String> {
        let mut sealed: Vec<u8> = secret.iter().map(|byte| !byte).collect();

        sealed.push(0);
        sealed.extend(context);

        Ok(sealed)
    }

    fn open(
        &self,
        sealed: &[u8],
        context: &[u8],
        reason: &str,
        waiting: &(dyn Fn() -> bool + Sync),
    ) -> Result<Zeroizing<Vec<u8>>, Held> {
        self.reasons.lock().unwrap().push(reason.to_owned());
        (self.person.lock().unwrap())(waiting)?;

        let end = sealed.iter().position(|byte| *byte == 0).unwrap();

        if &sealed[end + 1..] != context {
            return Err(Held::Unusable);
        }

        Ok(Zeroizing::new(
            sealed[..end].iter().map(|byte| !byte).collect(),
        ))
    }

    fn keep(&self, account: &str, sealed: &[u8]) -> Result<(), String> {
        self.keychain.lock().unwrap().clone()?;

        let mut items = self.items.lock().unwrap();

        if items.contains_key(account) {
            return Err("an item is there already".into());
        }

        items.insert(account.into(), sealed.to_vec());

        Ok(())
    }

    fn kept(&self, account: &str) -> Result<Option<Vec<u8>>, String> {
        self.keychain.lock().unwrap().clone()?;

        Ok(self.items.lock().unwrap().get(account).cloned())
    }

    fn forget(&self, account: &str) -> Result<(), String> {
        self.keychain.lock().unwrap().clone()?;
        self.items.lock().unwrap().remove(account);

        Ok(())
    }
}

fn ready(fingers: &[u8]) -> Readiness {
    Readiness::Ready {
        fingers: fingers.to_vec(),
    }
}

fn stand() -> Arc<Stand> {
    Arc::new(Stand {
        fingers: Mutex::new(ready(b"one")),
        items: Mutex::default(),
        keychain: Mutex::new(Ok(())),
        person: Mutex::new(Box::new(|_| Ok(()))),
        reasons: Mutex::default(),
    })
}

struct Mac {
    changes: Arc<Mutex<usize>>,
    dir: TestDir,
    sensor: Arc<Stand>,
    state: Arc<DeviceState>,
}

fn start(dir: &Path, sensor: &Arc<Stand>, changes: &Arc<Mutex<usize>>) -> Arc<DeviceState> {
    let changes = Arc::clone(changes);

    Arc::new(
        DeviceState::new(
            dir,
            Box::new(move |event| {
                if matches!(event, Event::Changed) {
                    *changes.lock().unwrap() += 1;
                }
            }),
        )
        .with_touch_id(Arc::clone(sensor) as Arc<dyn Sensor>),
    )
}

/// A paired Mac with both switches on.
fn mac(name: &str) -> Mac {
    store::test_keychain::install();

    let dir = TestDir::new(&format!("touch-id-{name}"));

    store::save(
        &dir.join("device.json"),
        &Settings {
            pairing: Some(Pairing {
                account_label: "me".into(),
                device_id: format!("touch-id-{name}"),
                secret: "a".repeat(64),
            }),
            sudo_prompts: true,
            sudo_touch_id: true,
            ..Default::default()
        },
    )
    .unwrap();

    let (sensor, changes) = (stand(), Arc::default());
    let state = start(&dir, &sensor, &changes);

    Mac {
        changes,
        dir,
        sensor,
        state,
    }
}

fn update(json: serde_json::Value) -> SettingsUpdate {
    serde_json::from_value(json).unwrap()
}

impl Mac {
    fn vault(&self) -> &Arc<Vault> {
        self.state.sudo.vault.as_ref().unwrap()
    }

    fn view(&self) -> TouchIdView {
        self.state.sudo_touch_id().unwrap()
    }

    /// What the keychain holds.
    fn item(&self) -> Option<Vec<u8>> {
        self.sensor.items.lock().unwrap().values().next().cloned()
    }

    fn has_marker(&self) -> bool {
        self.dir.join("sudo-touch-id.json").exists()
    }

    fn save(&self) {
        self.vault().save(PASSWORD, self.vault().offer().1);
        assert!(self.view().saved && self.item().is_some() && self.has_marker());
    }

    #[track_caller]
    fn assert_nothing_is_left(&self) {
        assert_eq!(self.item(), None);
        assert!(!self.has_marker());
        assert!(!self.view().saved);
    }

    /// Asks as an agent's command does, and lets `person` act on the question the window shows. What the app then has.
    fn ask(&self, person: impl FnOnce(&DeviceState, &Prompt)) -> Option<Answer> {
        self.ask_while(&|| true, person)
    }

    fn ask_while(
        &self,
        waiting: &(dyn Fn() -> bool + Sync),
        person: impl FnOnce(&DeviceState, &Prompt),
    ) -> Option<Answer> {
        thread::scope(|scope| {
            let asking = scope.spawn(|| {
                ask_person(
                    &self.state.prompts,
                    &self.state.sink,
                    self.state.sudo.vault.as_ref(),
                    Question {
                        agent: "Codex".into(),
                        command: "sudo id".into(),
                        edits: false,
                        folder: "/work".into(),
                        program: None,
                        refused: false,
                        summary: "id".into(),
                    },
                    waiting,
                )
            });

            person(&self.state, &shown(&self.state));
            asking.join().unwrap()
        })
    }
}

fn shown(state: &DeviceState) -> Prompt {
    let started = Instant::now();

    loop {
        if let Some(prompt) = state.prompt_current() {
            return prompt;
        }

        assert!(started.elapsed() < Duration::from_secs(10));
        thread::sleep(Duration::from_millis(2));
    }
}

fn offered(prompt: &Prompt) -> Option<TouchId> {
    let PromptBody::Sudo { touch_id, .. } = &prompt.body else {
        panic!("another question")
    };

    *touch_id
}

fn typed(state: &DeviceState, prompt: &Prompt, save: bool) {
    state
        .prompt_secret(prompt.id, PASSWORD.into(), false, save)
        .unwrap();
}

#[test]
fn is_saved_when_ticked_and_accepted_and_released_with_a_finger_for_the_command_shown() {
    let mac = mac("whole");
    let answer = mac
        .ask(|state, prompt| {
            assert_eq!(offered(prompt), Some(TouchId::Save));
            typed(state, prompt, true);
        })
        .unwrap();

    // Nothing is saved before `sudo` said it is the password.
    assert!(!answer.by_finger);
    mac.assert_nothing_is_left();
    answer.settled.unwrap()(&answer.password, true);
    assert!(mac.view().saved);
    assert_eq!(*mac.changes.lock().unwrap(), 1);

    let answer = mac
        .ask(|state, prompt| {
            assert_eq!(offered(prompt), Some(TouchId::Release));
            // No finger is asked for before the person says so.
            assert!(mac.sensor.reasons.lock().unwrap().is_empty());
            assert!(state.prompt_touch_id(prompt.id + 1, false).is_err());
            assert!(state.prompt_touch_id(prompt.id, true).unwrap().answered);
        })
        .unwrap();

    assert!(answer.by_finger && answer.keep);
    assert_eq!(*answer.password, PASSWORD);
    assert_eq!(
        *mac.sensor.reasons.lock().unwrap(),
        ["run the command shown in its window with sudo, for Codex"]
    );
    // Accepted: it stays. Refused, also much later from a chat that kept it: it goes.
    let settled = answer.settled.unwrap();

    settled(&answer.password, true);
    assert!(mac.view().saved);
    settled(&answer.password, false);
    mac.assert_nothing_is_left();
    assert!(mac.view().note.unwrap().contains("sudo failed with it"));
}

#[test]
fn is_not_saved_unless_the_person_ticked_it() {
    let mac = mac("unticked");
    let answer = mac
        .ask(|state, prompt| typed(state, prompt, false))
        .unwrap();

    assert!(answer.settled.is_none());
    mac.assert_nothing_is_left();
}

#[test]
fn a_typed_password_that_sudo_refuses_leaves_the_saved_one() {
    let mac = mac("typo");

    mac.save();

    // The tick is not offered while one is saved, and means nothing if it comes anyway.
    let answer = mac.ask(|state, prompt| typed(state, prompt, true)).unwrap();

    assert!(answer.settled.is_none());
    assert!(mac.view().saved);
}

#[test]
fn typing_stays_possible_when_the_finger_is_not_taken() {
    let mac = mac("cancelled");

    mac.save();

    for (held, again, text) in [
        (Held::Cancelled, true, None),
        (
            Held::NotNow("Too many tries.".into()),
            true,
            Some("Too many tries. You can type the password."),
        ),
    ] {
        *mac.sensor.person.lock().unwrap() = Box::new(move |_| Err(held.clone()));

        let answer = mac
            .ask(|state, prompt| {
                assert_eq!(
                    state.prompt_touch_id(prompt.id, false).unwrap(),
                    TouchIdAnswer {
                        again,
                        answered: false,
                        text: text.map(str::to_owned)
                    }
                );
                assert_eq!(state.prompt_current().unwrap().id, prompt.id);
                typed(state, prompt, false);
            })
            .unwrap();

        assert!(!answer.by_finger);
        assert!(mac.view().saved);
    }
}

#[test]
fn a_finger_is_not_asked_for_longer_than_the_command_waits() {
    let mac = mac("withdrawn");

    mac.save();

    let (asked, at_sensor) = mpsc::channel();

    *mac.sensor.person.lock().unwrap() = Box::new(move |waiting| {
        asked.send(()).unwrap();

        let started = Instant::now();

        while waiting() {
            assert!(started.elapsed() < Duration::from_secs(10));
            thread::sleep(Duration::from_millis(2));
        }

        Err(Held::Cancelled)
    });

    // The agent's command ends while the sensor waits.
    let runs = AtomicBool::new(true);
    let answer = mac.ask_while(&|| runs.load(Ordering::SeqCst), |state, prompt| {
        thread::scope(|scope| {
            let releasing = scope.spawn(|| state.prompt_touch_id(prompt.id, false).unwrap());

            at_sensor.recv().unwrap();
            // A second click asks nothing more.
            assert_eq!(
                state.prompt_touch_id(prompt.id, false).unwrap().text,
                Some("Touch ID is asked already. You can type the password.".into())
            );
            runs.store(false, Ordering::SeqCst);
            assert!(!releasing.join().unwrap().answered);
        });
    });

    assert!(answer.is_none());
    assert!(mac.view().saved);
}

#[test]
fn a_switch_that_goes_off_while_the_sensor_waits_releases_nothing() {
    let mac = mac("off-meanwhile");

    mac.save();

    let state = Arc::clone(&mac.state);

    // The finger is taken, but only after the person switched it off.
    *mac.sensor.person.lock().unwrap() = Box::new(move |waiting| {
        state
            .settings_update(update(serde_json::json!({ "sudoTouchId": false })))
            .unwrap();
        assert!(!waiting());

        Ok(())
    });

    mac.ask(|state, prompt| {
        assert!(!state.prompt_touch_id(prompt.id, false).unwrap().answered);
        typed(state, prompt, false);
    });
    mac.assert_nothing_is_left();
}

#[test]
fn goes_with_every_end_of_consent() {
    type End = fn(&Mac);
    let ends: [(&str, End, &str); 6] = [
        (
            "forgotten",
            |mac| {
                mac.state
                    .settings_update(update(serde_json::json!({ "forgetSudoPassword": true })))
                    .unwrap();
                assert!(mac.view().allowed);
            },
            "forgotten by the person",
        ),
        (
            "touch-id-off",
            |mac| {
                mac.state
                    .settings_update(update(serde_json::json!({ "sudoTouchId": false })))
                    .unwrap();
                assert!(!mac.view().allowed);
            },
            "the switch went off",
        ),
        (
            "sudo-off",
            |mac| {
                mac.state
                    .settings_update(update(serde_json::json!({ "sudoPrompts": false })))
                    .unwrap();
                assert!(!mac.view().allowed && !mac.state.settings().sudo_touch_id);
            },
            "the switch went off",
        ),
        (
            "unpair",
            |mac| {
                mac.state
                    .settings_update(update(serde_json::json!({ "unpair": true })))
                    .unwrap();
                assert!(!mac.view().allowed);
            },
            "the pairing changed",
        ),
        (
            "pair-again",
            |mac| {
                // The same device id: what was agreed to is over all the same.
                let device = mac.state.settings().pairing.unwrap().device_id;

                thread::scope(|scope| {
                    let pairing = scope.spawn(|| mac.state.pair(&device, &"b".repeat(64), "me"));

                    mac.state
                        .prompt_answer(shown(&mac.state).id, "once")
                        .unwrap();
                    assert!(pairing.join().unwrap().unwrap());
                });
                assert!(!mac.view().allowed);
            },
            "the pairing changed",
        ),
        (
            "fingers",
            |mac| {
                *mac.sensor.fingers.lock().unwrap() = ready(b"another");
                assert!(mac.view().note.unwrap().contains("fingerprints"));
            },
            "the fingerprints changed",
        ),
    ];

    for (name, end, record) in ends {
        let mac = mac(name);

        mac.save();
        end(&mac);
        mac.assert_nothing_is_left();
        assert!(mac.state.audit_tail()[0].contains(record), "{name}");
    }
}

#[test]
fn goes_when_the_last_fingerprint_does_and_stays_when_the_sensor_only_rests() {
    let mac = mac("sensor");

    mac.save();
    *mac.sensor.fingers.lock().unwrap() = Readiness::NotNow("The lid is closed.".into());
    assert_eq!(
        mac.view().unavailable.as_deref(),
        Some("The lid is closed.")
    );
    mac.ask(|state, prompt| {
        assert_eq!(offered(prompt), None);
        typed(state, prompt, true);
    });
    assert!(mac.view().saved);

    *mac.sensor.fingers.lock().unwrap() = Readiness::NoFingers;
    mac.view();
    mac.assert_nothing_is_left();
}

/// A key that no longer works says only that. The fingerprints tell whether that is for good.
#[test]
fn a_key_that_the_fingerprints_ended_is_deleted_and_the_person_types() {
    let mac = mac("ended-key");

    mac.save();

    let sensor = Arc::clone(&mac.sensor);

    *mac.sensor.person.lock().unwrap() = Box::new(move |_| {
        *sensor.fingers.lock().unwrap() = ready(b"another");

        Err(Held::NotNow("It did not work.".into()))
    });

    mac.ask(|state, prompt| {
        let answer = state.prompt_touch_id(prompt.id, false).unwrap();

        assert!(!answer.again && !answer.answered);
        assert!(answer.text.unwrap().contains("Type the password"));
        typed(state, prompt, false);
    });
    mac.assert_nothing_is_left();
}

#[test]
fn a_record_of_another_pairing_folder_or_shape_is_not_used() {
    let mac = mac("bound");

    mac.save();

    let other = self::mac("bound-other");

    other.save();
    // Another install's, put in this one's place.
    *mac.sensor
        .items
        .lock()
        .unwrap()
        .values_mut()
        .next()
        .unwrap() = other.item().unwrap();
    mac.ask(|state, prompt| {
        assert!(!state.prompt_touch_id(prompt.id, false).unwrap().answered);
        typed(state, prompt, false);
    });
    mac.assert_nothing_is_left();
}

#[test]
fn outlives_a_restart_and_only_with_its_switch_and_marker() {
    let mac = mac("restart");

    mac.save();

    let again = Mac {
        changes: Arc::default(),
        dir: TestDir::adopt(mac.dir.path()),
        sensor: Arc::clone(&mac.sensor),
        state: start(&mac.dir, &mac.sensor, &mac.changes),
    };

    assert!(again.view().saved);
    assert!(again
        .ask(|state, prompt| {
            state.prompt_touch_id(prompt.id, false).unwrap();
        })
        .is_some_and(|answer| *answer.password == PASSWORD));

    // The file that says it may be used is gone: so is the password at the next start.
    std::fs::remove_file(mac.dir.join("sudo-touch-id.json")).unwrap();
    drop(start(&mac.dir, &mac.sensor, &mac.changes));
    assert_eq!(mac.item(), None);
}

#[test]
fn what_was_asked_before_a_deletion_saves_nothing_after_it() {
    let mac = mac("late");
    let answer = mac.ask(|state, prompt| typed(state, prompt, true)).unwrap();

    // Off and on again while `sudo` looks at it.
    let epoch = mac.state.settings_view().pairing_epoch;

    for on in [false, true] {
        mac.state
            .settings_update(update(
                serde_json::json!({ "sudoTouchId": on, "expectPairingEpoch": epoch }),
            ))
            .unwrap();
    }

    answer.settled.unwrap()(&answer.password, true);
    mac.assert_nothing_is_left();
}

#[test]
fn a_keychain_that_refuses_leaves_no_password_and_says_so() {
    let mac = mac("no-keychain");
    let refuse = |answer| *mac.sensor.keychain.lock().unwrap() = answer;

    refuse(Err("it is locked".into()));
    mac.vault().save(PASSWORD, mac.vault().offer().1);
    mac.assert_nothing_is_left();
    assert!(mac
        .view()
        .note
        .unwrap()
        .contains("was not saved: it is locked"));

    // One that cannot be deleted is not used all the same, and the next start tries again.
    refuse(Ok(()));
    mac.save();
    refuse(Err("it is locked".into()));
    mac.vault().wipe(Why::Forgotten);
    assert!(!mac.view().saved && !mac.has_marker() && mac.item().is_some());
    assert!(mac.view().note.unwrap().contains("did not delete it"));
    assert!(mac.state.audit_tail()[0].contains("did not delete it"));

    refuse(Ok(()));
    drop(start(&mac.dir, &mac.sensor, &mac.changes));
    assert_eq!(mac.item(), None);
}

/// The app's own thread reads the settings: it must not wait for a question the keychain or the sensor put before the person.
#[test]
fn the_settings_are_read_while_the_keychain_and_the_sensor_wait_for_the_person() {
    let mac = mac("no-freeze");
    let quick = || {
        let started = Instant::now();

        mac.state.settings_view();
        assert!(started.elapsed() < Duration::from_millis(900));
    };

    mac.save();

    let (asked, at_sensor) = mpsc::channel();
    let (answer, answered) = mpsc::channel::<()>();

    *mac.sensor.person.lock().unwrap() = Box::new(move |_| {
        asked.send(()).unwrap();
        answered.recv().unwrap();

        Ok(())
    });
    mac.ask(|state, prompt| {
        thread::scope(|scope| {
            let releasing = scope.spawn(|| state.prompt_touch_id(prompt.id, false).unwrap());

            at_sensor.recv().unwrap();
            quick();
            answer.send(()).unwrap();
            assert!(releasing.join().unwrap().answered);
        });
    });

    // The keychain answers nobody while this is held.
    let held = mac.sensor.keychain.lock().unwrap();

    mac.vault().wipe(Why::Forgotten);
    quick();
    drop(held);

    let started = Instant::now();

    while mac.item().is_some() {
        assert!(started.elapsed() < Duration::from_secs(10));
        thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn a_typo_in_one_chat_does_not_end_what_another_just_saved() {
    let mac = mac("two-chats");
    let first = mac.ask(|state, prompt| typed(state, prompt, true)).unwrap();
    let second = mac.ask(|state, prompt| typed(state, prompt, true)).unwrap();
    let second = second.settled.unwrap();

    first.settled.unwrap()(PASSWORD, true);
    second("a typo", false);
    assert!(mac.view().saved);

    // Nor does a second one to save take its place, or spoil it when that fails.
    *mac.sensor.keychain.lock().unwrap() = Err("it is locked".into());
    second(PASSWORD, true);
    *mac.sensor.keychain.lock().unwrap() = Ok(());
    assert!(mac.view().saved && mac.view().note.is_none());
    assert!(mac.item().is_some() && mac.has_marker());
}

#[test]
fn a_chat_that_kept_the_old_password_does_not_end_the_new_one() {
    let mac = mac("old-copy");
    let old = mac.ask(|state, prompt| typed(state, prompt, true)).unwrap();
    let old = old.settled.unwrap();

    old(PASSWORD, true);
    mac.vault().wipe(Why::Forgotten);
    mac.save();
    old(PASSWORD, false);
    assert!(mac.view().saved);
}

#[test]
fn is_forgotten_even_when_the_settings_cannot_be_saved() {
    let mac = mac("full-disk");

    mac.save();
    std::fs::remove_file(mac.dir.join("device.json")).unwrap();
    // Nothing can be put in the place of a folder.
    std::fs::create_dir_all(mac.dir.join("device.json/in-the-way")).unwrap();

    assert!(mac
        .state
        .settings_update(update(serde_json::json!({ "forgetSudoPassword": true })))
        .is_err());
    mac.assert_nothing_is_left();
}

#[test]
fn is_switched_on_only_after_sudo_itself_and_under_the_pairing_the_person_read() {
    let mac = mac("switch");
    let set = |json| mac.state.settings_update(update(json)).map(|_| ());

    set(serde_json::json!({ "sudoPrompts": false })).unwrap();

    let epoch = mac.state.settings_view().pairing_epoch;
    let on = serde_json::json!({ "sudoTouchId": true, "expectPairingEpoch": epoch });

    assert!(set(on.clone()).is_err());
    set(serde_json::json!({ "sudoPrompts": true, "expectPairingEpoch": epoch })).unwrap();
    assert!(!mac.view().allowed);
    assert!(set(serde_json::json!({ "sudoTouchId": true })).is_err());
    assert!(
        set(serde_json::json!({ "sudoTouchId": true, "expectPairingEpoch": epoch + 1 })).is_err()
    );
    set(on.clone()).unwrap();
    assert!(mac.view().allowed);

    // Nor in a build or on a Mac that can never use it.
    set(serde_json::json!({ "sudoTouchId": false })).unwrap();
    *mac.sensor.fingers.lock().unwrap() = Readiness::Missing("It is not signed.".into());
    assert_eq!(set(on.clone()).unwrap_err(), "It is not signed.");

    // Without the sensor there is neither a view nor a switch.
    let plain = DeviceState::new(&mac.dir, Box::new(|_| {}));

    assert!(plain.settings_view().sudo_touch_id.is_none());
    assert!(plain.settings_update(update(on)).is_err());
    assert!(!Settings::default().sudo_touch_id);
}

#[test]
fn the_password_is_in_no_file_log_or_view() {
    let mac = mac("nowhere");
    let answer = mac.ask(|state, prompt| typed(state, prompt, true)).unwrap();

    answer.settled.unwrap()(&answer.password, true);
    mac.ask(|state, prompt| {
        state.prompt_touch_id(prompt.id, false).unwrap();
    });

    assert!(mac.state.audit_tail()[0].contains("saved"));

    for entry in std::fs::read_dir(mac.dir.path()).unwrap().flatten() {
        if let Ok(text) = std::fs::read(entry.path()) {
            assert!(!String::from_utf8_lossy(&text).contains(PASSWORD));
        }
    }

    let view = serde_json::to_string(&mac.state.settings_view()).unwrap();

    assert!(!view.contains(PASSWORD));
    assert!(view
        .contains(r#""sudoTouchId":{"allowed":true,"note":null,"saved":true,"unavailable":null}"#));
}
