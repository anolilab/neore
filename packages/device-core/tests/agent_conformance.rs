//! A second, independent ACP client: it starts `neore-host agent` as a program and checks the protocol from outside.
//!
//! It is written from the ACP version 1 schema and from the agent's own frames. The process plumbing is `Run`'s (spawn,
//! pipes, end); the protocol side shares nothing with the desktop's client, the command line's, or the other tests'
//! protocol helpers (`common/acp_client.rs`): the schema is `fixtures/acp_agent_frames.json`, a SUBSET of the published
//! one that holds what this agent writes today (the desktop's `acp-schema-fixture.test.ts` pins it to the published
//! schema), and the rules of a conversation are `common/acp_checker.rs`. Only the scripted model is taken from the rest.
//! Passing proves the agent needs nothing the desktop's host channel gives it: a program that speaks the public
//! protocol is enough.
//!
//! What it holds the agent to, on every line it reads (not only the ones a test looks at):
//!
//! - standard output holds JSON-RPC frames and nothing else, and each frame is accepted by the schema: exact keys (an
//!   extension belongs in `_meta`), exact enums, the right kind of frame for the method;
//! - an update arrives only inside a turn (between the prompt and its answer), a permission request names a tool call
//!   that was shown first and offers an allow and a reject option, and every answer answers a request that was made;
//! - the keys of the model reach the agent on the first line of standard input and are never written back, on either
//!   stream.
//!
//! `cargo test --no-default-features --features agent --test agent_conformance`
#![cfg(feature = "agent")]

#[path = "common/acp_binary.rs"]
mod acp_binary;
#[path = "common/acp_checker.rs"]
mod acp_checker;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/wait.rs"]
mod wait;

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use acp_binary::{Run, Start};
use acp_checker::Checker;
use device_core::test_dir::TestDir;
use model_mock::{a_text, a_tool, the_start_of_a_reply, Mock, Reply};
use serde_json::{json, Value};
use wait::wait_for;

/// The model's key. It is sent once, on the first line of standard input.
const PLANTED: &str = "sk-test-planted";

/// A line of standard output is a frame the checker accepts, or the test fails. A key anywhere in it fails too.
fn check_line(checker: &mut Checker, line: &str) -> Value {
    assert!(
        !line.contains(PLANTED),
        "a key reached standard output: {line}"
    );

    let frame: Value = serde_json::from_str(line).unwrap_or_else(|error| {
        panic!("standard output held something that is not a frame ({error}): {line:?}")
    });

    checker
        .accept(&frame)
        .unwrap_or_else(|reason| panic!("{reason}; the frame: {line}"));

    frame
}

/// What the person at the other end says to a permission request.
enum Answer {
    Allow,
    Reject,
    /// An error reply: the client does not know the method.
    NoSuchMethod,
    Silence,
}

struct Ended {
    code: Option<i32>,
    stderr: String,
}

struct Conn {
    run: Run,
    checker: Checker,
    /// Every frame read, in order.
    frames: Vec<Value>,
}

impl Conn {
    fn start(args: &[String], env: Vec<(&str, String)>, first_line: String) -> Conn {
        let start = Start {
            env,
            first_line: Some(first_line),
            ..Start::default()
        };

        Conn {
            run: Run::start_with(args, start, None),
            checker: Checker::new(),
            frames: Vec::new(),
        }
    }

    fn request(&mut self, method: &str, params: Value) -> u64 {
        let id = self.run.request(method, params);

        self.checker.asked(id, method);

        id
    }

    /// The next frame, within `within`.
    fn read(&mut self, within: Duration) -> Option<Value> {
        let line = self.run.frames.recv_timeout(within).ok()?;
        let frame = check_line(&mut self.checker, &line);

        self.frames.push(frame.clone());

        Some(frame)
    }

    /// Frames until the answer to `id`, answering permission requests as `answer` says.
    fn until_answer(&mut self, id: u64, answer: &Answer) -> Value {
        let until = Instant::now() + Duration::from_secs(30);

        while Instant::now() < until {
            let Some(frame) = self.read(Duration::from_millis(100)) else {
                continue;
            };

            if frame.get("method").is_some() && frame.get("id").is_some() {
                self.reply(&frame, answer);
            } else if frame.get("method").is_none() && frame["id"] == json!(id) {
                return frame;
            }
        }

        panic!("no answer to {id} within 30 s; frames: {:#?}", self.frames);
    }

