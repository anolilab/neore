//! The calls of one reply run together, with the real tools (`NEORE_AGENT_ARMS=s4a,s4b`): what each tool touches, edits to one file
//! and a patch after an edit, a read after a write, a command as a barrier, a process started and read in one reply, the order of
//! two checklists, three writes to three files, and a cancel in one session beside another session's process. The loop itself is
//! tried with a probe tool in `agent_parallel.rs`.
//!
//! These start real commands, so they are Unix tests; Windows is type-checked only.
//! `cargo test --no-default-features --features agent --test agent_parallel_tools`
#![cfg(all(feature = "agent", unix))]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/probe.rs"]
mod probe;
#[path = "common/toolkit.rs"]
mod toolkit;
#[path = "common/wait.rs"]
mod wait;

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use acp_client::{stop_reason, Client};
use device_core::agent::{
    Arms, Ctx, Footprint, PlanEntry, Preview, Scrubber, Tool, ToolSpec, Toolkit,
};
use model_mock::{a_reply_of, a_text, config, tool_results, Mock};
use probe::{answer, call_of, probes, requests, ProbeTool};
use serde_json::{json, Value};
use toolkit::{ctx, folder, policy, tool};
use wait::wait_for;

fn armed(dir: &Path) -> Arc<Toolkit> {
    Toolkit::with_arms(
        policy(dir).resolve(),
        Scrubber::default(),
        Arms {
            s4a: true,
            s4b: true,
            ..Default::default()
        },
    )
}

/// A real agent over the folder with every tool, the calls of `first` run, and what the model read of them.
fn through_the_agent(dir: &Path, first: &[(String, &str, Value)]) -> (Client, Mock) {
    let mock = Mock::start(vec![a_reply_of(first), a_text("finished", "end_turn")]);
    let mut config = config(&mock);

    config.tools = armed(dir).tools();
    config.parallel = true;

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());

    assert_eq!(stop_reason(&client.drive(&session, "go", true)), "end_turn");

    (client, mock)
}

/// A real tool that waits, before it runs, for another call to have ended (up to a short bound), and says when it has ended itself.
/// It makes a race between the real tools certain: the call that must come second is held back until the one that must come first
/// is over, so an agent that lets them overlap shows it every time, and a correct one runs out the bound and goes on.
struct Hold {
    inner: Arc<dyn Tool>,
    ends: Arc<Mutex<Vec<String>>>,
    /// What the call waits for, by the key that call gives when it ends.
    waits_for: fn(&str, &Value) -> Option<String>,
    /// What this call gives when it ends.
    key: fn(&str, &Value) -> String,
}

const HOLD_BOUND: Duration = Duration::from_millis(500);

impl Tool for Hold {
    fn spec(&self) -> ToolSpec {
        self.inner.spec()
    }

    fn kind(&self) -> &'static str {
        self.inner.kind()
    }

    fn title(&self, input: &Value) -> String {
        self.inner.title(input)
    }

    fn needs_permission(&self, ctx: &Ctx, input: &Value) -> bool {
        self.inner.needs_permission(ctx, input)
    }

    fn preview(&self, ctx: &Ctx, input: &Value) -> Result<Option<Preview>, String> {
        self.inner.preview(ctx, input)
    }

    fn plan_update(&self, input: &Value) -> Option<Vec<PlanEntry>> {
        self.inner.plan_update(input)
    }

    fn footprint(&self, ctx: &Ctx, input: &Value) -> Footprint {
        self.inner.footprint(ctx, input)
    }

    fn run(&self, ctx: &Ctx, input: Value, cancel: &AtomicBool) -> Result<String, String> {
        let name = self.inner.spec().name;

        if let Some(wanted) = (self.waits_for)(&name, &input) {
            let until = Instant::now() + HOLD_BOUND;

            while !self.ends.lock().unwrap().contains(&wanted)
                && !cancel.load(Ordering::SeqCst)
                && Instant::now() < until
            {
                std::thread::sleep(Duration::from_millis(5));
            }
        }

        let key = (self.key)(&name, &input);
        let result = self.inner.run(ctx, input, cancel);

        self.ends.lock().unwrap().push(key);

        result
    }

    fn cancel_session(&self, session: &str) {
        self.inner.cancel_session(session);
    }

    fn cancel_idle(&self, session: &str) {
        self.inner.cancel_idle(session);
    }

    fn shutdown(&self) {
        self.inner.shutdown();
    }
}

