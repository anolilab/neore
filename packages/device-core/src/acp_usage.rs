//! What a signed `acp_usage_read` and `acp_usage_stop` may ask for, and the closed documents the computer signs back for them.
//!
//! Both come from the Diagnostics page on another device of the same person. A read names a view and nothing else; its answer is names of
//! programs, figures and the ids of sessions. A stop names a session, never a process: which programs that is, the desktop reads from the system
//! at that moment, and [`crate::usage::stop`] judges each again right before it is signalled.
//!
//! [`output`] is the only way an answer is signed. No field of it can hold a path, an argument or a variable: a name with a separator in it is
//! refused, and so is a field this file does not name.

use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};

use crate::acp_call::{id_of, refusal, AcpCommand};
use crate::envelope::CallEnvelope;
use crate::store::Host;

/// The backend keeps no more of an answer (`MAX_DEVICE_OUTPUT_BYTES`): a longer one would arrive cut, and say nothing.
pub const OUTPUT_MAX_BYTES: usize = 64 * 1024;
/// No program's name is longer (`usage.rs` reads the name of the executable).
const NAME_MAX: usize = 256;
const ID_MAX: usize = 128;

/// Signed as it was written.
type Figure = Number;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageView {
    Now,
    Hour,
    Day,
    Week,
}