    /// Frames until `found` says one is the one.
    fn wait_for(&mut self, what: &str, found: impl Fn(&Value) -> bool) -> Value {
        let until = Instant::now() + Duration::from_secs(30);

        while Instant::now() < until {
            if let Some(frame) = self.read(Duration::from_millis(100)).filter(&found) {
                return frame;
            }
        }

        panic!("no {what} within 30 s; frames: {:#?}", self.frames);
    }

    fn reply(&mut self, request: &Value, answer: &Answer) {
        // The client reads the options it was offered; it does not know their ids beforehand.
        let option = |side: &str| {
            let options = request["params"]["options"].as_array().unwrap();

            options
                .iter()
                .find(|o| o["kind"].as_str().unwrap().starts_with(side))
                .unwrap()["optionId"]
                .clone()
        };
        let selected = |id: Value| json!({ "outcome": { "outcome": "selected", "optionId": id } });
        let id = request["id"].clone();

        self.run.send(match answer {
            Answer::Allow => json!({ "id": id, "result": selected(option("allow")) }),
            Answer::Reject => json!({ "id": id, "result": selected(option("reject")) }),
            Answer::NoSuchMethod => {
                json!({ "id": id, "error": { "code": -32601, "message": "method not found" } })
            }
            Answer::Silence => return,
        });
    }

    fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.request(method, params);
        let answer = self.until_answer(id, &Answer::Silence);

        answer
            .get("result")
            .cloned()
            .unwrap_or_else(|| panic!("{method} failed: {answer}"))
    }

    fn open(&mut self, cwd: &Path) -> String {
        let init = self.call(
            "initialize",
            json!({ "protocolVersion": 1, "clientCapabilities": {} }),
        );

        assert_eq!(init["protocolVersion"], 1);

        let session = self.call("session/new", json!({ "cwd": cwd, "mcpServers": [] }));

        session["sessionId"]
            .as_str()
            .expect("a session id")
            .to_owned()
    }

    fn send_prompt(&mut self, session: &str, text: &str) -> u64 {
        self.checker.prompted(session);
        self.request(
            "session/prompt",
            json!({ "sessionId": session, "prompt": [{ "type": "text", "text": text }] }),
        )
    }

    /// A prompt, run to its answer: the turn ended as one that was answered, not as one that failed.
    fn prompt(&mut self, session: &str, text: &str, answer: &Answer) -> Value {
        let id = self.send_prompt(session, text);

        self.until_answer(id, answer)
    }

    fn cancel(&mut self, session: &str) {
        self.run
            .send(json!({ "method": "session/cancel", "params": { "sessionId": session } }));
    }

    fn updates(&self, kind: &str) -> Vec<Value> {
        let updates = self
            .frames
            .iter()
            .filter(|frame| frame["method"] == "session/update");

        updates
            .map(|frame| frame["params"]["update"].clone())
            .filter(|update| update["sessionUpdate"] == kind)
            .collect()
    }

    /// What the agent said so far.
    fn said(&self) -> String {
        self.updates("agent_message_chunk")
            .iter()
            .filter_map(|update| update["content"]["text"].as_str())
            .collect()
    }

    /// The last status a tool call showed.
    fn status(&self, call: &str) -> Option<String> {
        let updates = [self.updates("tool_call"), self.updates("tool_call_update")].concat();

        updates
            .iter()
            .rfind(|update| update["toolCallId"] == call)
            .and_then(|update| update["status"].as_str().map(str::to_owned))
    }

    fn permission_requests(&self) -> usize {
        self.frames
            .iter()
            .filter(|frame| frame["method"] == "session/request_permission")
            .count()
    }

    /// Ends the input and expects the agent to go. What it wrote after the last read is checked like the rest.
    fn finish(mut self) -> Ended {
        let status = self
            .run
            .close_and_wait(Duration::from_secs(10))
            .expect("the agent kept running 10 s after its input ended");
        let seen = self.frames.len();
        let (out, stderr) = self.run.finish();

        for line in out.lines().skip(seen) {
            check_line(&mut self.checker, line);
        }

        Ended {
            code: status.code(),
            stderr,
        }
    }
}

// --- the rig -------------------------------------------------------------------------------------------------------

/// A person's home folder (the agent's config and data go under it, so nothing of the real one is touched), a folder to
/// work in, a scripted model, and the agent started the way another program starts it.
struct Rig {
    conn: Conn,
    work: PathBuf,
    mock: Mock,
    _home: TestDir,
}