/// `through_the_agent`, with every tool held as `waits_for` says.
fn through_the_agent_holding(
    dir: &Path,
    first: &[(String, &str, Value)],
    waits_for: fn(&str, &Value) -> Option<String>,
    key: fn(&str, &Value) -> String,
) -> (Client, Mock) {
    let mock = Mock::start(vec![a_reply_of(first), a_text("finished", "end_turn")]);
    let mut config = config(&mock);
    let ends = Arc::new(Mutex::new(Vec::new()));

    config.tools = armed(dir)
        .tools()
        .into_iter()
        .map(|inner| {
            Arc::new(Hold {
                inner,
                ends: Arc::clone(&ends),
                waits_for,
                key,
            }) as Arc<dyn Tool>
        })
        .collect();
    config.parallel = true;

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());

    assert_eq!(stop_reason(&client.drive(&session, "go", true)), "end_turn");

    (client, mock)
}

fn path_key(name: &str, input: &Value) -> String {
    format!("{name} {}", input["path"].as_str().unwrap_or(""))
}

fn call(id: &str, name: &'static str, input: Value) -> (String, &'static str, Value) {
    (id.to_owned(), name, input)
}

// --- files ------------------------------------------------------------------------------------------------------------------

#[test]
fn edits_to_one_file_in_one_reply_all_land_and_other_files_are_edited_alongside() {
    let dir = folder("parallel-edits");
    let text: String = (1..=6).map(|n| format!("token-{n}\n")).collect();

    std::fs::write(dir.join("one.txt"), &text).unwrap();
    std::fs::write(dir.join("two.txt"), "alpha\n").unwrap();

    let mut calls: Vec<(String, &str, Value)> = (1..=6)
        .map(|n| {
            call(
                &format!("e{n}"),
                "edit_file",
                json!({ "path": "one.txt", "old_string": format!("token-{n}"), "new_string": format!("done-{n}") }),
            )
        })
        .collect();

    calls.push(call(
        "e7",
        "edit_file",
        json!({ "path": "./two.txt", "old_string": "alpha", "new_string": "beta" }),
    ));

    let (_client, mock) = through_the_agent(&dir, &calls);
    let results = tool_results(&mock);

    assert_eq!(results.len(), 7);
    assert!(
        results
            .iter()
            .all(|(text, is_error)| !is_error && text.starts_with("edited ")),
        "{results:?}"
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("one.txt")).unwrap(),
        (1..=6).map(|n| format!("done-{n}\n")).collect::<String>()
    );
    assert_eq!(
        std::fs::read_to_string(dir.join("two.txt")).unwrap(),
        "beta\n"
    );
}

#[test]
fn a_patch_after_an_edit_of_the_same_file_is_shown_and_applied_on_what_the_edit_left() {
    let dir = folder("parallel-patch-after-edit");

    std::fs::write(dir.join("one.txt"), "first\nsecond\n").unwrap();

    let (client, mock) = through_the_agent(
        &dir,
        &[
            call(
                "e1",
                "edit_file",
                json!({ "path": "one.txt", "old_string": "first", "new_string": "1st" }),
            ),
            call(
                "p1",
                "apply_patch",
                json!({ "changes": [{ "path": "one.txt", "edits": [{ "old_string": "1st\nsecond", "new_string": "1st\n2nd" }] }] }),
            ),
        ],
    );
    let results = tool_results(&mock);

    // The patch could only be planned on the edited file: it was asked about after the edit ended, and its digest still matches.
    assert!(results.iter().all(|(_, is_error)| !is_error), "{results:?}");
    assert_eq!(
        std::fs::read_to_string(dir.join("one.txt")).unwrap(),
        "1st\n2nd\n"
    );
    assert_eq!(requests(&client).len(), 2);
}

