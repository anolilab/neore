//! A client of the agent in the same process: it writes ACP frames to it and reads the frames it answers with.
#![allow(dead_code)]

use std::io::{BufReader, Read, Write};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use device_core::agent::{run, Config};
use serde_json::{json, Value};

pub struct Pipe(Receiver<Vec<u8>>, Vec<u8>);

impl Read for Pipe {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.1.is_empty() {
            match self.0.recv() {
                Ok(bytes) => self.1 = bytes,
                Err(_) => return Ok(0),
            }
        }

        let count = buf.len().min(self.1.len());

        buf[..count].copy_from_slice(&self.1[..count]);
        self.1.drain(..count);

        Ok(count)
    }
}

#[derive(Clone, Default)]
pub struct Sink(Arc<Mutex<Vec<u8>>>);

impl Sink {
    /// Everything written so far, as text.
    pub fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
}

impl Write for Sink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);

        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub struct Client {
    pub input: Option<Sender<Vec<u8>>>,
    pub output: Sink,
    pub next: u64,
    agent: JoinHandle<()>,
}

impl Client {
    pub fn start(config: Config) -> Client {
        let (input, receiver) = mpsc::channel();
        let output = Sink::default();
        let writer = output.clone();

        let agent = std::thread::spawn(move || {
            run(BufReader::new(Pipe(receiver, Vec::new())), writer, config)
        });

        Client {
            input: Some(input),
            output,
            next: 0,
            agent,
        }
    }

    /// Standard input ends.
    pub fn close_input(&mut self) {
        self.input = None;
    }

    /// Whether the agent has returned (it does when its input ends), waiting up to `within` for it.
    pub fn has_stopped(&self, within: Duration) -> bool {
        let until = Instant::now() + within;

        while Instant::now() < until {
            if self.agent.is_finished() {
                return true;
            }

            std::thread::sleep(Duration::from_millis(10));
        }

        self.agent.is_finished()
    }

    /// Everything the agent wrote, as text.
    pub fn output_text(&self) -> String {
        self.output.text()
    }

    pub fn write(&self, frame: Value) {
        let mut frame = frame;

        frame["jsonrpc"] = json!("2.0");

        self.input
            .as_ref()
            .unwrap()
            .send(format!("{frame}\n").into_bytes())
            .unwrap();
    }

    pub fn request(&mut self, method: &str, params: Value) -> u64 {
        self.next += 1;
        self.write(json!({ "id": self.next, "method": method, "params": params }));

        self.next
    }

    pub fn frames(&self) -> Vec<Value> {
        let bytes = self.output.0.lock().unwrap().clone();
        let text = String::from_utf8(bytes).unwrap();

        // A frame is a line that ended: what follows the last newline is still being written.
        text[..text.rfind('\n').map_or(0, |end| end + 1)]
            .lines()
            .map(|line| {
                serde_json::from_str(line).unwrap_or_else(|error| {
                    panic!("a line of the output is not a JSON frame ({error}): {line:?}")
                })
            })
            .collect()
    }

    pub fn wait(&self, what: &str, found: impl Fn(&Value) -> bool) -> Value {
        let until = Instant::now() + Duration::from_secs(10);

        while Instant::now() < until {
            if let Some(frame) = self.frames().into_iter().find(&found) {
                return frame;
            }

            std::thread::sleep(Duration::from_millis(10));
        }

        panic!("no {what} within 10 s; frames: {:#?}", self.frames());
    }

    pub fn response(&self, id: u64) -> Value {
        self.wait("response", |frame| {
            frame.get("id") == Some(&json!(id)) && frame.get("method").is_none()
        })
    }

    pub fn permission_request(&self) -> Value {
        self.wait("permission request", |frame| {
            frame["method"] == "session/request_permission"
        })
    }

    pub fn updates(&self) -> Vec<Value> {
        self.frames()
            .into_iter()
            .filter(|frame| frame["method"] == "session/update")
            .map(|frame| frame["params"]["update"].clone())
            .collect()
    }

    pub fn text(&self) -> String {
        self.updates()
            .iter()
            .filter(|update| update["sessionUpdate"] == "agent_message_chunk")
            .filter_map(|update| update["content"]["text"].as_str())
            .collect()
    }

    /// Handshake and one session; returns the session id.
    pub fn open(&mut self) -> String {
        self.open_in("/work")
    }

    /// [`Client::open`] in a folder.
    pub fn open_in(&mut self, cwd: &str) -> String {
        let init = self.request(
            "initialize",
            json!({ "protocolVersion": 1, "clientCapabilities": {} }),
        );

        assert_eq!(self.response(init)["result"]["protocolVersion"], 1);

        let new = self.request("session/new", json!({ "cwd": cwd, "mcpServers": [] }));
        let answer = self.response(new);

        answer["result"]["sessionId"]
            .as_str()
            .unwrap_or_else(|| panic!("no session: {answer}"))
            .to_owned()
    }

    pub fn prompt(&mut self, session: &str, text: &str) -> u64 {
        self.request(
            "session/prompt",
            json!({ "sessionId": session, "prompt": [{ "type": "text", "text": text }] }),
        )
    }
}

pub fn stop_reason(answer: &Value) -> &str {
    answer["result"]["stopReason"]
        .as_str()
        .unwrap_or_else(|| panic!("no stop reason: {answer}"))
}

impl Client {
    /// One prompt, run to its answer, with every permission request on the way answered with the allow option or the
    /// reject option.
    pub fn drive(&mut self, session: &str, text: &str, allow: bool) -> Value {
        let id = self.prompt(session, text);
        let mut answered = std::collections::HashSet::new();
        let until = Instant::now() + Duration::from_secs(20);

        while Instant::now() < until {
            for frame in self.frames() {
                if frame["method"] == "session/request_permission" {
                    let request = frame["id"].as_u64().unwrap();

                    if answered.insert(request) {
                        self.write(json!({
                            "id": request,
                            "result": { "outcome": { "outcome": "selected", "optionId": if allow { "allow" } else { "reject" } } },
                        }));
                    }
                }

                if frame["id"] == json!(id) && frame.get("method").is_none() {
                    return frame;
                }
            }

            std::thread::sleep(Duration::from_millis(10));
        }

        panic!("the prompt was not answered: {:#?}", self.frames());
    }
}

/// A failed turn: the host ends a whole session on an error answer, so the reason is told in the transcript and the
/// prompt is answered like any other. Returns what the agent said.
pub fn told(client: &Client, id: u64) -> String {
    let answer = client.response(id);

    assert!(
        answer.get("error").is_none(),
        "an error answer ends the session: {answer}"
    );
    assert_eq!(stop_reason(&answer), "end_turn");
    assert!(
        answer["result"]["_meta"]["neore/turnFailed"]["reason"].is_string(),
        "the host is told the turn did not get its answer: {answer}"
    );

    client.text()
}

pub fn error_text(answer: &Value) -> String {
    answer["error"]["message"]
        .as_str()
        .unwrap_or_else(|| panic!("no error: {answer}"))
        .to_owned()
}

/// Waits a moment and returns how many frames there are.
pub fn settle(client: &Client) -> usize {
    std::thread::sleep(Duration::from_millis(250));

    client.frames().len()
}