fn rig(name: &str, script: Vec<Reply>) -> Rig {
    let home = TestDir::new(name).canonical();
    let work = home.path().join("work");

    std::fs::create_dir_all(&work).unwrap();

    let mock = Mock::start(script);
    let at = |parts: &[&str]| {
        let path = parts
            .iter()
            .fold(home.path().to_path_buf(), |path, part| path.join(part));

        path.to_string_lossy().into_owned()
    };
    let env = vec![
        ("HOME", at(&[])),
        ("USERPROFILE", at(&[])),
        ("APPDATA", at(&["AppData", "Roaming"])),
        ("LOCALAPPDATA", at(&["AppData", "Local"])),
    ];
    let args = [
        "--root".to_owned(),
        work.to_string_lossy().into_owned(),
        "--secrets-stdin".to_owned(),
    ];

    // The keys: one JSON object, on the first line, and in no other place.
    let keys = json!({ "ANTHROPIC_API_KEY": PLANTED, "ANTHROPIC_BASE_URL": mock.url }).to_string();

    Rig {
        conn: Conn::start(&args, env, keys),
        work,
        mock,
        _home: home,
    }
}

fn write_call(path: &str) -> Reply {
    let input = json!({ "path": path, "content": "from the client's turn" });

    a_tool("t1", "write_file", &input.to_string(), "tool_use")
}

/// A turn that was answered: it ended `end_turn` and the host was not told it failed.
fn answered(answer: &Value) {
    assert_eq!(answer["result"]["stopReason"], "end_turn", "{answer}");
    assert!(
        answer["result"]["_meta"]["neore/turnFailed"].is_null(),
        "the turn failed: {answer}"
    );
}

/// The input ended and the agent ended with it, with exit code 0 and no key on standard error.
fn clean_end(conn: Conn) {
    let ended = conn.finish();

    assert_eq!(ended.code, Some(0), "stderr: {}", ended.stderr);
    assert!(
        !ended.stderr.contains(PLANTED),
        "a key reached standard error"
    );
}

// --- the turn ------------------------------------------------------------------------------------------------------

#[test]
fn a_turn_with_a_tool_call_a_permission_request_and_a_clean_end() {
    let mut rig = rig(
        "conf-turn",
        vec![write_call("made.txt"), a_text("All written.", "end_turn")],
    );
    let session = rig.conn.open(&rig.work);

    answered(&rig.conn.prompt(&session, "write the file", &Answer::Allow));
    assert_eq!(rig.conn.permission_requests(), 1);
    assert!(
        rig.conn.said().contains("All written."),
        "the text streamed: {}",
        rig.conn.said()
    );
    assert_eq!(rig.conn.status("t1").as_deref(), Some("completed"));
    assert_eq!(
        std::fs::read_to_string(rig.work.join("made.txt")).unwrap(),
        "from the client's turn"
    );

    // The model got the key from the first line.
    let keys = rig.mock.keys.lock().unwrap().clone();

    assert!(
        !keys.is_empty() && keys.iter().all(|key| key == PLANTED),
        "{keys:?}"
    );
    clean_end(rig.conn);
}

/// Whether a shell command gets the operating system's sandbox here: the decision the agent's own tools make.
fn shell_is_confined() -> bool {
    use device_core::sandbox::{self, NetworkTier, Support};

    let support = sandbox::support();

    matches!(support, Support::Available(_))
        && sandbox::policy_for_call(&support, false, NetworkTier::Off, &[], None).is_ok()
}

#[test]
fn a_shell_command_stays_in_the_launch_folder_or_is_refused_where_there_is_no_sandbox() {
    let confined = shell_is_confined();

    // A CI machine that lost its sandbox must fail here, not pass by taking the refusal branch.
    let required = std::env::var_os("NEORE_REQUIRE_SANDBOX").is_some_and(|value| !value.is_empty());

    assert!(
        confined || !required || cfg!(windows),
        "NEORE_REQUIRE_SANDBOX is set and this shell is not confined"
    );

    if !confined {
        eprintln!("no sandbox here: the shell must be refused");
    }

    // One write inside the folder, one beside it (in the person's home): only the first may land.
    let command =
        json!({ "command": "echo inside > inside.txt; echo outside > ../outside.txt" }).to_string();
    let script = vec![
        a_tool("t1", "bash", &command, "tool_use"),
        a_text("done", "end_turn"),
    ];
    let mut rig = rig("conf-bash", script);
    let session = rig.conn.open(&rig.work);

    answered(&rig.conn.prompt(&session, "run it", &Answer::Allow));

    let outside = rig.work.parent().unwrap().join("outside.txt");

    assert!(
        !outside.exists(),
        "a command wrote outside the folder it was launched for"
    );
    assert_eq!(rig.work.join("inside.txt").exists(), confined);
    assert_eq!(
        rig.conn.status("t1").as_deref(),
        Some(if confined { "completed" } else { "failed" })
    );
}

