//! What a signed `acp_auth_*` call may ask for, and the one bounded document the computer signs back for it.
//!
//! These calls let the person's other devices (the web, the phone) see whether a coding agent on this computer is signed in, start a
//! sign-in whose method the agent itself says sends a link, cancel it and sign the agent out. The computer's own switch (set only in the
//! local window, off by default) must be on, and the agent must be one the person approved for a folder here.
//!
//! The call names an agent key, a method id and a short attempt id, never a command, a path or a value: the agent's own launch comes from the
//! core's spawn plan. A method is started remotely only when it is on [`REMOTE_METHOD_IDS`], the methods known to send the person a link
//! to finish on the provider's own page (the desktop holds the same list keyed by the agent's own name, `remote-sign-in.ts`; the two are pinned
//! to `tests/common/remote_sign_in.json`). A method that opens a browser on this computer, or a terminal login, is finished on the computer.
//!
//! The answer is its own closed document ([`output`]): the state, the attempt, an `https` link and the agent's short words beside it (a device
//! flow's code, shown and never read or parsed here), and fixed reason words. No text from the agent's errors, its output or its stored login
//! rides in it. It is never written to the audit log and the backend keeps the link only while the attempt waits.

use serde::{Deserialize, Serialize};

/// The method ids a remote start may name. Pinned to the desktop's table by `tests/common/remote_sign_in.json`.
pub const REMOTE_METHOD_IDS: [&str; 1] = ["chat-gpt-device-code"];

/// Why a call is refused before anything is done: the person's switch is off, or the agent is not one they approved here. The backend
/// and the web match these words.
pub const SWITCH_OFF: &str = "sign_in_off";
pub const NOT_APPROVED: &str = "agent_not_approved";
pub const NOT_REMOTE: &str = "method_not_remote";
pub const NO_THREAD_FOR_SIGN_IN: &str = "a sign-in call belongs to no chat";

/// The longest the agent's own words beside a link may be, in bytes (`MAX_MESSAGE_BYTES` in `sign-in-link.ts`).
pub const MESSAGE_MAX_BYTES: usize = 300;
/// The longest address a link may have.
pub const LINK_MAX_BYTES: usize = 2048;
const METHODS_MAX: usize = 8;
const NAME_MAX_CHARS: usize = 80;
const ID_MAX: usize = 128;
const REVISION_MAX: u32 = 1_000_000;
/// The whole signed document, in bytes.
pub const DOCUMENT_MAX_BYTES: usize = 8 * 1024;

