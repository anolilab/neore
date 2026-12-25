//! The person's MCP servers in Neore's own agent: the ones the desktop app offers for this session (`apps/desktop/src/acp/connected-servers.ts`).
//!
//! The app names each server in `session/new` as a program to start, `neore-host mcp-bridge`, which is this very program. The
//! agent speaks to the app's server itself instead of starting a second copy of itself. Any other server a client names is
//! left out, as every server was before: the agent starts no program somebody else chose.
//!
//! Which tools there are, what each may do and whether the person is asked is the app's and the backend's to say; the app
//! asks. So a call here asks nothing. In plan mode only a tool its server marks read-only runs.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::locks::Footprint;
use super::provider::ToolSpec;
use super::tools::{Ctx, Tool, Tools};
use crate::mcp_bridge::OwnServer;

/// A session opens within the client's deadline: a server that has not listed its tools by then is left out.
const LIST_DEADLINE: Duration = Duration::from_secs(8);
const CANCEL_POLL: Duration = Duration::from_millis(50);

/// The most tools a session gets from its servers together: providers refuse a longer list, and the agent has its own.
const MAX_TOOLS: usize = 100;
/// The providers' limit on a tool's name.
const MAX_NAME: usize = 64;
const MAX_DESCRIPTION_CHARS: usize = 1024;
/// What one result may carry to the model.
const MAX_RESULT_BYTES: usize = 64 * 1024;

struct Server {
    client: OwnServer,
    next_id: AtomicU64,
}

impl Server {
    /// One request, on a thread of its own so that a cancel is heard while the person is asked. A cancelled one is taken back.
    fn request(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        stop: impl Fn() -> bool,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let message = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let (tx, rx) = mpsc::channel();
        let server = Arc::clone(self);

        thread::spawn(move || {
            crate::thread_hardening::this_thread();
            let _ = tx.send(server.client.request(&message));
        });

        loop {
            match rx.recv_timeout(CANCEL_POLL) {
                Ok(answer) => return answer,
                Err(mpsc::RecvTimeoutError::Timeout) if !stop() => {}
                Err(_) => {
                    self.client.notify(&json!({
                        "jsonrpc": "2.0",
                        "method": "notifications/cancelled",
                        "params": { "requestId": id },
                    }));

                    return Err("the call was cancelled".into());
                }
            }
        }
    }
}

struct ConnectedTool {
    description: String,
    /// The name the model calls it by.
    name: String,
    /// The name its server knows it by.
    own_name: String,
    read_only: bool,
    schema: Value,
    server: Arc<Server>,
    server_name: String,
}

impl Tool for ConnectedTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: self.name.clone(),
            description: self.description.clone(),
            schema: self.schema.clone(),
        }
    }

    fn kind(&self) -> &'static str {
        if self.read_only {
            "fetch"
        } else {
            "other"
        }
    }

    fn title(&self, _input: &Value) -> String {
        format!("{}: {}", self.server_name, self.own_name)
    }

    fn needs_permission(&self, _ctx: &Ctx, _input: &Value) -> bool {
        false
    }

    fn footprint(&self, _ctx: &Ctx, _input: &Value) -> Footprint {
        // It touches no file here. One that changes something stays in the order it was written.
        if self.read_only {
            Footprint::Free
        } else {
            Footprint::Exclusive
        }
    }

    fn run(&self, ctx: &Ctx, input: Value, cancel: &AtomicBool) -> Result<String, String> {
        if ctx.read_only && !self.read_only {
            return Err("plan mode: this tool can change something, so it was not called".into());
        }

        let answer = self.server.request(
            "tools/call",
            json!({ "name": self.own_name, "arguments": input }),
            || cancel.load(Ordering::SeqCst),
        )?;
        let text = text_of(&answer);

        if answer.get("isError").and_then(Value::as_bool) == Some(true) {
            Err(text)
        } else {
            Ok(text)
        }
    }
}

/// The text of a result: its text parts, or its structured content when it has none. What is not text is named, not sent.
fn text_of(answer: &Value) -> String {
    let parts: Vec<String> = answer
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|part| match part.get("text").and_then(Value::as_str) {
            Some(text) => text.to_owned(),
            None => format!(
                "[{} left out]",
                part.get("type").and_then(Value::as_str).unwrap_or("a part")
            ),
        })
        .collect();
    let mut text = match (parts.is_empty(), answer.get("structuredContent")) {
        (true, Some(structured)) => structured.to_string(),
        _ => parts.join("\n"),
    };

    if text.len() > MAX_RESULT_BYTES {
        let mut end = MAX_RESULT_BYTES;

        while !text.is_char_boundary(end) {
            end -= 1;
        }

        let left = text.len() - end;

        text.truncate(end);
        text.push_str(&format!(
            "\n[{left} more bytes left out: ask for less at once]"
        ));
    }

    text
}

