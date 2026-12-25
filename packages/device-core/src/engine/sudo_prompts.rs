//! The engine's side of `sudo` for coding agents on this computer (`crate::sudo`): the switch, the question in the local
//! window, the record of every use, and when the kept passwords go. The one saved for Touch ID is in `sudo_touch_id.rs`.

use std::collections::BTreeMap;
#[cfg(unix)]
use std::sync::{Arc, Mutex};

use serde::Serialize;
#[cfg(unix)]
use zeroize::Zeroizing;

#[cfg(unix)]
use super::sudo_touch_id::{beside, TouchIdView, Vault};
#[cfg(unix)]
use super::{now_ms, Event, SharedSink, PAIRING_WAIT};
use super::{DeviceState, SettingsUpdate};
#[cfg(unix)]
use crate::approval::{By, Given, Prompt, PromptBody, Prompts, TouchId};
#[cfg(unix)]
use crate::sudo::{Answer, Question, Settled, Source};
#[cfg(unix)]
use crate::touch_id::{Held, Sensor};

/// A change of the settings that ends the password saved for Touch ID.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SudoEnd {
    /// The person has the saved password forgotten.
    Forgotten,
    Pairing,
    /// The switch for `sudo`, or the one for Touch ID.
    SwitchedOff,
}

impl SudoEnd {
    pub(super) fn of(update: &SettingsUpdate) -> Option<Self> {
        if update.unpair {
            Some(Self::Pairing)
        } else if update.sudo_prompts == Some(false) || update.sudo_touch_id == Some(false) {
            Some(Self::SwitchedOff)
        } else if update.forget_sudo_password {
            Some(Self::Forgotten)
        } else {
            None
        }
    }
}

/// What came of asking for a finger.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TouchIdAnswer {
    /// It can be asked again for this question: only the finger, not the saved password, was the matter.
    pub again: bool,
    /// The question is answered.
    pub answered: bool,
    /// What the person reads otherwise. `None` when they cancelled themselves.
    pub text: Option<String>,
}

/// What the app keeps for the agents that may use `sudo`: nothing until the first one starts.
#[derive(Default)]
pub(crate) struct SudoPrompts {
    #[cfg(unix)]
    broker: Mutex<Option<crate::sudo::Broker>>,
    /// The password saved for Touch ID. None on a computer that has no such sensor.
    #[cfg(unix)]
    vault: Option<Arc<Vault>>,
}

/// Asks in the local window, and says what becomes of the answer once `sudo` judged it: a password ticked to be saved is saved when
/// `sudo` accepts it, and a saved one goes when `sudo` refuses it.
#[cfg(unix)]
fn ask_person(
    prompts: &Prompts,
    sink: &SharedSink,
    vault: Option<&Arc<Vault>>,
    question: Question,
    waiting: crate::sudo::Waiting,
) -> Option<Answer> {
    let (touch_id, epoch) = vault.map_or((None, 0), |vault| vault.offer());
    let Question {
        agent,
        command,
        edits,
        folder,
        program,
        refused,
        ..
    } = question;
    let Given { by, keep, secret } = prompts.ask_kept_secret(
        PromptBody::Sudo {
            agent,
            command,
            edits,
            folder,
            program,
            refused,
            touch_id,
        },
        now_ms() + PAIRING_WAIT.as_millis() as u64,
        PAIRING_WAIT,
        waiting,
        |prompt| {
            sink(Event::Prompt {
                prompt: prompt.clone(),
            });
        },
    )?;
    let by_finger = matches!(by, By::Finger { .. });
    let save = touch_id == Some(TouchId::Save) && by == By::Typing { save: true };
    // The saved password this answer stands for, once there is one.
    let record = Arc::new(Mutex::new(match by {
        By::Finger { record } => Some(record),
        By::Typing { .. } => None,
    }));
    let settled = vault.filter(|_| save || by_finger).map(|vault| -> Settled {
        let (vault, sink) = (Arc::clone(vault), Arc::clone(sink));

        Arc::new(move |password, accepted| {
            let (vault, sink, record) =
                (Arc::clone(&vault), Arc::clone(&sink), Arc::clone(&record));
            let password = Zeroizing::new(password.to_owned());

            // The command does not wait for a question of the keychain.
            beside(move || {
                let mut record = record.lock().unwrap();

                match *record {
                    None if accepted && save => *record = vault.save(&password, epoch),
                    Some(record) if !accepted => vault.refused(record),
                    None | Some(_) => return,
                }

                sink(Event::Changed);
            });
        })
    });

    Some(Answer {
        by_finger,
        keep,
        password: secret,
        settled,
    })
}

