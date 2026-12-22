//! A server starts Neore's own agent: the real `neore-host --stdio`, built with the agent, asked to run the sentinel command.
//! The host resolves the name to its own binary, builds the launch policy itself and moves the person's keys onto the
//! agent's standard input, so with this build (no `keychain`, as on a server) the secret rule and `first_party` are the ones
//! it calls.
//!
//! `cargo test --no-default-features --features agent --test agent_host_stdio`
#![cfg(all(feature = "agent", unix))]

#[path = "common/host.rs"]
mod host;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;

use std::path::Path;

use device_core::frame::{write_frame, CHUNK_TAG};
use device_core::test_dir::TestDir;
use host::Host;
use model_mock::{a_text, a_tool, tool_text, Mock};
use serde_json::{json, Value};

/// A key that is obviously fake.
const KEY: &str = "sk-test-planted";

/// ACP spoken to the agent started by request 1: lines in as chunk frames, lines out from the chunks of its standard output.
struct Acp {
    host: Host,
    next: u64,
    out: Vec<u8>,
    err: Vec<u8>,
    /// The host's answer to request 1, once the agent has ended.
    ended: Option<Value>,
}

impl Acp {
    /// `home` is the host's `HOME`, which is where the agent keeps its saved sessions: never the person's own.
    fn start(root: &Path, home: &Path, command: &str, args: &[&str], env: &Value) -> Acp {
        let mut host = Host::start_with(&[("HOME", home.to_str().unwrap())]);

        host.send(json!({
            "kind": "request", "id": 1, "op": "agent",
            "params": {
                "args": args, "command": command, "cwd": root, "env": env, "roots": [root],
            },
        }));

        Acp {
            host,
            next: 0,
            out: Vec::new(),
            err: Vec::new(),
            ended: None,
        }
    }

    fn write(&mut self, bytes: &[u8]) {
        let mut frame = vec![CHUNK_TAG];

        frame.extend_from_slice(&1u64.to_be_bytes());
        frame.extend_from_slice(bytes);
        write_frame(self.host.stdin.as_mut().unwrap(), &frame).unwrap();
    }

    fn request(&mut self, method: &str, params: Value) -> u64 {
        self.next += 1;

        let line = json!({ "jsonrpc": "2.0", "id": self.next, "method": method, "params": params });

        self.write(format!("{line}\n").as_bytes());

        self.next
    }

    /// The agent's answer to `id`; its requests for permission are allowed once on the way.
    fn answer(&mut self, id: u64) -> Value {
        loop {
            while let Some(end) = self.out.iter().position(|&byte| byte == b'\n') {
                let line: Vec<u8> = self.out.drain(..=end).collect();
                let frame: Value = serde_json::from_slice(&line).expect("an ACP frame");

                if frame["method"] == "session/request_permission" {
                    let reply = json!({
                        "jsonrpc": "2.0", "id": frame["id"],
                        "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
                    });

                    self.write(format!("{reply}\n").as_bytes());
                }

                if frame["id"] == json!(id) && frame.get("method").is_none() {
                    return frame;
                }
            }

            let frame = self.host.next();

            match frame["kind"].as_str() {
                Some("chunk") if frame["id"] == 1 => {
                    let bytes: Vec<u8> = frame["bytes"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|byte| byte.as_u64().unwrap() as u8)
                        .collect();

                    if frame["stream"] == "stdout" {
                        self.out.extend(bytes);
                    } else {
                        self.err.extend(bytes);
                    }
                }
                Some("response") if frame["id"] == 1 => {
                    self.ended = Some(frame);

                    panic!(
                        "the agent ended before it answered {id}: {:?}; stderr: {}",
                        self.ended,
                        String::from_utf8_lossy(&self.err)
                    );
                }
                _ => {}
            }
        }
    }

    fn open(&mut self, root: &Path) -> String {
        let init = self.request(
            "initialize",
            json!({ "protocolVersion": 1, "clientCapabilities": {} }),
        );

        assert_eq!(self.answer(init)["result"]["protocolVersion"], 1);

        let new = self.request("session/new", json!({ "cwd": root, "mcpServers": [] }));
        let answer = self.answer(new);

        answer["result"]["sessionId"]
            .as_str()
            .unwrap_or_else(|| {
                panic!(
                    "no session: {answer} (stderr: {})",
                    String::from_utf8_lossy(&self.err)
                )
            })
            .to_owned()
    }
}