#[test]
fn a_read_or_an_outline_after_a_write_of_the_same_file_sees_what_was_written() {
    let dir = folder("parallel-read-after-write");

    std::fs::create_dir(dir.join("sub")).unwrap();

    // The files are named another way in the read: `./sub/../x` is the same file, and so the same claim. Each write is held back
    // until the read of its file has ended (it never has, in a correct agent: the read waits for the write), so an agent that
    // lets the read go first shows it every time: the read finds no file.
    let (_client, mock) = through_the_agent_holding(
        &dir,
        &[
            call(
                "w1",
                "write_file",
                json!({ "path": "a.txt", "content": "fresh text\n" }),
            ),
            call("r1", "read_file", json!({ "path": "./sub/../a.txt" })),
            call(
                "w2",
                "write_file",
                json!({ "path": "lib.rs", "content": "pub fn just_made() {}\n" }),
            ),
            call("o1", "outline", json!({ "path": "./sub/../lib.rs" })),
        ],
        |name, input| {
            (name == "write_file").then(|| {
                match input["path"].as_str() {
                    Some("a.txt") => "read_file ./sub/../a.txt",
                    _ => "outline ./sub/../lib.rs",
                }
                .to_owned()
            })
        },
        path_key,
    );
    let results = tool_results(&mock);

    assert!(results[1].0.contains("fresh text"), "{results:?}");
    assert!(results[3].0.contains("just_made"), "{results:?}");
}

#[test]
fn three_writes_to_three_files_in_one_reply_all_land_and_are_asked_in_call_order() {
    let dir = folder("parallel-three-writes");
    let (client, mock) = through_the_agent(
        &dir,
        &[
            call(
                "w1",
                "write_file",
                json!({ "path": "a.txt", "content": "A\n" }),
            ),
            call(
                "w2",
                "write_file",
                json!({ "path": "b.txt", "content": "B\n" }),
            ),
            call(
                "w3",
                "write_file",
                json!({ "path": "c.txt", "content": "C\n" }),
            ),
        ],
    );
    let results = tool_results(&mock);

    assert_eq!(results.len(), 3);
    assert!(results.iter().all(|(_, is_error)| !is_error), "{results:?}");
    assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "A\n");
    assert_eq!(std::fs::read_to_string(dir.join("b.txt")).unwrap(), "B\n");
    assert_eq!(std::fs::read_to_string(dir.join("c.txt")).unwrap(), "C\n");
    assert_eq!(
        requests(&client).iter().map(call_of).collect::<Vec<_>>(),
        ["w1", "w2", "w3"]
    );
}

#[test]
fn a_patch_names_one_file_once_by_the_same_key_the_lock_uses() {
    let dir = folder("parallel-patch-key");

    std::fs::create_dir(dir.join("sub")).unwrap();
    let (_client, mock) = through_the_agent(
        &dir,
        &[call(
            "p1",
            "apply_patch",
            json!({ "changes": [
                { "path": "New.txt", "content": "one\n" },
                { "path": "./sub/../new.TXT", "content": "two\n" },
            ] }),
        )],
    );
    let (text, is_error) = tool_results(&mock).remove(0);

    // Where the volume folds case the two names are one file and the patch is refused as such; elsewhere they are two files.
    assert_eq!(
        is_error && text.contains("named twice"),
        cfg!(target_os = "macos"),
        "{text}"
    );
}

// --- commands and processes ---------------------------------------------------------------------------------------------

#[test]
fn a_command_is_a_barrier_so_a_read_of_what_it_made_is_judged_after_it_ran_and_asks() {
    let dir = folder("parallel-barrier");

    std::fs::write(dir.join(".env"), "TOKEN=abc\n").unwrap();

    // The command links a harmless-looking name to the secret file; the read of that name is judged only once the link is there,
    // so it is asked about, as it would be if the two calls had come one after the other.
    let (client, mock) = through_the_agent(
        &dir,
        &[
            call("c1", "bash", json!({ "command": "ln -s .env notes.txt" })),
            call("r1", "read_file", json!({ "path": "notes.txt" })),
        ],
    );
    let asked: Vec<String> = requests(&client).iter().map(call_of).collect();

    assert_eq!(asked, ["c1", "r1"]);
    assert!(
        tool_results(&mock)[1].0.contains("TOKEN"),
        "{:?}",
        tool_results(&mock)
    );
}