impl DeviceState {
    /// Lets the person have the password for `sudo` saved behind this Mac's Touch ID.
    #[cfg(unix)]
    #[must_use]
    pub fn with_touch_id(mut self, sensor: Arc<dyn Sensor>) -> Self {
        self.sudo.vault = Some(Vault::open(
            &self.data_dir(),
            &self.audit_path,
            &self.settings(),
            sensor,
        ));

        self
    }

    #[cfg(unix)]
    pub(super) fn sudo_touch_id(&self) -> Option<TouchIdView> {
        self.sudo.vault.as_ref().map(|vault| vault.view())
    }

    /// Why the switch for Touch ID cannot go on. `None` when it can.
    pub(super) fn sudo_touch_id_refused(&self) -> Option<String> {
        #[cfg(unix)]
        if let Some(vault) = &self.sudo.vault {
            return vault.missing();
        }

        Some("Touch ID for sudo works only in the Neore app on a Mac".into())
    }

    /// Asks for a finger for the question the window shows, and answers it with the saved password. The question stays where it
    /// is until then, with the command in view and its field to type in.
    #[cfg(unix)]
    pub fn prompt_touch_id(&self, id: u64, keep: bool) -> Result<TouchIdAnswer, String> {
        let shown = |prompt: &Prompt| {
            prompt.id == id
                && matches!(
                    prompt.body,
                    PromptBody::Sudo {
                        touch_id: Some(TouchId::Release),
                        ..
                    }
                )
        };
        let (Some(vault), Some(PromptBody::Sudo { agent, .. })) = (
            &self.sudo.vault,
            self.prompts
                .current()
                .filter(|prompt| shown(prompt))
                .map(|prompt| prompt.body),
        ) else {
            return Err("that request is no longer waiting".into());
        };
        let agent: String = agent.chars().filter(|c| !c.is_control()).take(60).collect();
        let held = |again, text| {
            Ok(TouchIdAnswer {
                again,
                answered: false,
                text,
            })
        };

        match vault.release(
            &format!("run the command shown in its window with sudo, for {agent}"),
            &|| self.prompts.current().is_some_and(|prompt| shown(&prompt)),
        ) {
            Ok((secret, record)) => {
                self.prompts.answer_secret(
                    id,
                    Given {
                        by: By::Finger { record },
                        keep,
                        secret,
                    },
                )?;

                Ok(TouchIdAnswer {
                    again: false,
                    answered: true,
                    text: None,
                })
            }
            Err(Held::Cancelled) => held(true, None),
            Err(Held::NotNow(reason)) => {
                held(true, Some(format!("{reason} You can type the password.")))
            }
            Err(Held::Unusable) => held(
                false,
                Some(
                    "The saved password can no longer be used and was deleted. Type the password."
                        .into(),
                ),
            ),
        }
    }

    #[cfg(not(unix))]
    pub fn prompt_touch_id(&self, _id: u64, _keep: bool) -> Result<TouchIdAnswer, String> {
        Err("Touch ID is only on a Mac".into())
    }

    /// Why the switch can do nothing here, in the person's words. `None` where it works.
    pub(super) fn sudo_unavailable(&self) -> Option<String> {
        #[cfg(not(unix))]
        return Some("Windows has no sudo that Neore can ask for.".into());

        #[cfg(unix)]
        if !crate::sudo::is_available() {
            Some("This computer has no sudo.".into())
        } else if self.ssh.bundle.is_err() || crate::install::computer_target().is_none() {
            Some("This build of Neore does not include the program sudo asks through.".into())
        } else {
            None
        }
    }

