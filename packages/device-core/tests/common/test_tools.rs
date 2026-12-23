//! Tools the agent's tests register: the agent has none of its own yet.
#![allow(dead_code)]

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use device_core::agent::{Config, Ctx, Tool, ToolSpec};
use serde_json::{json, Value};

/// What a test tool saw. `told_to_stop` and `saw_cancel` are places in one order (1, 2, ...; 0 is never), so a test can
/// say which came first.
#[derive(Default)]
pub struct Probe {
    pub ran: Mutex<Vec<Value>>,
    pub cancelled: AtomicUsize,
    pub told_to_stop: AtomicUsize,
    pub saw_cancel: AtomicUsize,
    clock: AtomicUsize,
}

impl Probe {
    fn tick(&self) -> usize {
        self.clock.fetch_add(1, Ordering::SeqCst) + 1
    }
}

pub struct TestTool {
    pub name: &'static str,
    pub permission: bool,
    pub probe: Arc<Probe>,
}

impl Tool for TestTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: self.name.into(),
            description: "a test tool".into(),
            schema: json!({ "type": "object" }),
        }
    }

    fn needs_permission(&self, _: &Ctx, _: &Value) -> bool {
        self.permission
    }

    fn run(&self, _: &Ctx, input: Value, cancel: &AtomicBool) -> Result<String, String> {
        let which = input["which"].as_str().unwrap_or("it").to_owned();

        self.probe.ran.lock().unwrap().push(input);

        match self.name {
            // Always fails, as the call's `which` says.
            "fail" => Err(format!("{which} failed: no such thing")),
            "block" => {
                while !cancel.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(10));
                }

                self.probe
                    .saw_cancel
                    .store(self.probe.tick(), Ordering::SeqCst);

                Err("cancelled".into())
            }
            "big" => Ok("x".repeat(90_000)),
            "empty" => Ok(String::new()),
            _ => Ok("done".into()),
        }
    }

    fn cancel_session(&self, _session: &str) {
        self.probe.cancelled.fetch_add(1, Ordering::SeqCst);
        self.probe
            .told_to_stop
            .store(self.probe.tick(), Ordering::SeqCst);
    }
}

pub fn with_tool(config: &mut Config, name: &'static str, permission: bool) -> Arc<Probe> {
    let probe = Arc::new(Probe::default());

    config.tools.push(Arc::new(TestTool {
        name,
        permission,
        probe: Arc::clone(&probe),
    }));

    probe
}