/// The command of a verified call. Refused for a server, whose programs this computer does not measure, and for a call that names a chat: only a
/// person's own screen asks.
pub(crate) fn command(call: &CallEnvelope, host: Option<&Host>) -> Result<AcpCommand, String> {
    if host.is_some() {
        return refusal("what a server's programs use is not measured");
    }

    if call.thread_id.is_some() {
        return refusal("only the Diagnostics page asks for this, never a chat");
    }

    let input = &call.input;

    if call.tool == "acp_usage_read" {
        return input
            .get("view")
            .and_then(|view| UsageView::deserialize(view).ok())
            .map_or_else(
                || refusal("a read names now, or a period"),
                |view| Ok(AcpCommand::UsageRead { view }),
            );
    }

    let Some(force) = input.get("force").and_then(Value::as_bool) else {
        return refusal("a stop says whether it is forced");
    };

    // Without a session all that ended ones left is meant, so an id that is there and is none must not read as absent.
    match (input.get("sessionId"), id_of(input, "sessionId")) {
        (Some(_), None) => refusal("a stop names its session by a valid id"),
        (_, session_id) => Ok(AcpCommand::UsageStop { force, session_id }),
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Cpu,
    Memory,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Share {
    cpu: Figure,
    memory_kb: Figure,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Program {
    cpu: Figure,
    memory_kb: Figure,
    name: String,
    pid: u32,
    ppid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    read_rate: Option<Figure>,
    started_at: Figure,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    write_rate: Option<Figure>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct App {
    cpu: Figure,
    memory_kb: Figure,
    programs: Vec<Program>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Computer {
    cpu: Figure,
    memory_kb: Figure,
    total_memory_kb: Figure,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Session {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    agent_name: Option<String>,
    cpu: Figure,
    id: String,
    is_busy: bool,
    is_left: bool,
    memory_kb: Figure,
    programs: Vec<Program>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Bar {
    from: Figure,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    slow: Option<Kind>,
    to: Figure,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    used: Option<Figure>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionShare {
    cpu: Figure,
    id: String,
    is_left: bool,
    memory_kb: Figure,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Heaviest {
    cpu: Figure,
    memory_kb: Figure,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Moment {
    app: Share,
    cpu: Figure,
    from: Figure,
    memory_kb: Figure,
    programs: Vec<Heaviest>,
    sessions: Vec<SessionShare>,
    to: Figure,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SlowTime {
    are_others_more: bool,
    from: Figure,
    kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    to: Option<Figure>,
    worst: Moment,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum StopOutcome {
    Ended,
    Gone,
    Refused,
    Running,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    deny_unknown_fields,
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
enum Document {
    Now {
        app: App,
        at: Figure,
        computer: Computer,
        sessions: Vec<Session>,
        short: Vec<Kind>,
    },
    Past {
        bars: Vec<Bar>,
        is_kept: bool,
        period: UsageView,
        slow: Vec<SlowTime>,
        total_memory_kb: Figure,
    },
    Stop {
        outcome: StopOutcome,
    },
}

/// A name as `usage.rs` reads one, or an agent's: never a path, and nothing that could be read as more than one line.
fn name_ok(name: &str) -> bool {
    name.len() <= NAME_MAX && !name.contains(['/', '\\']) && !name.chars().any(char::is_control)
}

fn id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= ID_MAX && !id.contains(|c: char| c.is_control() || c == '/')
}

impl Document {
    fn shape_ok(&self) -> bool {
        let programs_ok = |programs: &[Program]| programs.iter().all(|row| name_ok(&row.name));

        match self {
            Self::Now { app, sessions, .. } => {
                programs_ok(&app.programs)
                    && sessions.iter().all(|session| {
                        id_ok(&session.id)
                            && session.agent_name.as_deref().is_none_or(name_ok)
                            && programs_ok(&session.programs)
                    })
            }
            Self::Past { period, slow, .. } => {
                *period != UsageView::Now
                    && slow.iter().all(|time| {
                        time.session_id.as_deref().is_none_or(id_ok)
                            && time.worst.sessions.iter().all(|session| id_ok(&session.id))
                            && time.worst.programs.iter().all(|row| {
                                name_ok(&row.name) && row.session_id.as_deref().is_none_or(id_ok)
                            })
                    })
            }
            Self::Stop { .. } => true,
        }
    }
}

/// Checks the document the desktop wants signed for `tool` and returns it as the core will sign it. `Err` is a short phrase, never the document.
pub fn output(tool: &str, body: &str) -> Result<String, String> {
    const REFUSED: &str = "that answer is not one the computer signs";

    if body.len() > OUTPUT_MAX_BYTES {
        return Err(REFUSED.to_owned());
    }

    let document: Document = serde_json::from_str(body).map_err(|_| REFUSED.to_owned())?;
    let is_of_a_stop = matches!(document, Document::Stop { .. });

    if is_of_a_stop != (tool == "acp_usage_stop") || !document.shape_ok() {
        return Err(REFUSED.to_owned());
    }

    serde_json::to_string(&document).map_err(|_| REFUSED.to_owned())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// What the desktop writes and a page reads: pinned there by the same file (`device/usage/remote.test.ts`, `client-runtime/device-usage.test.ts`).
    fn answers() -> Value {
        serde_json::from_str(include_str!("../tests/common/usage_answers.json")).unwrap()
    }

    fn now() -> Value {
        answers()["now"].clone()
    }

    fn past() -> Value {
        answers()["past"].clone()
    }

    fn signed(document: &Value) -> Result<String, String> {
        output("acp_usage_read", &document.to_string())
    }

    /// `document` with `value` at `pointer`.
    fn with(mut document: Value, pointer: &str, value: Value) -> Value {
        *document.pointer_mut(pointer).unwrap() = value;

        document
    }

    #[test]
    fn signs_what_the_desktop_answers() {
        for document in [now(), past()] {
            let text = signed(&document).unwrap();

            assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), document);
        }

        for outcome in ["ended", "gone", "refused", "running"] {
            let body = json!({ "kind": "stop", "outcome": outcome }).to_string();

            assert_eq!(output("acp_usage_stop", &body).unwrap(), body);
        }
    }

    #[test]
    fn no_path_and_no_field_of_its_own_can_ride_along() {
        for name in [
            "/Users/someone/project/run",
            "C:\\Users\\someone\\run.exe",
            "run\nPASSWORD=1",
            &"x".repeat(NAME_MAX + 1),
        ] {
            assert!(signed(&with(now(), "/sessions/0/programs/0/name", json!(name))).is_err());
            assert!(signed(&with(now(), "/app/programs/0/name", json!(name))).is_err());
            assert!(signed(&with(now(), "/sessions/0/agentName", json!(name))).is_err());
            assert!(signed(&with(past(), "/slow/0/worst/programs/0/name", json!(name))).is_err());
        }

        for pointer in [
            "",
            "/app",
            "/app/programs/0",
            "/computer",
            "/sessions/0",
            "/sessions/0/programs/0",
        ] {
            let mut document = now();

            document.pointer_mut(pointer).unwrap()["command"] = json!("node run --token abc");
            assert!(signed(&document).is_err(), "{pointer}");
        }

        for pointer in [
            "",
            "/bars/0",
            "/slow/0",
            "/slow/0/worst",
            "/slow/0/worst/app",
            "/slow/0/worst/programs/0",
        ] {
            let mut document = past();

            document.pointer_mut(pointer).unwrap()["command"] = json!("node run --token abc");
            assert!(signed(&document).is_err(), "{pointer}");
        }
    }

    #[test]
    fn an_answer_is_of_its_own_call_and_no_longer_than_the_backend_keeps() {
        let stop = json!({ "kind": "stop", "outcome": "ended" }).to_string();

        assert!(output("acp_usage_read", &stop).is_err());
        assert!(output("acp_usage_stop", &now().to_string()).is_err());
        assert!(signed(&with(past(), "/period", json!("now"))).is_err());

        let bars: Vec<Value> = (0..4000)
            .map(|at| json!({ "from": at, "to": at + 1 }))
            .collect();

        assert!(signed(&with(past(), "/bars", json!(bars))).is_err());
    }
}
