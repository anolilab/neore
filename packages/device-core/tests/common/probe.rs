//! A probe tool for the tests of the calls of one reply run together (`agent_parallel.rs`, `agent_parallel_tools.rs`): it touches
//! what its input says, waits for what its input says, and records when it starts and ends. Nothing here compares a clock: a call
//! waits for a gate the test opens, to meet other calls (that must overlap), or for other calls to end. The one real wait is
//! `company`: a short look for a call that must NOT overlap, which a correct agent never gives it.
#![allow(dead_code)]

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use device_core::agent::{Ctx, Footprint, Tool, ToolSpec};
use serde_json::{json, Value};

use crate::acp_client::{stop_reason, Client};
use crate::model_mock::{a_reply_of, a_text, config, tool_results, Mock, Reply};

/// How long a call waits for company before it gives up: it proves calls that must not overlap did not.
const COMPANY_LIMIT: Duration = Duration::from_millis(400);
/// What bounds a wait for the gate or for other calls to end, so that a broken test ends and does not hang.
const SAFETY: Duration = Duration::from_secs(20);

#[derive(Default)]
pub struct Probe {
    pub log: Mutex<Vec<String>>,
    pub live: AtomicUsize,
    pub peak: AtomicUsize,
    /// How many were running when each started, by call number.
    pub alongside: Mutex<Vec<(u64, usize)>>,
    /// How many times the agent asked what a call touches.
    pub footprints: AtomicUsize,
    /// What a call with `"wait": "gate"` is waiting for.
    pub gate: AtomicBool,
}

impl Probe {
    pub fn log(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }

    pub fn has(&self, entry: &str) -> bool {
        self.log.lock().unwrap().iter().any(|line| line == entry)
    }

    pub fn peak(&self) -> usize {
        self.peak.load(Ordering::SeqCst)
    }

    pub fn open_gate(&self) {
        self.gate.store(true, Ordering::SeqCst);
    }
}

/// Waits until `done`, the cancel or `limit`, whichever is first.
fn wait_until(cancel: &AtomicBool, limit: Duration, mut done: impl FnMut() -> bool) {
    let until = Instant::now() + limit;

    while !done() && !cancel.load(Ordering::SeqCst) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// `touches`: `free`, `plan`, `write:a`, `write:b`, `read:a`, `scan` or `exclusive`. `ask`: the person is asked about the call.
/// `fail`: it fails. `wait`: `"gate"` (until the test opens it). `meet`: until that many calls have been live at once (a latch: the peak, so a call that ends at once cannot make the others miss it) (for calls that must
/// overlap: no short limit). `company`: the same, only for a short while (for calls that must NOT overlap: the limit running
/// out is the passing path, and under load a missed overlap can only hide a bug, never fail a correct agent). `after`: until those
/// calls (by number) have ended.
pub struct ProbeTool(pub Arc<Probe>);

impl Tool for ProbeTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "probe".into(),
            description: "holds something".into(),
            schema: json!({ "type": "object" }),
        }
    }

    fn needs_permission(&self, _: &Ctx, input: &Value) -> bool {
        input["ask"] == json!(true)
    }

    fn footprint(&self, _: &Ctx, input: &Value) -> Footprint {
        let file = |name: &str| format!("/probe/{name}");

        self.0.footprints.fetch_add(1, Ordering::SeqCst);

        match input["touches"].as_str().unwrap_or("exclusive") {
            "free" => Footprint::Free,
            "plan" => Footprint::Plan,
            "write:a" => Footprint::write([file("a")]),
            "write:b" => Footprint::write([file("b")]),
            "read:a" => Footprint::Read(file("a")),
            "scan" => Footprint::Scan,
            _ => Footprint::Exclusive,
        }
    }

    fn run(&self, _: &Ctx, input: Value, cancel: &AtomicBool) -> Result<String, String> {
        let probe = &self.0;
        let n = input["n"].as_u64().unwrap();
        let live = probe.live.fetch_add(1, Ordering::SeqCst) + 1;

        probe.peak.fetch_max(live, Ordering::SeqCst);
        probe.alongside.lock().unwrap().push((n, live));
        probe.log.lock().unwrap().push(format!("{n} starts"));

        if input["wait"] == json!("gate") {
            wait_until(cancel, SAFETY, || probe.gate.load(Ordering::SeqCst));
        }

        // Calls that must overlap meet here, with no short limit: it is the safety bound that ends a test of a broken agent.
        if let Some(meet) = input["meet"].as_u64() {
            wait_until(cancel, SAFETY, || probe.peak() as u64 >= meet);
        }

        if let Some(company) = input["company"].as_u64() {
            wait_until(cancel, COMPANY_LIMIT, || probe.peak() as u64 >= company);
        }

        for other in input["after"].as_array().into_iter().flatten() {
            let ended = format!("{} ends", other.as_u64().unwrap());

            wait_until(cancel, SAFETY, || probe.has(&ended));
        }

        probe.log.lock().unwrap().push(format!("{n} ends"));
        probe.live.fetch_sub(1, Ordering::SeqCst);

        if input["fail"] == json!(true) {
            Err(format!("failed {n}"))
        } else {
            Ok(format!("done {n}"))
        }
    }
}