    /// Gives an agent about to start a `sudo` that asks the person, when they switched it on. An agent whose variables already
    /// name an askpass program keeps its own. A failure leaves the agent as it would be without the switch: `sudo` then says
    /// itself that it has no way to ask.
    pub(crate) fn sudo_environment(&self, env: &mut BTreeMap<String, String>, agent: &str) {
        if env.contains_key("SUDO_ASKPASS") {
            return;
        }

        #[cfg(unix)]
        {
            let mut broker = self.sudo.broker.lock().unwrap();

            // Read under the lock: a switch that goes off meanwhile ends the broker after this, never before.
            if !self.settings().sudo_prompts {
                return;
            }

            if broker.is_none() {
                *broker = self
                    .start_sudo_broker()
                    .inspect_err(|error| eprintln!("[sudo] no question can be asked: {error}"))
                    .ok();
            }

            if let Some(Err(error)) = broker
                .as_ref()
                .map(|broker| broker.open_session(env, agent))
            {
                eprintln!("[sudo] no question can be asked: {error}");
            }
        }

        #[cfg(not(unix))]
        let _ = agent;
    }

    #[cfg(unix)]
    fn start_sudo_broker(&self) -> Result<crate::sudo::Broker, String> {
        use super::append_audit;

        let host_program = self.host_binary_for_computer()?;
        let (prompts, sink) = (Arc::clone(&self.prompts), Arc::clone(&self.sink));
        let audit_path = self.audit_path.clone();
        let vault = self.sudo.vault.clone();
        let ask = move |question: Question, waiting: crate::sudo::Waiting| {
            ask_person(&prompts, &sink, vault.as_ref(), question, waiting)
        };
        // Which program ran as root is what a person looks for here later; its arguments can hold a password and are not kept.
        let record = move |question: &Question, source: Source| {
            append_audit(
                &audit_path,
                &serde_json::json!({
                    "at": now_ms(),
                    "decision": match source {
                        Source::Finger => "approved with Touch ID",
                        Source::Kept => "kept password",
                        Source::Typed => "approved",
                    },
                    "detail": format!(
                        "{} in {}: {}",
                        question.agent, question.folder, question.summary
                    ),
                    "status": "given",
                    "tool": "sudo_password",
                }),
            );
        };

        crate::sudo::Broker::start(
            &self.data_dir(),
            &host_program,
            Arc::new(ask),
            Arc::new(record),
        )
        .map_err(|error| error.to_string())
    }

    /// The agent that was started with this session is process `process`: only what it starts is asked about.
    pub fn sudo_session_started(&self, session: &str, process: u32) {
        #[cfg(unix)]
        if let Some(broker) = self.sudo.broker.lock().unwrap().as_ref() {
            broker.agent_started(session, process);
        }

        #[cfg(not(unix))]
        let _ = (session, process);
    }

    /// The agent process that was started with this session ended: its password is wiped.
    pub fn sudo_session_ended(&self, session: &str) {
        #[cfg(unix)]
        if let Some(broker) = self.sudo.broker.lock().unwrap().as_ref() {
            broker.close_session(session);
        }

        #[cfg(not(unix))]
        let _ = session;
    }

    /// Deletes the password saved for Touch ID, whether or not the settings can be saved after it.
    pub(super) fn end_saved_sudo(&self, end: SudoEnd) {
        #[cfg(unix)]
        if let Some(vault) = &self.sudo.vault {
            vault.wipe(end.into());
        }

        #[cfg(not(unix))]
        let _ = end;
    }

    /// The settings were changed: wipes what they no longer allow. The passwords the chats keep go with the switch or the account
    /// behind it (`pairing`: that was changed), and so does the one saved for Touch ID.
    pub(super) fn sudo_settings_changed(&self, pairing: bool) {
        #[cfg(unix)]
        {
            if pairing || !self.settings().sudo_prompts {
                self.sudo.broker.lock().unwrap().take();
            }

            if let Some(vault) = &self.sudo.vault {
                vault.settings_changed(|| self.settings());
            }
        }

        #[cfg(not(unix))]
        let _ = pairing;
    }
}

#[cfg(all(test, unix))]
#[path = "sudo_touch_id_tests.rs"]
mod tests;