#[test]
fn a_process_started_and_read_in_one_reply_is_read_after_it_started() {
    let dir = folder("parallel-process");
    let calls = [
        call(
            "s1",
            "process",
            json!({ "action": "start", "command": "echo hello-from-process; sleep 30" }),
        ),
        call("s2", "process", json!({ "action": "read", "id": "p1" })),
        call("s3", "process", json!({ "action": "stop", "id": "p1" })),
    ];
    let mock = Mock::start(vec![a_reply_of(&calls), a_text("finished", "end_turn")]);
    let kit = armed(&dir);
    let mut config = config(&mock);

    config.tools = kit.tools();
    config.parallel = true;

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());

    assert_eq!(stop_reason(&client.drive(&session, "go", true)), "end_turn");

    let results = tool_results(&mock);

    assert!(
        results[0].0.starts_with("started process p1"),
        "{results:?}"
    );
    assert!(results[1].0.starts_with("process p1"), "{results:?}");
    assert!(results[2].0.contains("stopped p1"), "{results:?}");

    kit.shutdown();
}

#[test]
fn a_cancel_in_one_session_leaves_the_processes_of_another_session_running() {
    let dir = folder("parallel-two-sessions");
    let probe = Arc::new(probe::Probe::default());
    let start = |seconds: u32| {
        a_reply_of(&[call(
            "s",
            "process",
            json!({ "action": "start", "command": format!("sleep {seconds}") }),
        )])
    };
    let mock = Mock::start(vec![
        // Session one starts a process; session two starts one and then holds a slow call, which is cancelled.
        start(7371),
        a_text("started", "end_turn"),
        start(7372),
        probes(&[("free", json!({ "wait": "gate" }))]),
        a_reply_of(&[call("l", "process", json!({ "action": "list" }))]),
        a_text("listed", "end_turn"),
    ]);
    let kit = armed(&dir);
    let mut config = config(&mock);

    config.tools = kit.tools();
    config.tools.push(Arc::new(ProbeTool(Arc::clone(&probe))));

    let mut client = Client::start(config);
    let first = client.open_in(&dir.to_string_lossy());
    let new = client.request(
        "session/new",
        json!({ "cwd": dir.to_string_lossy(), "mcpServers": [] }),
    );
    let second = client.response(new)["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    client.drive(&first, "start one", true);
    wait_for("the first process", || wait::running("sleep 7371"));

    let id = client.prompt(&second, "start two and hold");
    let asked = requests(&client).len();

    // The second session starts its own process (asked about), then holds a slow call: that is what the cancel meets.
    wait_for("the question about the second process", || {
        requests(&client).len() > asked
    });
    answer(&client, requests(&client).last().unwrap(), true);
    wait_for("the second process and the slow call", || {
        wait::running("sleep 7372") && !probe.log().is_empty()
    });
    client.write(json!({ "method": "session/cancel", "params": { "sessionId": second } }));

    assert_eq!(stop_reason(&client.response(id)), "cancelled");
    wait_for("the second session's process to end", || {
        !wait::running("sleep 7372")
    });
    assert!(
        wait::running("sleep 7371"),
        "a cancel in one session ended another's process"
    );

    client.drive(&first, "list", true);

    let listed = tool_results(&mock).pop().unwrap().0;

    assert!(
        listed.contains("p1") && listed.contains("is running"),
        "{listed}"
    );

    kit.shutdown();
}

// --- checklists -------------------------------------------------------------------------------------------------------------

#[test]
fn of_two_checklists_in_one_reply_the_person_is_left_with_the_last_one() {
    let dir = folder("parallel-plans");
    // The first checklist is held back until the second has ended (it never has, in a correct agent: the second waits for the
    // first), so an agent that lets them overlap sends the second one first, every time.
    let (client, _) = through_the_agent_holding(
        &dir,
        &[
            call(
                "p1",
                "plan",
                json!({ "entries": [{ "content": "the first list", "priority": "high", "status": "pending" }] }),
            ),
            call(
                "p2",
                "plan",
                json!({ "entries": [{ "content": "the last list", "priority": "high", "status": "in_progress" }] }),
            ),
        ],
        |name, input| {
            (name == "plan" && input["entries"][0]["content"] == "the first list")
                .then(|| "plan the last list".to_owned())
        },
        |name, input| {
            format!(
                "{name} {}",
                input["entries"][0]["content"].as_str().unwrap_or("")
            )
        },
    );
    let plans: Vec<Value> = client
        .updates()
        .into_iter()
        .filter(|update| update["sessionUpdate"] == "plan")
        .collect();

    assert_eq!(plans.len(), 2);
    assert_eq!(plans[0]["entries"][0]["content"], "the first list");
    assert_eq!(plans[1]["entries"][0]["content"], "the last list");
}

#[test]
fn a_checklist_waits_for_nothing_but_another_checklist() {
    use device_core::agent::Footprint::{Exclusive, Plan};

    let dir = folder("parallel-plan-footprint");
    let kit = armed(&dir);

    assert_eq!(
        tool(&kit, "plan").footprint(&ctx(&dir), &json!({ "entries": [] })),
        Plan
    );
    assert_ne!(Plan, Exclusive);
}

// --- what a call touches ---------------------------------------------------------------------------------------------------

fn footprint(kit: &Arc<Toolkit>, dir: &Path, name: &str, input: Value) -> Footprint {
    tool(kit, name).footprint(&ctx(dir), &input)
}

#[test]
fn what_a_real_call_touches_is_the_file_it_resolves_to_and_two_spellings_are_one() {
    let dir = folder("parallel-footprint");
    let kit = armed(&dir);

    std::fs::write(dir.join("a.txt"), "x").unwrap();
    std::fs::create_dir(dir.join("sub")).unwrap();

    let edit = |path: &str| footprint(&kit, &dir, "edit_file", json!({ "path": path }));
    let patch = |paths: &[&str]| {
        footprint(
            &kit,
            &dir,
            "apply_patch",
            json!({ "changes": paths.iter().map(|path| json!({ "path": path, "content": "" })).collect::<Vec<_>>() }),
        )
    };

    assert_eq!(edit("a.txt"), edit("./sub/../a.txt"));
    assert_eq!(
        edit("a.txt"),
        footprint(&kit, &dir, "write_file", json!({ "path": "a.txt" }))
    );
    assert_ne!(edit("a.txt"), edit("b.txt"));
    // A patch takes every path up front, in one order, whichever order it names them in.
    assert_eq!(
        patch(&["a.txt", "b.txt", "a.txt"]),
        patch(&["b.txt", "a.txt"])
    );
    assert!(matches!(
        patch(&["a.txt", "../outside"]),
        Footprint::Exclusive
    ));

    // A read or an outline of a file is a read of the key a write of it holds, whatever the spelling.
    let Footprint::Write(written) = edit("a.txt") else {
        panic!("an edit writes");
    };

    for name in ["read_file", "outline"] {
        assert_eq!(
            footprint(&kit, &dir, name, json!({ "path": "./sub/../a.txt" })),
            Footprint::Read(written[0].clone()),
            "{name}"
        );
    }

    assert!(matches!(
        footprint(&kit, &dir, "list", json!({})),
        Footprint::Scan
    ));
    assert!(matches!(
        footprint(&kit, &dir, "bash", json!({ "command": "true" })),
        Footprint::Exclusive
    ));

    kit.shutdown();
}

#[test]
fn every_process_call_is_in_call_order_with_all_the_others_even_when_the_folder_is_gone() {
    let dir = folder("parallel-process-footprint");
    let kit = armed(&dir);
    let process = |kit: &Arc<Toolkit>, action: &str| {
        footprint(kit, &dir, "process", json!({ "action": action }))
    };

    for action in ["start", "read", "stop", "list"] {
        assert_eq!(process(&kit, action), Footprint::Exclusive, "{action}");
    }

    // The session's folder no longer resolves: the call still has its place in the order.
    std::fs::remove_dir_all(&dir).unwrap();

    for action in ["start", "read", "stop", "list"] {
        assert_eq!(process(&kit, action), Footprint::Exclusive, "{action}");
    }

    kit.shutdown();
}

#[test]
fn where_the_volume_folds_case_two_names_of_a_file_are_one_and_elsewhere_they_are_two() {
    let dir = folder("parallel-case");
    let kit = armed(&dir);

    std::fs::write(dir.join("File.txt"), "x").unwrap();

    let edit = |path: &str| footprint(&kit, &dir, "edit_file", json!({ "path": path }));

    if cfg!(target_os = "macos") {
        assert_eq!(edit("File.txt"), edit("file.TXT"));
        assert_eq!(
            edit("new.txt"),
            edit("NEW.txt"),
            "a file that does not exist yet"
        );
    } else {
        assert_ne!(edit("File.txt"), edit("file.TXT"));
    }

    kit.shutdown();
}