/// The calls of a reply of `probe`: `(touches, extra fields)` for calls `t1`, `t2`, ... numbered from 1.
pub fn probe_calls(how: &[(&str, Value)]) -> Vec<(String, &'static str, Value)> {
    how.iter()
        .enumerate()
        .map(|(index, (touches, extra))| {
            let mut input = json!({ "n": index + 1, "touches": touches });

            for (key, value) in extra.as_object().into_iter().flatten() {
                input[key] = value.clone();
            }

            (format!("t{}", index + 1), "probe", input)
        })
        .collect()
}

/// An Anthropic reply of those calls.
pub fn probes(how: &[(&str, Value)]) -> Reply {
    a_reply_of(&probe_calls(how))
}

/// A client with the probe tool and a model that answers `replies`.
pub fn start(parallel: bool, replies: Vec<Reply>) -> (Client, String, Arc<Probe>, Mock) {
    let probe = Arc::new(Probe::default());
    let mock = Mock::start(replies);
    let mut config = config(&mock);

    config.tools = vec![Arc::new(ProbeTool(Arc::clone(&probe)))];
    config.parallel = parallel;

    let mut client = Client::start(config);
    let session = client.open();

    (client, session, probe, mock)
}

/// One prompt whose first reply is `first`, run to its answer.
pub fn run(parallel: bool, first: Reply) -> (Arc<Probe>, Mock) {
    let (mut client, session, probe, mock) =
        start(parallel, vec![first, a_text("finished", "end_turn")]);

    assert_eq!(stop_reason(&client.drive(&session, "go", true)), "end_turn");

    (probe, mock)
}

/// What the tools answered, text only, as the model read them.
pub fn results_of(mock: &Mock) -> Vec<String> {
    tool_results(mock)
        .into_iter()
        .map(|(text, _)| text)
        .collect()
}

/// The permission requests so far, in the order they were sent.
pub fn requests(client: &Client) -> Vec<Value> {
    client
        .frames()
        .into_iter()
        .filter(|frame| frame["method"] == "session/request_permission")
        .collect()
}

pub fn answer(client: &Client, request: &Value, allow: bool) {
    client.write(json!({
        "id": request["id"],
        "result": { "outcome": { "outcome": "selected", "optionId": if allow { "allow" } else { "reject" } } },
    }));
}

pub fn call_of(request: &Value) -> String {
    request["params"]["toolCall"]["toolCallId"]
        .as_str()
        .unwrap()
        .to_owned()
}

pub fn ask() -> Value {
    json!({ "ask": true })
}

pub fn none() -> Value {
    json!({})
}
