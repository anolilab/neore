//! What a permission request asks for, read from the exact shapes each agent was recorded to send
//! (`tests/common/permission_requests.json`; Neore's own agent: `tests/agent_permission_requests.rs`).
//!
//! A shape is exact: every field that was there must be there with its type, and one that was not there makes the request [`Asked::Unknown`]. Titles are for
//! people and never read. A tool is known by its name and its kind together, so a server's tool that calls itself `Write` is not Claude Code's.

use serde_json::{Map, Value};

/// Whose request it is: by the name the agent gave in its handshake, and for Neore's own by how it was started.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Agent {
    ClaudeCode,
    Codex,
    Neore,
    /// Nothing it asks is read.
    Other,
}

impl Agent {
    /// `is_first_party` is the core's word for the program it started ([`crate::agent_policy::first_party`]). An agent that only calls itself ours is not.
    pub fn of(name: &str, is_first_party: bool) -> Agent {
        match name {
            _ if is_first_party => Agent::Neore,
            "@agentclientprotocol/claude-agent-acp" => Agent::ClaudeCode,
            "@agentclientprotocol/codex-acp" => Agent::Codex,
            _ => Agent::Other,
        }
    }
}

/// A tool of the app's own server for agents that only reads the pull request linked to the chat. The backend decides which one that is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OwnTool {
    ReadFailingChecks,
    ReadPullRequest,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Asked {
    /// To make this file or change its text, and nothing else: no rename, no delete. The path is the request's, unjudged; Neore's own agent may write one
    /// from the session's folder.
    Change(String),
    /// To run this command.
    Command(String),
    PullRequestRead,
    Unknown,
}

pub fn read(agent: Agent, params: &Value, own_tool: Option<OwnTool>) -> Asked {
    if own_tool.is_some() {
        return Asked::PullRequestRead;
    }

    fields(params, &["options", "sessionId", "toolCall"], &[])
        .and_then(|params| match agent {
            Agent::ClaudeCode => claude_code(&params["toolCall"]),
            Agent::Codex => codex(&params["toolCall"]),
            Agent::Neore => neore(&params["toolCall"]),
            Agent::Other => None,
        })
        .unwrap_or(Asked::Unknown)
}

/// `Write`, `Edit` and `Bash`. `NotebookEdit`, and whatever a later version adds, is unknown.
fn claude_code(call: &Value) -> Option<Asked> {
    let call = fields(
        call,
        &[
            "content",
            "kind",
            "name",
            "rawInput",
            "status",
            "title",
            "toolCallId",
        ],
        &["_meta", "locations"],
    )?;
    let name = text(call, "name")?;

    is_text(call, &["title", "toolCallId"])?;

    if text(call, "status")? != "pending" {
        return None;
    }

    // A sub-agent's request says which call started it. A server's tool says which server: not one of these.
    if let Some(meta) = call.get("_meta") {
        let meta = fields(meta, &["claudeCode"], &[])?;
        let own = fields(&meta["claudeCode"], &["toolName"], &["parentToolUseId"])?;

        if text(own, "toolName")? != name || own.values().any(|value| !value.is_string()) {
            return None;
        }
    }

    let input = &call["rawInput"];
    let (path, new_text) = match (name, text(call, "kind")?) {
        ("Bash", "execute") => {
            let input = fields(input, &["command"], &["description", "timeout"])?;

            return Some(Asked::Command(text(input, "command")?.to_owned()));
        }
        ("Edit", "edit") => {
            let input = fields(
                input,
                &["file_path", "new_string", "old_string", "replace_all"],
                &[],
            )?;

            is_text(input, &["old_string"])?;
            input["replace_all"].as_bool()?;

            (text(input, "file_path")?, text(input, "new_string")?)
        }
        ("Write", "edit") => {
            let input = fields(input, &["content", "file_path"], &[])?;

            (text(input, "file_path")?, text(input, "content")?)
        }
        _ => return None,
    };

    // A path through a link has a second place here: where it leads.
    if only_place(call)? != path || only_diff(call)? != (path, new_text) {
        return None;
    }

    Some(Asked::Change(path.to_owned()))
}

/// A command. A change of files is unknown: the request names the files and not what becomes of them, so a delete looks like an edit.
fn codex(call: &Value) -> Option<Asked> {
    let call = fields(
        call,
        &["kind", "rawInput", "status", "title", "toolCallId"],
        &[],
    )?;

    is_text(call, &["title", "toolCallId"])?;

    if text(call, "kind")? != "execute" || text(call, "status")? != "pending" {
        return None;
    }

    // A request for the network or for more rights has the command too, and more beside it.
    let input = fields(&call["rawInput"], &["command", "cwd"], &[])?;

    is_text(input, &["cwd"])?;

    Some(Asked::Command(text(input, "command")?.to_owned()))
}

/// `write_file`, `edit_file` and `bash`. A file tool sends the path as the model wrote it, from the session's folder. A patch, a background process and the read
/// of a secret file are unknown.
fn neore(call: &Value) -> Option<Asked> {
    let call = fields(
        call,
        &["kind", "rawInput", "status", "title", "toolCallId"],
        &[],
    )?;

    is_text(call, &["title", "toolCallId"])?;

    if text(call, "status")? != "pending" {
        return None;
    }

    let input = &call["rawInput"];

    match text(call, "kind")? {
        "execute" => {
            let input = fields(input, &["command"], &["timeout"])?;

            if input.get("timeout").is_some_and(|value| !value.is_u64()) {
                return None;
            }

            Some(Asked::Command(text(input, "command")?.to_owned()))
        }
        "edit" => {
            let write = fields(input, &["content", "path"], &[]);
            let edit = || {
                fields(
                    input,
                    &["new_string", "old_string", "path"],
                    &["replace_all"],
                )
            };
            let input = write.or_else(edit)?;

            if input.iter().any(|(name, value)| {
                !(value.is_string() || name == "replace_all" && value.is_boolean())
            }) {
                return None;
            }

            Some(Asked::Change(text(input, "path")?.to_owned()))
        }
        _ => None,
    }
}

/// The fields of an object that has all of `required` and nothing that is not named here.
fn fields<'a>(
    value: &'a Value,
    required: &[&str],
    optional: &[&str],
) -> Option<&'a Map<String, Value>> {
    value.as_object().filter(|object| {
        required.iter().all(|name| object.contains_key(*name))
            && object
                .keys()
                .all(|name| required.contains(&name.as_str()) || optional.contains(&name.as_str()))
    })
}

fn text<'a>(object: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    object.get(name)?.as_str()
}

fn is_text(object: &Map<String, Value>, names: &[&str]) -> Option<()> {
    names
        .iter()
        .all(|name| text(object, name).is_some())
        .then_some(())
}

fn only(list: Option<&Value>) -> Option<&Value> {
    match list?.as_array()?.as_slice() {
        [one] => Some(one),
        _ => None,
    }
}

/// The path of the one place the call names.
fn only_place(call: &Map<String, Value>) -> Option<&str> {
    text(
        fields(only(call.get("locations"))?, &["path"], &[])?,
        "path",
    )
}

/// The path and the new text of the one change the call shows.
fn only_diff(call: &Map<String, Value>) -> Option<(&str, &str)> {
    let diff = fields(
        only(call.get("content"))?,
        &["newText", "oldText", "path", "type"],
        &[],
    )?;
    let is_diff =
        text(diff, "type")? == "diff" && (diff["oldText"].is_string() || diff["oldText"].is_null());

    is_diff.then_some((text(diff, "path")?, text(diff, "newText")?))
}