#[test]
fn a_reject_and_a_client_with_no_such_method_are_refusals_and_the_tool_does_not_run() {
    for (name, answer) in [
        ("a reject", Answer::Reject),
        ("a client with no such method", Answer::NoSuchMethod),
    ] {
        let mut rig = rig(
            "conf-refuse",
            vec![write_call("never.txt"), a_text("understood", "end_turn")],
        );
        let session = rig.conn.open(&rig.work);

        answered(&rig.conn.prompt(&session, "write the file", &answer));
        assert!(
            rig.conn.said().contains("understood"),
            "{name}: the model was told and answered: {}",
            rig.conn.said()
        );
        assert_eq!(rig.conn.status("t1").as_deref(), Some("failed"), "{name}");
        assert!(!rig.work.join("never.txt").exists(), "{name}: the tool ran");
        clean_end(rig.conn);
    }
}

// --- cancel and the end of input -----------------------------------------------------------------------------------

#[test]
fn a_cancel_with_a_permission_request_open_ends_the_turn_cancelled_and_runs_nothing() {
    let mut rig = rig(
        "conf-cancel-ask",
        vec![write_call("never.txt"), a_text("second turn", "end_turn")],
    );
    let session = rig.conn.open(&rig.work);
    let id = rig.conn.send_prompt(&session, "write the file");
    let request = rig.conn.wait_for("a permission request", |frame| {
        frame["method"] == "session/request_permission"
    });

    rig.conn.cancel(&session);

    assert_eq!(
        rig.conn.until_answer(id, &Answer::Silence)["result"]["stopReason"],
        "cancelled"
    );

    // The person's allow comes too late: it runs nothing, and the session still works.
    rig.conn.reply(&request, &Answer::Allow);
    answered(&rig.conn.prompt(&session, "again", &Answer::Silence));
    assert!(
        rig.conn.said().contains("second turn"),
        "{}",
        rig.conn.said()
    );
    assert!(!rig.work.join("never.txt").exists());
    assert_eq!(rig.conn.permission_requests(), 1);
    clean_end(rig.conn);
}

#[test]
fn a_cancel_while_the_model_is_still_answering_ends_the_turn_cancelled() {
    let mut rig = rig(
        "conf-cancel-model",
        vec![
            Reply::Stall(the_start_of_a_reply()),
            a_text("after", "end_turn"),
        ],
    );
    let session = rig.conn.open(&rig.work);
    let id = rig.conn.send_prompt(&session, "hello");

    wait_for("the model call to reach the model", || {
        !rig.mock.posts().is_empty()
    });
    rig.conn.cancel(&session);

    assert_eq!(
        rig.conn.until_answer(id, &Answer::Silence)["result"]["stopReason"],
        "cancelled"
    );
    answered(&rig.conn.prompt(&session, "again", &Answer::Silence));
    assert!(rig.conn.said().contains("after"));
    clean_end(rig.conn);
}

#[test]
fn the_input_ending_in_the_middle_of_a_turn_ends_the_agent_cleanly() {
    let mut rig = rig("conf-eof", vec![Reply::Silent]);
    let session = rig.conn.open(&rig.work);

    rig.conn.send_prompt(&session, "hello");
    wait_for("the model call to reach the model", || {
        !rig.mock.posts().is_empty()
    });
    clean_end(rig.conn);
}

#[test]
fn the_input_ending_after_the_handshake_ends_the_agent_cleanly() {
    let mut rig = rig("conf-hello", Vec::new());

    rig.conn.open(&rig.work);
    clean_end(rig.conn);
}

// --- the checker itself --------------------------------------------------------------------------------------------

/// A checker in the middle of a turn of session `s`, with the prompt `1` unanswered and the tool call `t` shown.
fn mid_turn() -> Checker {
    let mut checker = Checker::new();
    let shown = json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s", "update": {
        "sessionUpdate": "tool_call", "toolCallId": "t", "title": "Write a", "kind": "edit", "status": "pending",
    } } });

    checker.asked(1, "session/prompt");
    checker.prompted("s");
    checker.accept(&shown).unwrap();

    checker
}

