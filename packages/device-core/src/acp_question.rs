//! Form questions from coding agents, answered once: in this computer's own window, or by the
//! backend for the web and the phone.
//!
//! The desktop turns the agent's form into [`Field`]s (its own ids, never the agent's keys) and registers the question
//! here, then waits for the outcome. This module is the one place that decides what an answer may be, whoever sends it:
//! every answer is checked against the fields of the question that is still waiting, and the first valid one wins. A
//! later one, or one for another session, finds nothing ([`ALREADY_ANSWERED`]); an invalid one is refused and leaves the
//! question waiting.
//!
//! A form never carries a secret (the desktop declines such a form before it gets here), and an answer is the person's
//! own words, so it authorises nothing: a question of a tainted or restored session may be answered from anywhere, unlike
//! a permission request. Nothing here logs a message, a label or an answer.
//!
//! The limits below are pinned to the desktop's (`apps/desktop/src/acp/question.ts`) by a test there.

use std::collections::HashSet;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// How long a question waits before the agent is told it expired.
pub(crate) const WAIT: Duration = Duration::from_secs(30 * 60);

/// Every cap below is in UTF-16 code units (JavaScript's `.length`), because the backend's validators count that way; only an
/// agent's own text `min`/`max` (a field's bounds) are in code points, as JSON Schema has it.
pub const MAX_FIELDS: usize = 10;
pub const MAX_CHOICES: usize = 50;
pub const MAX_LABEL_CHARS: usize = 200;
pub const MAX_DESCRIPTION_CHARS: usize = 500;
pub const MAX_MESSAGE_CHARS: usize = 2000;
pub const MAX_TEXT_ANSWER_CHARS: usize = 4000;
/// Questions one session may have waiting. Each holds a worker thread for up to `WAIT` and brings the window to the
/// front: past this the agent is answered `cancelled`.
pub const MAX_WAITING_PER_SESSION: usize = 16;
/// The largest whole number a JSON number holds exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// What a remote or local answer gets for a question that is gone (answered, cancelled, expired) or is not this
/// session's. The backend shows it as "already answered".
pub const ALREADY_ANSWERED: &str = "already_answered";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Text,
    Number,
    Integer,
    Boolean,
    Choice,
    MultiChoice,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    Email,
    Uri,
    Date,
    #[serde(rename = "date-time")]
    DateTime,
}

/// The value of one answer: text, a number, a boolean, or choice INDEXES (one for `choice`, distinct for
/// `multi_choice`). A default has the same encoding.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum AnswerValue {
    Bool(bool),
    Text(String),
    Picks(Vec<u32>),
    Number(f64),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Answer {
    pub id: String,
    pub value: AnswerValue,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Field {
    pub id: String,
    pub kind: Kind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<Format>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<AnswerValue>,
}

/// What the main process registers. The desktop made every field of it, from the agent's form.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionRequest {
    pub agent_label: String,
    pub fields: Vec<Field>,
    pub message: String,
    /// The id the backend and the phone know this question by (`question_request` in the turn post).
    #[serde(default)]
    pub request_id: String,
    /// The host's session id, not the agent's.
    pub session_id: String,
}

/// What the agent gets, as the desktop maps it back to the form's `accept`, `decline` or `cancel`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", tag = "outcome")]
pub enum Outcome {
    Answered {
        answers: Vec<Answer>,
    },
    Declined,
    Cancelled,
    /// The wait ran out.
    Expired,
}

/// One settled question, for the audit log: the agent's label and the outcome, nothing the person or the agent wrote.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answered {
    pub agent_label: String,
    pub decision: &'static str,
    pub id: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingView {
    pub agent_label: String,
    pub fields: Vec<Field>,
    pub id: u64,
    pub message: String,
    pub request_id: String,
    pub session_id: String,
    /// How long the question still waits, for the window's countdown.
    pub wait_left_ms: u64,
}

/// A question that is in the queue and has not ended: [`AcpQuestions::wait`] blocks on it.
pub struct Waiting {
    id: u64,
    receiver: Receiver<Outcome>,
}

struct Pending {
    asked: Instant,
    id: u64,
    request: QuestionRequest,
    sender: Sender<Outcome>,
}

impl Pending {
    /// Whether the backend's ids name this question. One without a request id is only the window's.
    fn is_named(&self, session_id: &str, request_id: &str) -> bool {
        !request_id.is_empty()
            && self.request.request_id == request_id
            && self.request.session_id == session_id
    }
}

#[derive(Default)]
pub struct AcpQuestions {
    next_id: Mutex<u64>,
    queue: Mutex<Vec<Pending>>,
}

/// Code points: what an agent's own `minLength`/`maxLength` count.
fn characters(text: &str) -> usize {
    text.chars().count()
}

/// UTF-16 code units: what every cap of this module counts.
fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

fn within(count: usize, min: Option<f64>, max: Option<f64>) -> bool {
    let count = count as f64;

    min.is_none_or(|min| count >= min) && max.is_none_or(|max| count <= max)
}

/// `a@b.c`: one `@`, something on both sides, a dot inside the domain, no whitespace. A light check; the agent judges
/// the rest.
fn email_ok(text: &str) -> bool {
    let Some((local, domain)) = text.split_once('@') else {
        return false;
    };

    !local.is_empty()
        && !domain.contains('@')
        && !text.chars().any(char::is_whitespace)
        && domain.split_once('.').is_some_and(|(head, tail)| {
            !head.is_empty() && !tail.is_empty() && !domain.ends_with('.')
        })
}

