//! Steering a running turn (arm `s11`): `neore/steer` adds the person's words to the turn at the next safe point, which is
//! after every call of a reply has its result and before the next request. Answered only with the arm on (without it the method is
//! one this agent does not have), and the handshake says so (`_meta["neore/steer"]`).
//!
//! A steer waits on the turn with its request left open, and its answer says what became of it: `applied` means the words are in
//! the conversation the next request sends and in the record; `applied: false` with a `reason` means they were not, and the
//! sender takes them back (the desktop sends them as an ordinary prompt). A steer never touches `turn.answers`, so it cannot
//! answer a permission request, and it is read by the same `handle` that reads a cancel, so it is also seen while one is open.

use super::*;

/// How many steers may wait on one turn.
pub(super) const MAX_PENDING: usize = 3;
/// The most characters the waiting steers of one turn hold together (and the most one may hold). Characters, not bytes: well
/// under the saved record's `MAX_FIELD`, so a line is never cut and the record equals the history.
pub(super) const MAX_CHARS: usize = 100_000;
/// The longest `steerId` a request may name.
const MAX_ID_CHARS: usize = 64;

/// A steer that waits for the turn to reach a safe point.
pub(super) struct Steer {
    /// The request's own id, kept as it came: it is answered when the steer is decided and is never a key of `turn.answers`.
    request: Value,
    id: String,
    text: String,
}

fn answer(request: Value, id: &str, applied: bool, reason: Option<&str>) -> Value {
    let mut result = json!({ "steerId": id, "applied": applied });

    if let Some(reason) = reason {
        result["reason"] = json!(reason);
    }

    json!({ "id": request, "result": result })
}

impl Agent {
    /// `neore/steer` `{ sessionId, steerId, text }`. The request is answered now when it cannot be queued; otherwise it waits.
    pub(super) fn steer(&mut self, request: Value, params: &Value, turn: Option<&mut Turn>) {
        let named = params.get("sessionId").and_then(Value::as_str);
        let id = params
            .get("steerId")
            .and_then(Value::as_str)
            .filter(|id| (1..=MAX_ID_CHARS).contains(&id.chars().count()));
        let text = params
            .get("text")
            .and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty());
        let (Some(named), Some(id), Some(text)) = (named, id, text) else {
            return self.out.send(error_frame(
                request,
                -32602,
                "sessionId, steerId and a text are required",
            ));
        };
        // Nothing runs, or another session does: the sender sends the words as a prompt, so no race loses them.
        let Some(turn) = turn.filter(|turn| turn.session == named) else {
            return self.out.send(answer(request, id, false, Some("no_turn")));
        };

        if turn.cancelled {
            return self.out.send(answer(request, id, false, Some("cancelled")));
        }

        if turn.steers.iter().any(|waiting| waiting.id == id) {
            return self.out.send(error_frame(
                request,
                -32602,
                "that steerId is already waiting",
            ));
        }

        let chars = text.chars().count();

        if turn.steers.len() >= MAX_PENDING || turn.steer_chars + chars > MAX_CHARS {
            return self.out.send(answer(request, id, false, Some("full")));
        }

        turn.steer_chars += chars;
        turn.steers.push(Steer {
            request,
            id: id.to_owned(),
            text: text.to_owned(),
        });
    }

    /// The safe point of a turn: every call of the last reply has its result and nothing runs. Each waiting steer joins the last
    /// message of the person (or opens one, after a reply with no calls), is written to the record and is answered `applied`.
    /// A turn that is cancelled, or has used its calls, applies nothing: its steers are returned when it ends. Whether any was
    /// applied, so the turn goes on.
    pub(super) fn apply_steers(&mut self, turn: &mut Turn) -> bool {
        if turn.steers.is_empty() || turn.cancelled || turn.calls >= self.cfg.step_cap {
            return false;
        }

        turn.steer_chars = 0;

        for steer in std::mem::take(&mut turn.steers) {
            // The words enter the history as a prompt's do; the record is scrubbed and cut by the one writer. Whether the record
            // could be written does not decide it: a session that is not saved goes on, as it does for a prompt.
            saved::add_prompt(&mut self.session(turn).history, &steer.text, true);
            self.save(&turn.session.clone(), Record::Steer { text: steer.text });
            self.out.send(answer(steer.request, &steer.id, true, None));
        }

        true
    }

    /// The turn ended with steers that were never applied: each is answered, before the prompt's own answer, so the sender takes
    /// the words back. A pipe that closed answers nothing (the caller does not come here).
    pub(super) fn return_steers(&mut self, turn: &mut Turn, end: &End) {
        let reason = if matches!(end, End::Cancelled) {
            "cancelled"
        } else {
            "turn_ended"
        };

        for steer in std::mem::take(&mut turn.steers) {
            self.out
                .send(answer(steer.request, &steer.id, false, Some(reason)));
        }

        turn.steer_chars = 0;
    }
}