/// `<server>__<tool>`, in the characters every provider takes, cut to their limit and unlike any name in `taken`.
fn model_name(server: &str, tool: &str, taken: &HashSet<String>) -> String {
    let plain: String = format!("{server}__{tool}")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(MAX_NAME)
        .collect();
    let mut name = plain.clone();
    let mut suffix = 2;

    while taken.contains(&name.to_ascii_lowercase()) {
        let end = format!("_{suffix}");

        name = plain.chars().take(MAX_NAME - end.len()).collect::<String>() + &end;
        suffix += 1;
    }

    name
}

/// The entry of `mcpServers` the desktop app makes: this program as the bridge, with the app's address and headers file.
fn own_server(entry: &Value, program: Option<&Path>) -> Option<(String, OwnServer)> {
    let text = |key: &str| entry.get(key).and_then(Value::as_str);
    let command = PathBuf::from(text("command")?).canonicalize().ok()?;

    if entry.get("args") != Some(&json!(["mcp-bridge"])) || program != Some(command.as_path()) {
        return None;
    }

    let variable = |name: &str| {
        entry
            .get("env")?
            .as_array()?
            .iter()
            .find(|pair| pair.get("name").and_then(Value::as_str) == Some(name))?
            .get("value")?
            .as_str()
    };
    let client = OwnServer::open(
        variable(crate::mcp_bridge::URL_VAR)?,
        variable(crate::mcp_bridge::HEADERS_FILE_VAR)?,
    )
    .map_err(|reason| eprintln!("neore-host agent: a server was left out: {reason}"))
    .ok()?;

    Some((text("name")?.to_owned(), client))
}

/// The tools of the servers `session/new` or `session/load` named, beside the agent's own (`own`), which keep their names.
pub fn tools_of(params: &Value, own: &Tools) -> Tools {
    let program = std::env::current_exe()
        .and_then(|path| path.canonicalize())
        .ok();
    let servers: Vec<(String, Arc<Server>)> = params
        .get("mcpServers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| own_server(entry, program.as_deref()))
        .map(|(name, client)| {
            let next_id = AtomicU64::new(1);

            (name, Arc::new(Server { client, next_id }))
        })
        .collect();
    let deadline = Instant::now() + LIST_DEADLINE;
    let listings: Vec<_> = servers
        .into_iter()
        .map(|(name, server)| {
            let asked = Arc::clone(&server);
            let listing = thread::spawn(move || {
                crate::thread_hardening::this_thread();
                asked.request("tools/list", json!({}), || Instant::now() >= deadline)
            });

            (name, server, listing)
        })
        .collect();
    let mut taken: HashSet<String> = own
        .iter()
        .map(|tool| tool.spec().name.to_ascii_lowercase())
        .collect();
    let mut tools: Tools = Vec::new();

    for (server_name, server, listing) in listings {
        let Ok(Ok(listed)) = listing.join() else {
            eprintln!("neore-host agent: {server_name} gave no list of tools");
            continue;
        };

        for tool in listed
            .get("tools")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let (Some(own_name), Some(schema)) = (
                tool.get("name").and_then(Value::as_str),
                tool.get("inputSchema").filter(|schema| schema.is_object()),
            ) else {
                continue;
            };

            if tools.len() == MAX_TOOLS {
                eprintln!(
                    "neore-host agent: only the first {MAX_TOOLS} tools of the servers are used"
                );

                return tools;
            }

            let name = model_name(&server_name, own_name, &taken);

            taken.insert(name.to_ascii_lowercase());
            tools.push(Arc::new(ConnectedTool {
                description: tool
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .chars()
                    .take(MAX_DESCRIPTION_CHARS)
                    .collect(),
                name,
                own_name: own_name.to_owned(),
                read_only: tool.pointer("/annotations/readOnlyHint") == Some(&json!(true)),
                schema: schema.clone(),
                server: Arc::clone(&server),
                server_name: server_name.clone(),
            }));
        }
    }

    tools
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_fits_every_provider_and_is_never_taken_twice() {
        let mut taken = HashSet::from(["neore-wiki__find".to_owned()]);
        let long = "a".repeat(80);

        assert_eq!(
            model_name("neore-wiki", "Find", &taken),
            "neore-wiki__Find_2"
        );
        assert_eq!(
            model_name("neore-wiki", "get.page/v2", &taken),
            "neore-wiki__get_page_v2"
        );

        let first = model_name("s", &long, &taken);

        taken.insert(first.clone());

        let second = model_name("s", &long, &taken);

        assert_eq!((first.len(), second.len()), (MAX_NAME, MAX_NAME));
        assert_ne!(first, second);
    }

    #[test]
    fn a_result_is_its_text_and_names_what_it_leaves_out() {
        assert_eq!(
            text_of(
                &json!({ "content": [{ "type": "text", "text": "a" }, { "type": "image", "data": "x" }] })
            ),
            "a\n[image left out]"
        );
        assert_eq!(
            text_of(&json!({ "content": [], "structuredContent": { "n": 1 } })),
            r#"{"n":1}"#
        );

        let cut = text_of(
            &json!({ "content": [{ "type": "text", "text": "é".repeat(MAX_RESULT_BYTES) }] }),
        );

        assert!(cut.len() < MAX_RESULT_BYTES + 100 && cut.ends_with("ask for less at once]"));
    }
}
