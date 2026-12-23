//! `neore/processes` and `neore/stopProcess`: the person's view of the background processes a session's model started (the `s4b`
//! arm), and a stop they ask for. Neither is a tool call: nothing here goes through the model's tool path, asks for permission or
//! shows the model a result; the model learns of a stop from a note on the process's next result (`toolkit/process.rs`).
//!
//! Both are answered only while a tool keeps processes (`Tool::controls_processes`), and the handshake says so
//! (`_meta["neore/processes"]`); without the arm they are a method this agent does not have. A session sees only its own
//! processes, and every string that leaves is scrubbed of the agent's keys once more here.

use super::*;

impl Agent {
    /// Whether a tool of this agent lets the person list and stop its background processes.
    pub(super) fn controls_processes(&self) -> bool {
        self.cfg.tools.iter().any(|tool| tool.controls_processes())
    }

    /// The session a request names, when this agent has it open.
    fn named_session<'a>(&self, params: &'a Value) -> Option<&'a str> {
        params
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|session| self.sessions.contains_key(*session))
    }

    pub(super) fn list_processes(&mut self, id: Value, params: &Value) {
        let Some(session) = self.named_session(params) else {
            return self.out.send(error_frame(id, -32602, "unknown session"));
        };
        let processes: Vec<_> = self
            .cfg
            .tools
            .iter()
            .flat_map(|tool| tool.process_views(session))
            .collect();
        let result = self
            .cfg
            .scrub
            .scrub_json(&json!({ "processes": processes }));

        self.out.send(json!({ "id": id, "result": result }));
    }

    pub(super) fn stop_process(&mut self, id: Value, params: &Value) {
        let Some(session) = self.named_session(params) else {
            return self.out.send(error_frame(id, -32602, "unknown session"));
        };
        let Some(process) = params.get("id").and_then(Value::as_str) else {
            return self.out.send(error_frame(
                id,
                -32602,
                "id is required (a string such as p1)",
            ));
        };
        let stop = self
            .cfg
            .tools
            .iter()
            .filter(|tool| tool.controls_processes())
            .map(|tool| tool.stop_process_for_person(session, process))
            .next()
            .unwrap_or_else(|| Err("this agent keeps no processes".into()));
        let stop = match stop {
            Ok(stop) => stop,
            Err(reason) => {
                return self
                    .out
                    .send(error_frame(id, -32602, &self.cfg.scrub.scrub(&reason)))
            }
        };
        let (tx, scrub, answer_id) = (self.tx.clone(), self.cfg.scrub.clone(), id.clone());

        // The process is signalled already. Its end is waited for off this thread, which must go on hearing a cancel, and the
        // answer is handed back to be sent by the one writer.
        let spawned = thread::Builder::new().spawn(move || {
            crate::thread_hardening::this_thread();

            let process = stop.finish();
            let result = scrub.scrub_json(&json!({ "process": process }));

            let _ = tx.send(Ev::Frame(json!({ "id": answer_id, "result": result })));
        });

        if let Err(error) = spawned {
            eprintln!("neore-host agent: could not wait for a stopped process ({error})");
            self.out.send(error_frame(
                id,
                -32603,
                "the process was signalled to stop, but its end could not be waited for",
            ));
        }
    }
}
