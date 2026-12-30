//! Which permission requests of a coding agent three fixed rules may answer, and which wait for the person.
//!
//! **Nothing calls this yet.** It holds no setting, reads none and answers nobody: [`decide`] is a function of what it is given. The person's word
//! stays the only answer an agent gets (`acp_permission.rs`).
//!
//! A request only describes what an agent is about to do; the agent then does it itself. So a rule never reads a command and judges it. What each may allow:
//!
//! - **Change files** ([`Rules::change_files`]): one of the agent's own file tools, in the exact shape recorded from it (`reader.rs`), on a plain path in the
//!   session's worktree that nothing runs or reads by itself later (`place.rs`, `kept.rs`).
//! - **Run commands** ([`Rules::run_commands`]): any command, and only of Neore's own agent when it was started so that the sandbox is the limit and not
//!   the text ([`Place::with_commands_of`]). Claude Code and Codex run a command themselves, outside every sandbox of ours, so theirs always wait.
//! - **Read the pull request** ([`Rules::read_pull_request`]): a call the app itself asks about, named by the app and never by the agent ([`OwnTool`]).
//!
//! Every doubt is "ask": an unknown field, a cut detail, another list of options. A new version of an agent that says something more waits until somebody has
//! read what it says.
//!
//! **What this does not promise.** The file is judged now and written by the agent a moment later; whoever can put a link there meanwhile already runs
//! programs in the folder. And a sandboxed command may write any file of the worktree, those of `kept.rs` too: whoever allows commands has to look for
//! them afterwards ([`is_kept_out`]).

use serde_json::{json, Value};

use crate::acp_permission::{ALLOW_ONCE, REJECT_ONCE};
use crate::unseen::{self, TextKind};

mod ignored;
mod kept;
mod place;
mod reader;
mod targets;

pub use self::kept::{is_kept_out, runs_later};
pub use self::place::{GitSettings, Place};
pub use self::reader::{read, Agent, Asked, OwnTool};

/// An option as it is offered: its id, its kind and its name.
type Offered = (&'static str, &'static str, &'static str);

/// What Claude Code offers for an ordinary change of a file in its folder. **Any other list says that a person has to look.** The adapter does not pass on why: for a
/// file the person's own `permissions.ask` rule names, or one its auto mode could not check, it leaves the second option out or puts the reject first
/// (`permissions/options.js`: `matchedAskRule`, `suppressAlwaysAllowRule`, `defaultToNo`).
const CLAUDE_CODE_OPTIONS: &[Offered] = &[
    ("allow-once", ALLOW_ONCE, "Yes"),
    (
        "allow-with-updates",
        "allow_always",
        "Yes, allow all edits during this session",
    ),
    ("reject", REJECT_ONCE, "No"),
];

/// What Neore's own agent offers for every request (`agent/acp/exec.rs`), and the app for a call of its own tools (`session.ts#askServerCall`).
const NEORE_OPTIONS: &[Offered] = &[
    ("allow", ALLOW_ONCE, "Allow once"),
    ("reject", REJECT_ONCE, "Reject"),
];

/// What the person allowed in advance. All off by default.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rules {
    pub change_files: bool,
    pub read_pull_request: bool,
    pub run_commands: bool,
}

/// One request as it came.
#[derive(Clone, Copy, Debug)]
pub struct Request<'a> {
    pub agent: Agent,
    /// Everything the agent sent is in `params`: nothing was cut, and nothing filled in from what it said earlier.
    pub is_whole: bool,
    /// Set by the app for a call of its own tools, never from anything in `params`.
    pub own_tool: Option<OwnTool>,
    /// The parameters of `session/request_permission`, unread and unmasked.
    pub params: &'a Value,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    /// A rule answers with this option of the agent's own, for this one time.
    Allow {
        option_id: String,
        /// The file it changes when something runs that later without asking (a package's scripts, a build file, a test), by its place in the worktree: the
        /// person is told of it.
        runs_later: Option<String>,
    },
    Ask(Why),
}