/// A scheme, a colon and something after it, no whitespace.
fn uri_ok(text: &str) -> bool {
    let Some((scheme, rest)) = text.split_once(':') else {
        return false;
    };
    let mut letters = scheme.chars();

    letters
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic())
        && letters.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        && !rest.is_empty()
        && !text.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn digits(text: &str, len: usize) -> Option<u32> {
    (text.len() == len && text.bytes().all(|b| b.is_ascii_digit()))
        .then(|| text.parse().ok())
        .flatten()
}

/// `YYYY-MM-DD`, a real calendar day.
fn date_ok(text: &str) -> bool {
    let mut parts = text.split('-');
    let (Some(year), Some(month), Some(day), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let (Some(year), Some(month), Some(day)) = (digits(year, 4), digits(month, 2), digits(day, 2))
    else {
        return false;
    };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };

    (1..=days).contains(&day)
}

/// `date` `T` `HH:MM[:SS[.fraction]]` and `Z` or `+HH:MM`, as RFC 3339 has it.
fn date_time_ok(text: &str) -> bool {
    let Some((date, time)) = text.split_once(['T', 't']) else {
        return false;
    };

    if !date_ok(date) {
        return false;
    }

    let (clock, offset) = if let Some(clock) = time.strip_suffix(['Z', 'z']) {
        (clock, None)
    } else if let Some(at) = time.rfind(['+', '-']) {
        (&time[..at], Some(&time[at + 1..]))
    } else {
        return false;
    };

    if let Some(offset) = offset {
        let Some((hours, minutes)) = offset.split_once(':') else {
            return false;
        };

        if !digits(hours, 2).is_some_and(|h| h <= 23)
            || !digits(minutes, 2).is_some_and(|m| m <= 59)
        {
            return false;
        }
    }

    let (whole, fraction) = clock
        .split_once('.')
        .map_or((clock, None), |(a, b)| (a, Some(b)));

    if fraction.is_some_and(|f| f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }

    let mut parts = whole.split(':');
    let (Some(hours), Some(minutes), seconds, None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };

    digits(hours, 2).is_some_and(|h| h <= 23)
        && digits(minutes, 2).is_some_and(|m| m <= 59)
        && seconds.is_none_or(|s| digits(s, 2).is_some_and(|s| s <= 60))
        && (fraction.is_none() || seconds.is_some())
}

/// Whether `value` is a fitting answer for `field`: the kind, the bounds and the required mark. The reason is a fixed
/// phrase and never repeats the value.
fn check_value(field: &Field, value: &AnswerValue) -> Result<(), &'static str> {
    match (field.kind, value) {
        (Kind::Text, AnswerValue::Text(text)) => {
            let count = characters(text);

            if units(text) > MAX_TEXT_ANSWER_CHARS {
                return Err("too long");
            }

            if field.required && count == 0 {
                return Err("required");
            }

            if !within(count, field.min, field.max) {
                return Err("wrong length");
            }

            let fits = match field.format {
                None => true,
                Some(_) if text.is_empty() && !field.required => true,
                Some(Format::Email) => email_ok(text),
                Some(Format::Uri) => uri_ok(text),
                Some(Format::Date) => date_ok(text),
                Some(Format::DateTime) => date_time_ok(text),
            };

            if fits {
                Ok(())
            } else {
                Err("wrong format")
            }
        }
        (Kind::Number | Kind::Integer, AnswerValue::Number(number)) => {
            if !number.is_finite() {
                return Err("not a number");
            }

            if field.kind == Kind::Integer
                && (number.fract() != 0.0 || number.abs() > MAX_SAFE_INTEGER)
            {
                return Err("not a whole number");
            }

            if field.min.is_some_and(|min| *number < min)
                || field.max.is_some_and(|max| *number > max)
            {
                return Err("out of range");
            }

            Ok(())
        }
        (Kind::Boolean, AnswerValue::Bool(_)) => Ok(()),
        (Kind::Choice | Kind::MultiChoice, AnswerValue::Picks(picks)) => {
            let known = field.choices.as_ref().map_or(0, Vec::len);

            if picks.iter().any(|pick| *pick as usize >= known) {
                return Err("not a choice");
            }

            if picks.iter().collect::<HashSet<_>>().len() != picks.len() {
                return Err("a choice twice");
            }

            if field.kind == Kind::Choice {
                return if picks.len() == 1 {
                    Ok(())
                } else {
                    Err("pick exactly one")
                };
            }

            let floor = field
                .min
                .unwrap_or(0.0)
                .max(if field.required { 1.0 } else { 0.0 });

            if (picks.len() as f64) < floor || field.max.is_some_and(|max| picks.len() as f64 > max)
            {
                return Err("wrong number of picks");
            }

            Ok(())
        }
        _ => Err("wrong kind of value"),
    }
}

fn is_field_id(id: &str) -> bool {
    id.strip_prefix('f').is_some_and(|digits| {
        (1..=2).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
    })
}

fn finite_bound(bound: Option<f64>) -> bool {
    bound.is_none_or(f64::is_finite)
}

fn label_ok(text: &str, max: usize) -> bool {
    (1..=max).contains(&units(text))
}