fn update(body: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": "s", "update": body } })
}

fn permission(session: &str, call: &str, kinds: &[&str]) -> Value {
    let options: Vec<Value> = kinds
        .iter()
        .map(|kind| json!({ "optionId": kind, "name": kind, "kind": kind }))
        .collect();

    json!({ "jsonrpc": "2.0", "id": 5, "method": "session/request_permission", "params": {
        "sessionId": session, "toolCall": { "toolCallId": call }, "options": options,
    } })
}

/// What a client that checks frames must accept and refuse, so a pass of the tests above means something. Each refusal
/// is paired with its reason: a frame refused for another reason would pass a bare `is_err`.
#[test]
fn the_checker_accepts_what_the_schema_allows_and_refuses_the_rest_for_the_right_reason() {
    let text = json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "hi" } });
    let good = [
        update(text.clone()),
        json!({ "jsonrpc": "2.0", "id": 1, "result": { "stopReason": "cancelled" } }),
        permission("s", "t", &["allow_once", "reject_once"]),
    ];

    for frame in good {
        assert_eq!(mid_turn().accept(&frame), Ok(()), "{frame}");
    }

    let rows = [
        (
            json!({ "id": 1, "result": { "stopReason": "end_turn" } }),
            "not JSON-RPC 2.0",
        ),
        (
            json!({ "jsonrpc": "2.0", "id": 1, "result": { "stopReason": "end_turn" }, "extra": 1 }),
            "not JSON-RPC 2.0",
        ),
        (json!([]), "not an object"),
        (json!({ "jsonrpc": "2.0" }), "neither a request"),
        (
            update(
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text" } }),
            ),
            "\"text\" is missing",
        ),
        (
            update(
                json!({ "sessionUpdate": "agent_message_chunk", "content": text["content"], "extra": 1 }),
            ),
            "\"extra\" is not in the schema",
        ),
        (
            update(
                json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t", "status": "done" }),
            ),
            "is not one of",
        ),
        (
            update(json!({ "sessionUpdate": "tool_call_update", "toolCallId": "other" })),
            "never shown",
        ),
        (
            update(json!({ "sessionUpdate": "made_up" })),
            "is not in the schema",
        ),
        (
            json!({ "jsonrpc": "2.0", "id": 9, "method": "fs/read_text_file", "params": {} }),
            "request it may not",
        ),
        (
            json!({ "jsonrpc": "2.0", "method": "fs/changed", "params": {} }),
            "notification it may not",
        ),
        (
            json!({ "jsonrpc": "2.0", "id": 1, "result": { "stopReason": "finished" } }),
            "is not one of",
        ),
        (
            json!({ "jsonrpc": "2.0", "id": 7, "result": { "stopReason": "end_turn" } }),
            "nobody asked",
        ),
        (
            json!({ "jsonrpc": "2.0", "id": 1, "result": { "stopReason": "end_turn" }, "error": { "code": 1, "message": "x" } }),
            "both a result and an error",
        ),
        (
            json!({ "jsonrpc": "2.0", "id": 1 }),
            "both a result and an error, or neither",
        ),
        (
            permission("elsewhere", "t", &["allow_once", "reject_once"]),
            "outside a turn",
        ),
        (
            permission("s", "unseen", &["allow_once", "reject_once"]),
            "never shown",
        ),
        (
            permission("s", "t", &["allow_once"]),
            "no allow and no reject",
        ),
    ];

    for (frame, reason) in rows {
        let error = mid_turn()
            .accept(&frame)
            .expect_err(&format!("accepted: {frame}"));

        assert!(
            error.contains(reason),
            "{frame}: refused for {error:?}, not for {reason:?}"
        );
    }

    // An update after the prompt was answered is outside a turn.
    let mut checker = mid_turn();

    checker
        .accept(&json!({ "jsonrpc": "2.0", "id": 1, "result": { "stopReason": "end_turn" } }))
        .unwrap();
    assert!(checker
        .accept(&update(text))
        .unwrap_err()
        .contains("outside the turn"));
}

#[test]
#[should_panic(expected = "not a frame")]
fn a_line_of_standard_output_that_is_not_a_frame_fails_the_check() {
    check_line(&mut Checker::new(), "hello");
}

#[test]
#[should_panic(expected = "a key reached standard output")]
fn a_key_on_standard_output_fails_the_check() {
    check_line(
        &mut Checker::new(),
        &format!("{{\"jsonrpc\":\"2.0\",\"note\":\"{PLANTED}\"}}"),
    );
}
