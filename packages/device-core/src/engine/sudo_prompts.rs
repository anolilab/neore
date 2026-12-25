//! The engine's side of `sudo` for coding agents on this computer (`crate::sudo`): the switch, the question in the local
//! window, the record of every use, and when the kept passwords go.

use std::collections::BTreeMap;
#[cfg(unix)]
use std::sync::{Arc, Mutex};

use super::DeviceState;

/// What the app keeps for the agents that may use `sudo`: nothing until the first one starts.
#[derive(Default)]
pub(crate) struct SudoPrompts {
    #[cfg(unix)]
    broker: Mutex<Option<crate::sudo::Broker>>,
}

impl DeviceState {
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
        use super::{append_audit, now_ms, Event, PAIRING_WAIT};
        use crate::approval::PromptBody;
        use crate::sudo::{Answer, Question};

        let host_program = self.host_binary_for_computer()?;
        let (prompts, sink) = (Arc::clone(&self.prompts), Arc::clone(&self.sink));
        let audit_path = self.audit_path.clone();
        let ask = move |question: Question, waiting: crate::sudo::Waiting| {
            let Question {
                agent,
                command,
                edits,
                folder,
                program,
                refused,
                ..
            } = question;

            prompts
                .ask_kept_secret(
                    PromptBody::Sudo {
                        agent,
                        command,
                        edits,
                        folder,
                        program,
                        refused,
                    },
                    now_ms() + PAIRING_WAIT.as_millis() as u64,
                    PAIRING_WAIT,
                    waiting,
                    |prompt| {
                        sink(Event::Prompt {
                            prompt: prompt.clone(),
                        });
                    },
                )
                .map(|(password, keep)| Answer { keep, password })
        };
        // Which program ran as root is what a person looks for here later; its arguments can hold a password and are not kept.
        let record = move |question: &Question, asked: bool| {
            append_audit(
                &audit_path,
                &serde_json::json!({
                    "at": now_ms(),
                    "decision": if asked { "approved" } else { "kept password" },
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

    /// Wipes every kept password and closes the socket: the switch went off, or the account behind it changed.
    pub(super) fn end_sudo_prompts(&self) {
        #[cfg(unix)]
        self.sudo.broker.lock().unwrap().take();
    }
}