/// The fields as the core takes them: counts, lengths and ids checked, a default that does not fit dropped.
/// `None` for a form the core will not ask.
fn checked_fields(fields: Vec<Field>) -> Option<Vec<Field>> {
    if fields.is_empty() || fields.len() > MAX_FIELDS {
        return None;
    }

    let mut ids = HashSet::new();
    let mut checked = Vec::with_capacity(fields.len());

    for mut field in fields {
        let has_choices = matches!(field.kind, Kind::Choice | Kind::MultiChoice);
        let ranged = matches!(
            field.kind,
            Kind::Text | Kind::Number | Kind::Integer | Kind::MultiChoice
        );

        if !is_field_id(&field.id)
            || !ids.insert(field.id.clone())
            || !label_ok(&field.label, MAX_LABEL_CHARS)
            || field
                .description
                .as_ref()
                .is_some_and(|text| units(text) > MAX_DESCRIPTION_CHARS)
            || !finite_bound(field.min)
            || !finite_bound(field.max)
            || (!ranged && (field.min.is_some() || field.max.is_some()))
            || field.min.zip(field.max).is_some_and(|(min, max)| min > max)
            || (field.format.is_some() && field.kind != Kind::Text)
        {
            return None;
        }

        match (&field.choices, has_choices) {
            (Some(choices), true) => {
                let mut seen = HashSet::new();

                if choices.is_empty()
                    || choices.len() > MAX_CHOICES
                    || choices
                        .iter()
                        .any(|choice| !label_ok(choice, MAX_LABEL_CHARS) || !seen.insert(choice))
                {
                    return None;
                }
            }
            (None, false) => {}
            _ => return None,
        }

        if let Some(default) = field.default.take() {
            // Checked as an optional field, so an empty default is not read as a missing answer.
            let probe = Field {
                default: None,
                required: false,
                ..field.clone()
            };

            if check_value(&probe, &default).is_ok() {
                field.default = Some(default);
            }
        }

        checked.push(field);
    }

    Some(checked)
}

/// Every rule of an answer against the question's own fields: known and distinct ids, the kind and bounds of each
/// value, every required field present. The reason names a field id and a fixed phrase, never a value.
fn check_answers(fields: &[Field], answers: &[Answer]) -> Result<(), String> {
    let mut seen = HashSet::new();

    for answer in answers {
        let field = fields
            .iter()
            .find(|field| field.id == answer.id)
            .ok_or("an answer to a field the question does not have")?;

        if !seen.insert(field.id.as_str()) {
            return Err(format!("{}: answered twice", field.id));
        }

        check_value(field, &answer.value).map_err(|reason| format!("{}: {reason}", field.id))?;
    }

    match fields
        .iter()
        .find(|field| field.required && !seen.contains(field.id.as_str()))
    {
        Some(field) => Err(format!("{}: required", field.id)),
        None => Ok(()),
    }
}

enum Target<'a> {
    Id(u64),
    Remote {
        request_id: &'a str,
        session_id: &'a str,
    },
}

enum Verdict {
    Accept(Vec<Answer>),
    Decline,
}

impl AcpQuestions {
    /// Queues a question and blocks until it is answered, declined, cancelled or the wait runs out (`expired`).
    /// A form the core will not ask (counts, lengths, ids) and a session with too many waiting are `cancelled` at once.
    /// `on_queued` runs once the question is visible, with its id.
    #[cfg(test)]
    fn ask(&self, request: QuestionRequest, on_queued: impl FnOnce(u64)) -> Outcome {
        self.ask_within(request, WAIT, on_queued)
    }

    #[cfg(test)]
    fn ask_within(
        &self,
        request: QuestionRequest,
        wait: Duration,
        on_queued: impl FnOnce(u64),
    ) -> Outcome {
        match self.enqueue(request) {
            Ok(waiting) => {
                on_queued(waiting.id);

                self.wait(waiting, wait)
            }
            Err(outcome) => outcome,
        }
    }

    /// Puts a question in the queue now and returns at once: the question is visible, and a cancel of its session or
    /// request finds it, before this returns. `Err` is the outcome of a question the core will not ask (a form that
    /// does not fit its counts and lengths, or a session with too many waiting): it is never queued.
    pub fn enqueue(&self, request: QuestionRequest) -> Result<Waiting, Outcome> {
        let Some(fields) = checked_fields(request.fields) else {
            return Err(Outcome::Cancelled);
        };

        if units(&request.message) > MAX_MESSAGE_CHARS || request.request_id.len() > 128 {
            return Err(Outcome::Cancelled);
        }

        let request = QuestionRequest { fields, ..request };
        let (sender, receiver) = channel();
        let id = {
            let mut queue = self.queue.lock().unwrap();

            if queue
                .iter()
                .filter(|pending| pending.request.session_id == request.session_id)
                .count()
                >= MAX_WAITING_PER_SESSION
            {
                return Err(Outcome::Cancelled);
            }

            let mut next = self.next_id.lock().unwrap();
            *next += 1;
            queue.push(Pending {
                asked: Instant::now(),
                id: *next,
                request,
                sender,
            });
            *next
        };

        Ok(Waiting { id, receiver })
    }

    /// Blocks until a queued question is answered, declined, cancelled or `wait` runs out (`expired`).
    pub fn wait(&self, waiting: Waiting, wait: Duration) -> Outcome {
        let Waiting { id, receiver } = waiting;

        receiver.recv_timeout(wait).unwrap_or_else(|_| {
            let mut queue = self.queue.lock().unwrap();
            let before = queue.len();

            queue.retain(|pending| pending.id != id);

            // An answer that landed between the timeout and the lock was sent and is still in the channel.
            if queue.len() == before {
                receiver.try_recv().unwrap_or(Outcome::Expired)
            } else {
                Outcome::Expired
            }
        })
    }