#[test]
fn the_host_starts_the_agent_from_the_sentinel_with_its_keys_on_standard_input() {
    let root = TestDir::new("agent-host-stdio").canonical();
    let home = TestDir::new("agent-host-stdio-home").canonical();

    std::fs::write(root.join("present.txt"), "x").unwrap();

    let mock = Mock::start(vec![
        a_tool("t1", "list", "{}", "tool_use"),
        a_text("done", "end_turn"),
    ]);
    // The person's key variable and a setting, as the desktop sends them: the host moves the key, never the desktop.
    let mut acp = Acp::start(
        &root,
        &home,
        "@neore-host",
        &["agent"],
        &json!({ "ANTHROPIC_API_KEY": KEY, "ANTHROPIC_BASE_URL": mock.url }),
    );

    // `session/new` is refused for want of a key, so a session at all means the key reached the agent: it holds none in
    // its environment, as `plan_launch` removed it before the start.
    let session = acp.open(&root);
    let id = acp.request(
        "session/prompt",
        json!({ "sessionId": session, "prompt": [{ "type": "text", "text": "list it" }] }),
    );

    assert_eq!(acp.answer(id)["result"]["stopReason"], "end_turn");

    // The policy the host built reached the tools: the working folder is their one root.
    assert!(
        tool_text(&mock).contains("present.txt"),
        "{}",
        tool_text(&mock)
    );
    assert!(
        !String::from_utf8_lossy(&acp.err).contains(KEY),
        "the key was echoed on the agent's standard error"
    );

    // The session was saved under the host's own home, which is the test's, and the key is not in it.
    let saved = home.join(".neore").join("agent").join("sessions");
    let files: Vec<_> = std::fs::read_dir(&saved).unwrap().flatten().collect();

    assert_eq!(files.len(), 1);
    assert!(!std::fs::read_to_string(files[0].path())
        .unwrap()
        .contains(KEY));
}

#[test]
fn the_agent_saves_where_the_host_deletes_whatever_home_the_person_gives_it() {
    let root = TestDir::new("agent-host-stdio-save").canonical();
    let home = TestDir::new("agent-host-stdio-save-home").canonical();
    // A `HOME` the person sets for the agent's tools, as one of their variables.
    let persons = TestDir::new("agent-host-stdio-save-persons").canonical();
    let mock = Mock::start(vec![a_text("done", "end_turn")]);
    let mut acp = Acp::start(
        &root,
        &home,
        "@neore-host",
        &["agent"],
        &json!({
            "ANTHROPIC_API_KEY": KEY, "ANTHROPIC_BASE_URL": mock.url,
            "HOME": persons.path().to_str().unwrap(),
        }),
    );
    let session = acp.open(&root);
    let id = acp.request(
        "session/prompt",
        json!({ "sessionId": session, "prompt": [{ "type": "text", "text": "hello" }] }),
    );

    assert_eq!(acp.answer(id)["result"]["stopReason"], "end_turn");

    // Saved where the host looks, and nowhere under the person's own home for the agent.
    let saved = home.join(".neore").join("agent").join("sessions");

    assert_eq!(std::fs::read_dir(&saved).unwrap().count(), 1);
    // (The agent's scratch folder follows that `HOME`, as the tools do; its saved sessions do not.)
    assert!(!persons
        .join(".neore")
        .join("agent")
        .join("sessions")
        .exists());

    acp.host
        .request(9, "forget_sessions", json!({ "all": true }));

    let answer = loop {
        let frame = acp.host.next();

        if frame["kind"] == "response" && frame["id"] == 9 {
            break frame;
        }
    };

    assert_eq!(answer["result"], json!({ "removed": 1 }), "{answer}");
    assert_eq!(std::fs::read_dir(&saved).unwrap().count(), 0);
}

#[test]
fn the_sentinel_with_other_arguments_is_refused_and_starts_nothing() {
    let root = TestDir::new("agent-host-stdio-args").canonical();

    for args in [vec![], vec!["agent", "--policy", "{}"], vec!["--stdio"]] {
        let mut host = Host::start();

        host.send(json!({
            "kind": "request", "id": 1, "op": "agent",
            "params": {
                "args": args, "command": "@neore-host", "cwd": &*root, "env": {}, "roots": [&*root],
            },
        }));

        loop {
            let frame = host.next();

            if frame["kind"] == "response" && frame["id"] == 1 {
                assert_eq!(frame["ok"], false, "{frame}");
                assert!(
                    frame.to_string().contains("takes exactly the argument"),
                    "{args:?}: {frame}"
                );

                break;
            }
        }
    }
}