/// The words a failed or ended attempt gives as its reason: fixed, so no text of the agent's own travels.
pub const REASONS: [&str; 7] = [
    "agent_error",
    "cancelled",
    "link_refused",
    "no_link",
    "not_remote",
    "not_signed_in",
    "timed_out",
];

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AccountState {
    SignedIn,
    SignedOut,
    Unknown,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptState {
    Cancelled,
    Failed,
    SignedIn,
    Starting,
    Waiting,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MethodKind {
    Agent,
    Terminal,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Method {
    id: String,
    kind: MethodKind,
    name: String,
    /// The method is on the allowlist, so a remote start may name it.
    remote: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind",
    deny_unknown_fields
)]
enum Document {
    /// What the agent says about its account, and how it can sign in.
    Status {
        can_sign_out: bool,
        methods: Vec<Method>,
        state: AccountState,
    },
    /// One sign-in attempt as it stands.
    Attempt {
        attempt_id: String,
        /// The link the person opens, only while the attempt waits.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        link: Option<String>,
        /// The agent's own words beside the link, only while the attempt waits. Relayed as they are, never read here.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
        method_name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        revision: u32,
        state: AttemptState,
    },
}

/// Whether `id` may be named by a remote start.
pub fn is_remote_method(id: &str) -> bool {
    REMOTE_METHOD_IDS.contains(&id)
}

/// An id the desktop or the backend minted, or an agent's own method id: bounded, printable, no space.
pub fn id_ok(id: &str) -> bool {
    (1..=ID_MAX).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_graphic())
}

/// An agent key as the core makes them.
pub fn agent_key_ok(key: &str) -> bool {
    (1..=40).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn text_ok(text: &str, max_chars: usize) -> bool {
    !text.is_empty() && text.chars().count() <= max_chars && !text.chars().any(char::is_control)
}

/// A plain `https` address: no user name, no password, no space or control character, and a host with a dot.
fn link_ok(link: &str) -> bool {
    let Some(rest) = link.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");

    link.len() <= LINK_MAX_BYTES
        && !link.chars().any(|c| c.is_control() || c.is_whitespace())
        && !authority.contains('@')
        && !authority.contains(':')
        && authority.contains('.')
        && !authority.starts_with('.')
        && !authority.ends_with('.')
}

fn message_ok(message: &str) -> bool {
    message.len() <= MESSAGE_MAX_BYTES && !message.chars().any(char::is_control)
}

fn method_ok(method: &Method) -> bool {
    id_ok(&method.id)
        && text_ok(&method.name, NAME_MAX_CHARS)
        // A method is marked for a remote start only when the core's own table allows its id: the desktop may mark fewer (its table is
        // also keyed by the agent), never more.
        && (!method.remote || (method.kind == MethodKind::Agent && is_remote_method(&method.id)))
}

/// Checks the document the desktop wants signed and returns it as the core will sign it (re-serialised, so nothing the check did not look at
/// can ride along). `Err` is a short phrase, never the document.
pub fn output(body: &str) -> Result<String, String> {
    const REFUSED: &str = "that sign-in result is not one the computer signs";

    if body.len() > DOCUMENT_MAX_BYTES {
        return Err(REFUSED.to_owned());
    }

    let parsed: Document = serde_json::from_str(body).map_err(|_| REFUSED.to_owned())?;
    let shape_ok = match &parsed {
        Document::Status { methods, .. } => {
            methods.len() <= METHODS_MAX
                && methods.iter().all(method_ok)
                && methods
                    .iter()
                    .enumerate()
                    .all(|(index, method)| methods[..index].iter().all(|seen| seen.id != method.id))
        }
        Document::Attempt {
            attempt_id,
            link,
            message,
            method_name,
            reason,
            revision,
            state,
        } => {
            let waiting = *state == AttemptState::Waiting;

            id_ok(attempt_id)
                && *revision <= REVISION_MAX
                && (method_name.is_empty() || text_ok(method_name, NAME_MAX_CHARS))
                // A link and the words beside it exist only while the attempt waits for the person.
                && link.as_deref().is_none_or(|link| waiting && link_ok(link))
                && message
                    .as_deref()
                    .is_none_or(|message| waiting && link.is_some() && message_ok(message))
                && reason.as_deref().is_none_or(|reason| {
                    matches!(state, AttemptState::Failed | AttemptState::Cancelled)
                        && REASONS.contains(&reason)
                })
        }
    };

    if !shape_ok {
        return Err(REFUSED.to_owned());
    }

    serde_json::to_string(&parsed).map_err(|_| REFUSED.to_owned())
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    fn signed(document: &Value) -> Result<String, String> {
        output(&document.to_string())
    }

    fn waiting() -> Value {
        json!({
            "kind": "attempt", "attemptId": "a1b2", "methodName": "ChatGPT device code", "revision": 2, "state": "waiting",
            "link": "https://auth.example.com/device?x=1", "message": "Enter the code ABCD-EFGH"
        })
    }

    #[test]
    fn a_waiting_attempt_carries_its_link_and_words() {
        let text = signed(&waiting()).unwrap();
        let back: Value = serde_json::from_str(&text).unwrap();

        assert_eq!(back, waiting());
    }

    #[test]
    fn a_link_is_https_without_credentials_a_port_or_a_space() {
        for link in [
            "http://auth.example.com/",
            "https://user@auth.example.com/",
            "https://auth.example.com:8443/",
            "https://localhost/",
            "https://auth.example.com/a b",
            "ftp://auth.example.com/",
            "https://auth.example.com/\u{7}",
        ] {
            let mut document = waiting();
            document["link"] = json!(link);

            assert!(signed(&document).is_err(), "{link}");
        }
    }

    #[test]
    fn the_words_beside_a_link_are_capped_in_bytes_and_have_no_control_character() {
        let mut long = waiting();
        long["message"] = json!("x".repeat(MESSAGE_MAX_BYTES + 1));
        assert!(signed(&long).is_err());

        let mut control = waiting();
        control["message"] = json!("code\u{1b}[31m");
        assert!(signed(&control).is_err());

        let mut exact = waiting();
        exact["message"] = json!("é".repeat(MESSAGE_MAX_BYTES / 2));
        assert!(signed(&exact).is_ok());
    }

    #[test]
    fn a_link_or_words_ride_only_on_a_waiting_attempt() {
        for state in ["starting", "signed_in", "failed", "cancelled"] {
            let mut document = waiting();
            document["state"] = json!(state);

            assert!(signed(&document).is_err(), "{state}");
        }

        let mut words_alone = waiting();
        words_alone.as_object_mut().unwrap().remove("link");
        assert!(signed(&words_alone).is_err());
    }

    #[test]
    fn a_reason_is_one_of_the_fixed_words_and_only_on_an_end() {
        let ended = |state: &str, reason: &str| {
            signed(&json!({
                "kind": "attempt", "attemptId": "a1", "methodName": "", "revision": 1, "state": state, "reason": reason
            }))
        };

        assert!(ended("failed", "timed_out").is_ok());
        assert!(ended("cancelled", "cancelled").is_ok());
        assert!(ended("failed", "the agent said: token abc").is_err());
        assert!(ended("waiting", "timed_out").is_err());
        assert!(ended("signed_in", "cancelled").is_err());
    }

    #[test]
    fn an_unknown_field_cannot_ride_along() {
        let mut document = waiting();
        document["token"] = json!("sk-secret");
        assert!(signed(&document).is_err());

        assert!(signed(&json!({ "kind": "status", "canSignOut": true, "methods": [], "state": "signed_in", "detail": "x" })).is_err());
    }

    #[test]
    fn a_status_lists_methods_and_says_which_a_remote_start_may_name() {
        let status = |remote: bool, kind: &str, id: &str| {
            signed(&json!({
                "kind": "status", "canSignOut": false, "state": "signed_out",
                "methods": [{ "id": id, "kind": kind, "name": "Device code", "remote": remote }]
            }))
        };

        assert!(status(true, "agent", "chat-gpt-device-code").is_ok());
        // The table decides, not the document: an unlisted method is never marked remote, a listed id on a terminal method neither.
        assert!(status(true, "agent", "chat-gpt").is_err());
        assert!(status(true, "terminal", "chat-gpt-device-code").is_err());
        // The desktop's table is also keyed by the agent, so it may mark fewer than the core allows.
        assert!(status(false, "agent", "chat-gpt-device-code").is_ok());
        assert!(status(false, "agent", "chat-gpt").is_ok());
    }

    #[test]
    fn a_status_repeats_no_method_and_lists_at_most_eight() {
        let method = |n: usize| json!({ "id": format!("m{n}"), "kind": "agent", "name": "Method", "remote": false });
        let status = |methods: Vec<Value>| {
            signed(
                &json!({ "kind": "status", "canSignOut": false, "state": "unknown", "methods": methods }),
            )
        };

        assert!(status((0..8).map(method).collect()).is_ok());
        assert!(status((0..9).map(method).collect()).is_err());
        assert!(status(vec![method(1), method(1)]).is_err());
    }

    #[test]
    fn the_remote_methods_are_those_of_the_shared_table() {
        let table: Value =
            serde_json::from_str(include_str!("../tests/common/remote_sign_in.json")).unwrap();
        let mut ids: Vec<&str> = table
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["method"].as_str().unwrap())
            .collect();

        ids.sort_unstable();
        ids.dedup();

        let mut ours = REMOTE_METHOD_IDS.to_vec();

        ours.sort_unstable();

        assert_eq!(ids, ours);
    }

    #[test]
    fn ids_and_keys_are_bounded() {
        assert!(id_ok("chat-gpt-device-code"));
        assert!(!id_ok(""));
        assert!(!id_ok("has space"));
        assert!(!id_ok(&"x".repeat(ID_MAX + 1)));
        assert!(agent_key_ok("codex"));
        assert!(!agent_key_ok("../etc"));
        assert!(!agent_key_ok("Codex"));
    }
}