    pub fn view(&self) -> Vec<PendingView> {
        self.queue
            .lock()
            .unwrap()
            .iter()
            .map(|pending| PendingView {
                agent_label: pending.request.agent_label.clone(),
                fields: pending.request.fields.clone(),
                id: pending.id,
                message: pending.request.message.clone(),
                request_id: pending.request.request_id.clone(),
                session_id: pending.request.session_id.clone(),
                wait_left_ms: WAIT.saturating_sub(pending.asked.elapsed()).as_millis() as u64,
            })
            .collect()
    }

    /// The one function that takes an answer, for the window and the backend alike. The first valid answer wins; one
    /// for a question that is gone or another session's is [`ALREADY_ANSWERED`]; an invalid one leaves the question
    /// waiting and says which field and why.
    fn settle(&self, target: Target, verdict: Verdict) -> Result<Answered, String> {
        let mut queue = self.queue.lock().unwrap();
        let index = queue
            .iter()
            .position(|pending| match target {
                Target::Id(id) => pending.id == id,
                Target::Remote {
                    request_id,
                    session_id,
                } => pending.is_named(session_id, request_id),
            })
            .ok_or(ALREADY_ANSWERED)?;
        let (outcome, decision) = match verdict {
            Verdict::Accept(answers) => {
                check_answers(&queue[index].request.fields, &answers)?;

                (Outcome::Answered { answers }, "answered")
            }
            Verdict::Decline => (Outcome::Declined, "declined"),
        };
        let pending = queue.remove(index);
        let summary = Answered {
            agent_label: pending.request.agent_label.clone(),
            decision,
            id: pending.id,
        };

        let _ = pending.sender.send(outcome);

        Ok(summary)
    }

    /// The window's answer, by the question's numeric id.
    pub fn answer(&self, id: u64, answers: Vec<Answer>) -> Result<Answered, String> {
        self.settle(Target::Id(id), Verdict::Accept(answers))
    }

    /// The window's "Decline".
    pub fn decline(&self, id: u64) -> Result<Answered, String> {
        self.settle(Target::Id(id), Verdict::Decline)
    }

    /// The backend's answer, by the session and request ids of its `question_request` event. Accepted for a tainted or
    /// restored session too: an answer is the person's own words, as a message is, and authorises nothing.
    pub fn answer_remote(
        &self,
        session_id: &str,
        request_id: &str,
        answers: Vec<Answer>,
    ) -> Result<Answered, String> {
        self.settle(
            Target::Remote {
                request_id,
                session_id,
            },
            Verdict::Accept(answers),
        )
    }

    pub fn decline_remote(&self, session_id: &str, request_id: &str) -> Result<Answered, String> {
        self.settle(
            Target::Remote {
                request_id,
                session_id,
            },
            Verdict::Decline,
        )
    }

    /// Answers one question `cancelled`: the agent withdrew its own request. `false` when it is already gone.
    pub fn cancel_request(&self, session_id: &str, request_id: &str) -> bool {
        let mut queue = self.queue.lock().unwrap();
        let Some(index) = queue
            .iter()
            .position(|pending| pending.is_named(session_id, request_id))
        else {
            return false;
        };
        let pending = queue.remove(index);

        let _ = pending.sender.send(Outcome::Cancelled);

        true
    }

    /// Answers every question of one session `cancelled`: the host sent `session/cancel`, or the agent ended.
    pub fn cancel_session(&self, session_id: &str) -> usize {
        let mut queue = self.queue.lock().unwrap();
        let (cancelled, kept): (Vec<_>, Vec<_>) = queue
            .drain(..)
            .partition(|pending| pending.request.session_id == session_id);

        *queue = kept;

        for pending in &cancelled {
            let _ = pending.sender.send(Outcome::Cancelled);
        }

        cancelled.len()
    }