/// Why a request waits for the person. For a log and for tests; none of it quotes the request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Why {
    /// A part of the request is missing.
    Cut,
    /// Git runs a program its configuration names, whatever the file.
    GitPrograms,
    /// It holds a character nobody sees.
    HiddenText,
    /// The file is one that runs, or tells an agent or an editor what to do, by itself, or holds a key.
    KeptOut,
    /// A part of the path is a link.
    Link,
    /// Not an ordinary file: a folder, a device.
    NotAFile,
    /// The file has a second name.
    OtherNames,
    /// The options are not those of an ordinary request.
    Options,
    /// The path leads out of the worktree, or the worktree is not what it was.
    Outside,
    /// The command would run outside our sandbox.
    OutsideSandbox,
    /// The rule for it is off.
    RuleOff,
    /// The path is written in a way that may name another file.
    Spelling,
    /// The request is not one that was recorded from this agent.
    Unknown,
    /// The disk, or what git ignores, could not be read for certain.
    Unreadable,
    /// The person would not see the change: git ignores the file, shows no change of it, or it lies in a repository of its own.
    Unseen,
}

/// Whether a rule answers the request, and with what.
pub fn decide(rules: Rules, request: &Request<'_>, place: &Place) -> Decision {
    judge(rules, request, place).unwrap_or_else(Decision::Ask)
}

fn judge(rules: Rules, request: &Request<'_>, place: &Place) -> Result<Decision, Why> {
    if !request.is_whole {
        return Err(Why::Cut);
    }

    // The app asks about a call of its own tools itself: nothing in the request says so.
    let asked = match request.own_tool {
        Some(_) => None,
        None => Some(read(request.agent, request.params).ok_or(Why::Unknown)?),
    };
    let is_on = match asked {
        None => rules.read_pull_request,
        Some(Asked::Change(_)) => rules.change_files,
        Some(Asked::Command(_)) => rules.run_commands,
    };

    if !is_on {
        return Err(Why::RuleOff);
    }

    if hides_text(request.params, TextKind::Prose) {
        return Err(Why::HiddenText);
    }

    let runs_later = match &asked {
        None => None,
        Some(Asked::Change(path)) => {
            let relative = place.judge(path, request.agent == Agent::Neore)?;

            Some(relative).filter(|relative| runs_later(relative))
        }
        Some(Asked::Command(_)) => {
            if request.agent != Agent::Neore || !place.confines_commands() {
                return Err(Why::OutsideSandbox);
            }

            None
        }
    };
    let ordinary = match request.agent {
        _ if asked.is_none() => NEORE_OPTIONS,
        Agent::ClaudeCode => CLAUDE_CODE_OPTIONS,
        Agent::Neore => NEORE_OPTIONS,
        Agent::Codex | Agent::Other => return Err(Why::Unknown),
    };

    if !offers(&request.params["options"], ordinary) {
        return Err(Why::Options);
    }

    Ok(Decision::Allow {
        option_id: ordinary[0].0.to_owned(),
        runs_later,
    })
}

/// Whether the options are exactly these, in this order, and say nothing more.
fn offers(options: &Value, ordinary: &[Offered]) -> bool {
    options.as_array().is_some_and(|options| {
        options.len() == ordinary.len()
            && options
                .iter()
                .zip(ordinary)
                .all(|(option, (id, kind, name))| {
                    *option == json!({ "kind": kind, "name": name, "optionId": id })
                })
    })
}

/// Whether any text of the request holds a character that nothing explains, each text read as what it is (as `acp_permission.rs` does): a command, a file's
/// text, or words.
fn hides_text(value: &Value, kind: TextKind) -> bool {
    match value {
        Value::Array(items) => items.iter().any(|item| hides_text(item, kind)),
        Value::Object(fields) => fields.iter().any(|(name, field)| {
            let kind = match name.as_str() {
                "command" => TextKind::Command,
                "content" | "newText" | "new_string" | "oldText" | "old_string"
                    if field.is_string() =>
                {
                    TextKind::File
                }
                _ => kind,
            };

            hides_text(field, kind)
        }),
        Value::String(text) => unseen::spell(text, kind).alarm,
        _ => false,
    }
}

#[cfg(test)]
mod tests;
