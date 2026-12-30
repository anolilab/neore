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
//! Every doubt is "ask": an unknown field, a cut detail, a second allow option. A new version of an agent that says something more waits until somebody has
//! read what it says.
//!
//! **What this does not promise.** The file is judged now and written by the agent a moment later; whoever can put a link there meanwhile already runs
//! programs in the folder. And a sandboxed command may write any file of the worktree, those of `kept.rs` too: whoever allows commands has to look for
//! them afterwards ([`is_kept_out`]).

use serde_json::Value;

use crate::acp_options::answerable;
use crate::acp_permission::{OfferedOption, ALLOW_ONCE};
use crate::unseen::{self, TextKind};

mod kept;
mod place;
mod reader;

pub use self::kept::{is_kept_out, runs_later};
pub use self::place::Place;
pub use self::reader::{read, Agent, Asked, OwnTool};

/// More options than a request is answered with (`acp_permission.rs`).
const MAX_OPTIONS: usize = 16;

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
        /// The files it changes that something runs later without asking (a package's scripts, a build file, a test), by their place in the worktree: the person
        /// is told of them.
        runs_later: Vec<String>,
    },
    Ask(Why),
}

/// Why a request waits for the person. For a log and for tests; none of it quotes the request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Why {
    /// A part of the request is missing.
    Cut,
    /// It holds a character nobody sees.
    HiddenText,
    /// The file is one that runs, or tells an agent or an editor what to do, by itself.
    KeptOut,
    /// A part of the path is a link.
    Link,
    /// Not an ordinary file: a folder, a device.
    NotAFile,
    /// The file has a second name.
    OtherNames,
    /// The agent does not offer exactly one way to say "this time".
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
    /// The disk could not be read.
    Unreadable,
}

/// Whether a rule answers the request, and with what.
pub fn decide(rules: Rules, request: &Request<'_>, place: &Place) -> Decision {
    judge(rules, request, place).unwrap_or_else(Decision::Ask)
}

fn judge(rules: Rules, request: &Request<'_>, place: &Place) -> Result<Decision, Why> {
    if !request.is_whole {
        return Err(Why::Cut);
    }

    let asked = read(request.agent, request.params, request.own_tool);
    let is_on = match &asked {
        Asked::Change(_) => rules.change_files,
        Asked::Command(_) => rules.run_commands,
        Asked::PullRequestRead => rules.read_pull_request,
        Asked::Unknown => return Err(Why::Unknown),
    };

    if !is_on {
        return Err(Why::RuleOff);
    }

    if hides_text(request.params) {
        return Err(Why::HiddenText);
    }

    let option_id = allow_once(&request.params["options"]).ok_or(Why::Options)?;
    let runs_later = match asked {
        Asked::Change(path) => {
            let relative = place.judge(&path, request.agent == Agent::Neore)?;

            Some(relative).filter(|relative| runs_later(relative))
        }
        Asked::Command(_) => {
            if request.agent != Agent::Neore || !place.confines_commands() {
                return Err(Why::OutsideSandbox);
            }

            None
        }
        Asked::PullRequestRead => None,
        Asked::Unknown => return Err(Why::Unknown),
    };

    Ok(Decision::Allow {
        option_id,
        runs_later: runs_later.into_iter().collect(),
    })
}

/// The one option that allows this once. None when there are two, when an id is used twice or when it ends the agent's checks.
fn allow_once(options: &Value) -> Option<String> {
    let offered: Vec<OfferedOption> = serde_json::from_value(options.clone()).ok()?;

    if offered.len() > MAX_OPTIONS
        || offered
            .iter()
            .filter(|option| option.kind == ALLOW_ONCE)
            .count()
            != 1
    {
        return None;
    }

    answerable(offered, false)
        .into_iter()
        .find(|option| option.kind == ALLOW_ONCE)
        .map(|option| option.option_id)
}

/// Whether any text of the request, a file's new text included, holds a character that nothing explains.
fn hides_text(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(hides_text),
        Value::Object(fields) => fields.values().any(hides_text),
        Value::String(text) => unseen::spell(text, TextKind::File).alarm,
        _ => false,
    }
}

#[cfg(test)]
mod tests;