    /// Closing the window is a "no" to everything it was asking, as for a permission request.
    pub fn decline_all(&self) -> Vec<Answered> {
        self.queue
            .lock()
            .unwrap()
            .drain(..)
            .map(|pending| {
                let _ = pending.sender.send(Outcome::Declined);

                Answered {
                    agent_label: pending.request.agent_label,
                    decision: "declined",
                    id: pending.id,
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::thread;

    use super::*;

    fn field(id: &str, kind: Kind, required: bool) -> Field {
        Field {
            id: id.into(),
            kind,
            label: format!("Label {id}"),
            description: None,
            required,
            choices: matches!(kind, Kind::Choice | Kind::MultiChoice)
                .then(|| vec!["a".into(), "b".into(), "c".into()]),
            min: None,
            max: None,
            format: None,
            default: None,
        }
    }

    fn request(session: &str, request_id: &str, fields: Vec<Field>) -> QuestionRequest {
        QuestionRequest {
            agent_label: "Agent".into(),
            fields,
            message: "Which one?".into(),
            request_id: request_id.into(),
            session_id: session.into(),
        }
    }

    fn text(id: &str, value: &str) -> Answer {
        Answer {
            id: id.into(),
            value: AnswerValue::Text(value.into()),
        }
    }

    fn number(id: &str, value: f64) -> Answer {
        Answer {
            id: id.into(),
            value: AnswerValue::Number(value),
        }
    }

    type Waiting = thread::JoinHandle<Outcome>;

    fn queue(questions: &Arc<AcpQuestions>, request: QuestionRequest) -> (u64, Waiting) {
        let (seen, ready) = channel();
        let questions = questions.clone();
        let handle = thread::spawn(move || {
            questions.ask(request, |id| {
                seen.send(id).unwrap();
            })
        });

        (ready.recv().unwrap(), handle)
    }

    fn one_text() -> Vec<Field> {
        vec![field("f0", Kind::Text, true)]
    }

    #[test]
    fn an_answer_reaches_the_agent_and_empties_the_queue() {
        let questions = Arc::new(AcpQuestions::default());
        let (id, waiting) = queue(&questions, request("s1", "q1", one_text()));
        let summary = questions.answer(id, vec![text("f0", "hello")]).unwrap();

        assert_eq!(summary.decision, "answered");
        assert_eq!(
            waiting.join().unwrap(),
            Outcome::Answered {
                answers: vec![text("f0", "hello")]
            }
        );
        assert!(questions.view().is_empty());
    }

    #[test]
    fn a_decline_gives_declined_and_the_first_answer_wins() {
        let questions = Arc::new(AcpQuestions::default());
        let (id, waiting) = queue(&questions, request("s1", "q1", one_text()));

        questions.decline_remote("s1", "q1").unwrap();

        assert_eq!(waiting.join().unwrap(), Outcome::Declined);
        assert_eq!(
            questions.answer(id, vec![text("f0", "late")]).unwrap_err(),
            ALREADY_ANSWERED
        );
        assert_eq!(questions.decline(id).unwrap_err(), ALREADY_ANSWERED);
        assert_eq!(
            questions
                .answer_remote("s1", "q1", vec![text("f0", "late")])
                .unwrap_err(),
            ALREADY_ANSWERED
        );
    }

    #[test]
    fn a_remote_answer_for_another_session_or_an_empty_id_finds_nothing() {
        let questions = Arc::new(AcpQuestions::default());
        let (_, waiting) = queue(&questions, request("s1", "q1", one_text()));

        for (session, id) in [("s2", "q1"), ("s1", "q2"), ("s1", "")] {
            assert_eq!(
                questions
                    .answer_remote(session, id, vec![text("f0", "x")])
                    .unwrap_err(),
                ALREADY_ANSWERED
            );
            assert_eq!(
                questions.decline_remote(session, id).unwrap_err(),
                ALREADY_ANSWERED
            );
        }

        assert_eq!(questions.view().len(), 1);
        questions.cancel_session("s1");
        assert_eq!(waiting.join().unwrap(), Outcome::Cancelled);
    }

    #[test]
    fn a_bad_answer_leaves_the_question_waiting_and_a_good_one_still_wins() {
        let questions = Arc::new(AcpQuestions::default());
        let (id, waiting) = queue(&questions, request("s1", "q1", one_text()));
        let error = questions.answer(id, vec![number("f0", 3.0)]).unwrap_err();

        assert_eq!(error, "f0: wrong kind of value");
        assert!(!error.contains('3'));
        assert!(questions.answer_remote("s1", "q1", vec![]).is_err());
        assert_eq!(questions.view().len(), 1);

        questions
            .answer_remote("s1", "q1", vec![text("f0", "ok")])
            .unwrap();
        assert!(matches!(waiting.join().unwrap(), Outcome::Answered { .. }));
    }

    #[test]
    fn cancel_session_cancels_only_that_session() {
        let questions = Arc::new(AcpQuestions::default());
        let (_, one) = queue(&questions, request("s1", "q1", one_text()));
        let (_, two) = queue(&questions, request("s2", "q2", one_text()));

        assert_eq!(questions.cancel_session("s1"), 1);
        assert_eq!(one.join().unwrap(), Outcome::Cancelled);
        assert_eq!(questions.view().len(), 1);
        questions.decline_remote("s2", "q2").unwrap();
        assert_eq!(two.join().unwrap(), Outcome::Declined);
    }

    #[test]
    fn the_agent_withdrawing_one_request_cancels_only_that_question() {
        let questions = Arc::new(AcpQuestions::default());
        let (_, one) = queue(&questions, request("s1", "q1", one_text()));
        let (_, two) = queue(&questions, request("s1", "q2", one_text()));

        assert!(!questions.cancel_request("s2", "q1"));
        assert!(!questions.cancel_request("s1", ""));
        assert!(questions.cancel_request("s1", "q1"));
        assert!(!questions.cancel_request("s1", "q1"));
        assert_eq!(one.join().unwrap(), Outcome::Cancelled);
        let left = questions.view();
        assert_eq!(left.len(), 1);
        // The window's countdown starts from the wait the core itself holds.
        assert!(left[0].wait_left_ms <= WAIT.as_millis() as u64);
        assert!(left[0].wait_left_ms > WAIT.as_millis() as u64 - 60_000);
        questions.decline_remote("s1", "q2").unwrap();
        assert_eq!(two.join().unwrap(), Outcome::Declined);
    }

    #[test]
    fn closing_the_window_declines_everything() {
        let questions = Arc::new(AcpQuestions::default());
        let (_, one) = queue(&questions, request("s1", "q1", one_text()));
        let (_, two) = queue(&questions, request("s2", "q2", one_text()));
        let summaries = questions.decline_all();

        assert_eq!(summaries.len(), 2);
        assert!(summaries
            .iter()
            .all(|summary| summary.decision == "declined"));
        assert_eq!(one.join().unwrap(), Outcome::Declined);
        assert_eq!(two.join().unwrap(), Outcome::Declined);
    }

    #[test]
    fn a_question_that_waits_too_long_expires_and_leaves_the_queue() {
        let questions = AcpQuestions::default();
        let mut queued = None;
        let outcome = questions.ask_within(
            request("s1", "q1", one_text()),
            Duration::from_millis(20),
            |id| queued = Some(id),
        );

        assert!(queued.is_some());
        assert_eq!(outcome, Outcome::Expired);
        assert!(questions.view().is_empty());
        assert_eq!(
            questions.decline_remote("s1", "q1").unwrap_err(),
            ALREADY_ANSWERED
        );
    }

    #[test]
    fn a_session_has_at_most_sixteen_waiting_and_the_rest_are_cancelled() {
        let questions = Arc::new(AcpQuestions::default());
        let waiting: Vec<_> = (0..MAX_WAITING_PER_SESSION)
            .map(|n| queue(&questions, request("s1", &format!("q{n}"), one_text())).1)
            .collect();

        assert_eq!(
            questions.ask(request("s1", "over", one_text()), |_| panic!("queued")),
            Outcome::Cancelled
        );

        // Another session is not held back by it.
        let (_, other) = queue(&questions, request("s2", "other", one_text()));

        questions.cancel_session("s1");
        questions.cancel_session("s2");
        assert!(other.join().is_ok());

        for handle in waiting {
            assert_eq!(handle.join().unwrap(), Outcome::Cancelled);
        }
    }

    #[test]
    fn a_form_the_core_will_not_ask_is_cancelled_without_being_queued() {
        let questions = AcpQuestions::default();
        let many: Vec<Field> = (0..=MAX_FIELDS)
            .map(|n| field(&format!("f{n}"), Kind::Boolean, false))
            .collect();
        let mut long_label = field("f0", Kind::Text, false);
        long_label.label = "x".repeat(MAX_LABEL_CHARS + 1);
        let mut empty_label = field("f0", Kind::Text, false);
        empty_label.label.clear();
        let mut no_choices = field("f0", Kind::Choice, false);
        no_choices.choices = None;
        let mut text_choices = field("f0", Kind::Text, false);
        text_choices.choices = Some(vec!["a".into()]);
        let mut same_choices = field("f0", Kind::Choice, false);
        same_choices.choices = Some(vec!["a".into(), "a".into()]);
        let mut too_many_choices = field("f0", Kind::Choice, false);
        too_many_choices.choices = Some((0..=MAX_CHOICES).map(|n| n.to_string()).collect());
        let mut bad_bounds = field("f0", Kind::Number, false);
        bad_bounds.min = Some(5.0);
        bad_bounds.max = Some(1.0);
        let mut nan = field("f0", Kind::Number, false);
        nan.min = Some(f64::NAN);
        let mut ranged_boolean = field("f0", Kind::Boolean, false);
        ranged_boolean.min = Some(1.0);
        let mut format_on_number = field("f0", Kind::Number, false);
        format_on_number.format = Some(Format::Email);
        let mut long_description = field("f0", Kind::Text, false);
        long_description.description = Some("x".repeat(MAX_DESCRIPTION_CHARS + 1));
        let cases: Vec<Vec<Field>> = vec![
            vec![],
            many,
            vec![
                field("f0", Kind::Text, false),
                field("f0", Kind::Text, false),
            ],
            vec![field("name", Kind::Text, false)],
            vec![field("f123", Kind::Text, false)],
            vec![field("f", Kind::Text, false)],
            vec![long_label],
            vec![empty_label],
            vec![no_choices],
            vec![text_choices],
            vec![same_choices],
            vec![too_many_choices],
            vec![bad_bounds],
            vec![nan],
            vec![ranged_boolean],
            vec![format_on_number],
            vec![long_description],
        ];

        for fields in cases {
            let outcome = questions.ask(request("s1", "q", fields.clone()), |_| {
                panic!("queued {fields:?}")
            });

            assert_eq!(outcome, Outcome::Cancelled);
        }

        let mut long_message = request("s1", "q", one_text());
        long_message.message = "x".repeat(MAX_MESSAGE_CHARS + 1);
        assert_eq!(
            questions.ask(long_message, |_| panic!("queued")),
            Outcome::Cancelled
        );
    }

    #[test]
    fn a_question_is_queued_before_its_wait_so_a_cancel_between_the_two_still_finds_it() {
        let questions = AcpQuestions::default();
        let waiting = questions.enqueue(request("s1", "q1", one_text())).unwrap();

        // Visible, and withdrawn by id or cancelled with its session, before anything has waited on it.
        assert_eq!(questions.view().len(), 1);
        assert!(questions.cancel_request("s1", "q1"));
        assert_eq!(
            questions.wait(waiting, Duration::from_secs(5)),
            Outcome::Cancelled
        );

        let waiting = questions.enqueue(request("s1", "q2", one_text())).unwrap();

        assert_eq!(questions.cancel_session("s1"), 1);
        assert_eq!(
            questions.wait(waiting, Duration::from_secs(5)),
            Outcome::Cancelled
        );
        assert_eq!(
            questions.enqueue(request("s1", "q3", vec![])).err(),
            Some(Outcome::Cancelled)
        );
    }

    /// The caps are in UTF-16 units, as the backend counts them: an emoji is two, so `n` of them are `2n`.
    #[test]
    fn every_cap_counts_utf_16_units_with_an_emoji_at_the_limit() {
        let questions = AcpQuestions::default();
        let asked = |fields: Vec<Field>, message: &str| {
            let mut request = request("s1", "q", fields);

            request.message = message.into();
            checked_fields(request.fields.clone()).is_some()
                && units(&request.message) <= MAX_MESSAGE_CHARS
        };
        let emoji = |units: usize| "😀".repeat(units / 2);
        // 200 units of emoji fit; one 'a' more is 201 units but still 101 characters.
        let edge = |limit: usize| (format!("{}a", emoji(limit)), emoji(limit));

        let (label_over, label_fits) = edge(MAX_LABEL_CHARS);
        let mut over = field("f0", Kind::Text, false);
        over.label = label_over;
        let mut fits = field("f0", Kind::Text, false);
        fits.label = label_fits;
        assert!(!asked(vec![over], "m"));
        assert!(asked(vec![fits], "m"));

        let (description_over, description_fits) = edge(MAX_DESCRIPTION_CHARS);
        let mut over = field("f0", Kind::Text, false);
        over.description = Some(description_over);
        let mut fits = field("f0", Kind::Text, false);
        fits.description = Some(description_fits);
        assert!(!asked(vec![over], "m"));
        assert!(asked(vec![fits], "m"));

        let (choice_over, choice_fits) = edge(MAX_LABEL_CHARS);
        let mut over = field("f0", Kind::Choice, false);
        over.choices = Some(vec![choice_over]);
        let mut fits = field("f0", Kind::Choice, false);
        fits.choices = Some(vec![choice_fits]);
        assert!(!asked(vec![over], "m"));
        assert!(asked(vec![fits], "m"));

        let (message_over, message_fits) = edge(MAX_MESSAGE_CHARS);
        assert!(!asked(one_text(), &message_over));
        assert!(asked(one_text(), &message_fits));
        // And the real entry point refuses the same message without queueing it.
        let mut long = request("s1", "q", one_text());
        long.message = message_over;
        assert_eq!(questions.enqueue(long).err(), Some(Outcome::Cancelled));
        assert!(questions.view().is_empty());

        // A text answer: 4,000 units fit, 4,001 do not, though they are 2,001 characters.
        let free = field("f0", Kind::Text, false);
        let (answer_over, answer_fits) = edge(MAX_TEXT_ANSWER_CHARS);

        assert!(accepts(&free, AnswerValue::Text(answer_fits)));
        assert!(!accepts(&free, AnswerValue::Text(answer_over)));
    }

    #[test]
    fn a_default_that_does_not_fit_is_dropped_and_one_that_fits_is_kept() {
        let mut good = field("f0", Kind::Integer, false);
        good.min = Some(1.0);
        good.default = Some(AnswerValue::Number(3.0));
        let mut bad = field("f1", Kind::Integer, false);
        bad.default = Some(AnswerValue::Number(1.5));
        let mut wrong_kind = field("f2", Kind::Boolean, false);
        wrong_kind.default = Some(AnswerValue::Text("yes".into()));
        let checked = checked_fields(vec![good, bad, wrong_kind]).unwrap();

        assert_eq!(checked[0].default, Some(AnswerValue::Number(3.0)));
        assert_eq!(checked[1].default, None);
        assert_eq!(checked[2].default, None);
    }

    fn accepts(field: &Field, answer: AnswerValue) -> bool {
        check_answers(
            std::slice::from_ref(field),
            &[Answer {
                id: field.id.clone(),
                value: answer,
            }],
        )
        .is_ok()
    }

    #[test]
    fn text_answers_are_counted_in_characters_and_held_to_their_bounds() {
        let mut field = field("f0", Kind::Text, false);
        field.min = Some(2.0);
        field.max = Some(3.0);

        assert!(accepts(&field, AnswerValue::Text("äö".into())));
        assert!(accepts(&field, AnswerValue::Text("äöü".into())));
        assert!(!accepts(&field, AnswerValue::Text("a".into())));
        assert!(!accepts(&field, AnswerValue::Text("abcd".into())));
        // Four bytes, two characters: bytes are not what is counted.
        assert!(accepts(&field, AnswerValue::Text("😀😀".into())));

        let free = self::field("f0", Kind::Text, false);

        assert!(accepts(
            &free,
            AnswerValue::Text("x".repeat(MAX_TEXT_ANSWER_CHARS))
        ));
        assert!(!accepts(
            &free,
            AnswerValue::Text("x".repeat(MAX_TEXT_ANSWER_CHARS + 1))
        ));
        assert!(!accepts(&free, AnswerValue::Number(1.0)));
        assert!(!accepts(&free, AnswerValue::Bool(true)));
    }

    #[test]
    fn a_required_field_must_be_answered_and_a_required_text_is_not_empty() {
        let fields = vec![
            field("f0", Kind::Text, true),
            field("f1", Kind::Boolean, false),
        ];

        assert_eq!(check_answers(&fields, &[]).unwrap_err(), "f0: required");
        assert_eq!(
            check_answers(&fields, &[text("f0", "")]).unwrap_err(),
            "f0: required"
        );
        assert!(check_answers(&fields, &[text("f0", "x")]).is_ok());
        // An optional field may be left out, or its text left empty.
        let optional = vec![field("f0", Kind::Text, false)];

        assert!(check_answers(&optional, &[]).is_ok());
        assert!(check_answers(&optional, &[text("f0", "")]).is_ok());
    }

    #[test]
    fn ids_must_be_known_and_distinct() {
        let fields = vec![field("f0", Kind::Text, false)];

        assert!(check_answers(&fields, &[text("f9", "x")]).is_err());
        assert!(check_answers(&fields, &[text("__proto__", "x")]).is_err());
        assert_eq!(
            check_answers(&fields, &[text("f0", "x"), text("f0", "y")]).unwrap_err(),
            "f0: answered twice"
        );
    }

    #[test]
    fn numbers_are_finite_whole_when_integers_and_within_bounds() {
        let mut number_field = field("f0", Kind::Number, false);
        number_field.min = Some(-1.0);
        number_field.max = Some(10.5);
        let mut integer = field("f0", Kind::Integer, false);
        integer.max = Some(100.0);

        assert!(accepts(&number_field, AnswerValue::Number(2.5)));
        assert!(accepts(&number_field, AnswerValue::Number(10.5)));
        assert!(!accepts(&number_field, AnswerValue::Number(10.6)));
        assert!(!accepts(&number_field, AnswerValue::Number(-1.1)));
        assert!(!accepts(&number_field, AnswerValue::Number(f64::NAN)));
        assert!(!accepts(&number_field, AnswerValue::Number(f64::INFINITY)));
        assert!(!accepts(&number_field, AnswerValue::Text("2".into())));
        assert!(accepts(&integer, AnswerValue::Number(7.0)));
        assert!(!accepts(&integer, AnswerValue::Number(7.5)));
        assert!(!accepts(&integer, AnswerValue::Number(101.0)));

        let wide = field("f0", Kind::Integer, false);

        assert!(!accepts(&wide, AnswerValue::Number(1e300)));
    }

    #[test]
    fn a_boolean_takes_only_a_boolean() {
        let field = field("f0", Kind::Boolean, true);

        assert!(accepts(&field, AnswerValue::Bool(false)));
        assert!(!accepts(&field, AnswerValue::Number(1.0)));
        assert!(!accepts(&field, AnswerValue::Text("true".into())));
    }

    #[test]
    fn choices_are_indexes_in_range_one_for_a_choice_and_distinct_for_many() {
        let one = field("f0", Kind::Choice, false);
        let mut many = field("f0", Kind::MultiChoice, false);
        many.min = Some(1.0);
        many.max = Some(2.0);

        assert!(accepts(&one, AnswerValue::Picks(vec![2])));
        assert!(!accepts(&one, AnswerValue::Picks(vec![3])));
        assert!(!accepts(&one, AnswerValue::Picks(vec![])));
        assert!(!accepts(&one, AnswerValue::Picks(vec![0, 1])));
        assert!(!accepts(&one, AnswerValue::Text("a".into())));
        assert!(accepts(&many, AnswerValue::Picks(vec![2, 0])));
        assert!(!accepts(&many, AnswerValue::Picks(vec![])));
        assert!(!accepts(&many, AnswerValue::Picks(vec![0, 1, 2])));
        assert!(!accepts(&many, AnswerValue::Picks(vec![1, 1])));
        assert!(!accepts(&many, AnswerValue::Picks(vec![5])));

        let required = field("f0", Kind::MultiChoice, true);
        let optional = self::field("f0", Kind::MultiChoice, false);

        assert!(!accepts(&required, AnswerValue::Picks(vec![])));
        assert!(accepts(&optional, AnswerValue::Picks(vec![])));
    }

    #[test]
    fn formats_get_a_light_check() {
        let with = |format| {
            let mut field = field("f0", Kind::Text, true);
            field.format = Some(format);
            field
        };
        // The same rows the window's check is held to (`apps/desktop/src/device/window/question-form.test.ts`).
        let rows: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../tests/common/question_formats.json")).unwrap();
        let table: Vec<(Format, String, bool)> = rows
            .iter()
            .map(|row| {
                (
                    serde_json::from_value(row["format"].clone()).unwrap(),
                    row["value"].as_str().unwrap().to_owned(),
                    row["ok"].as_bool().unwrap(),
                )
            })
            .collect();

        for (format, value, ok) in table {
            assert_eq!(
                accepts(&with(format), AnswerValue::Text(value.clone())),
                ok,
                "{format:?} {value}"
            );
        }
    }

    #[test]
    fn an_answer_to_a_tainted_or_restored_session_is_taken_like_any_other() {
        // The core keeps no taint for questions: an answer is the person's own words and authorises nothing, so the
        // same remote answer that a permission request would refuse (`local_only`) is accepted here.
        let questions = Arc::new(AcpQuestions::default());
        let (_, waiting) = queue(&questions, request("tainted-session", "q1", one_text()));

        questions
            .answer_remote("tainted-session", "q1", vec![text("f0", "yes")])
            .unwrap();
        assert!(matches!(waiting.join().unwrap(), Outcome::Answered { .. }));
    }

    #[test]
    fn the_wire_shapes_round_trip() {
        let field: Field = serde_json::from_str(
            r#"{"id":"f1","kind":"multi_choice","label":"L","required":true,"choices":["a"],"min":1,"default":[0]}"#,
        )
        .unwrap();

        assert_eq!(field.kind, Kind::MultiChoice);
        assert_eq!(field.default, Some(AnswerValue::Picks(vec![0])));

        let answers: Vec<Answer> = serde_json::from_str(
            r#"[{"id":"f0","value":"x"},{"id":"f1","value":2},{"id":"f2","value":true},{"id":"f3","value":[0,1]}]"#,
        )
        .unwrap();

        assert_eq!(answers[1].value, AnswerValue::Number(2.0));
        assert_eq!(answers[2].value, AnswerValue::Bool(true));
        assert_eq!(answers[3].value, AnswerValue::Picks(vec![0, 1]));
        assert!(serde_json::from_str::<Answer>(r#"{"id":"f0","value":null}"#).is_err());
        assert!(serde_json::from_str::<Answer>(r#"{"id":"f0","value":"x","extra":1}"#).is_err());
        assert_eq!(
            serde_json::to_string(&Outcome::Declined).unwrap(),
            r#"{"outcome":"declined"}"#
        );
        assert_eq!(
            serde_json::to_string(&Outcome::Answered {
                answers: vec![text("f0", "x")]
            })
            .unwrap(),
            r#"{"outcome":"answered","answers":[{"id":"f0","value":"x"}]}"#
        );
    }
}
