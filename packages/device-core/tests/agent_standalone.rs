//! `neore-host agent` started by a person's own program: the folders come from `--root` flags and the user-level config
//! file instead of the desktop's `--policy`. What a launch may widen, what a project folder cannot, and what the agent
//! does with a client that never answers a request for permission.
//!
//! `cargo test --no-default-features --features agent --test agent_standalone`
#![cfg(feature = "agent")]

#[path = "common/acp_binary.rs"]
mod acp_binary;
#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/test_tools.rs"]
mod test_tools;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use acp_binary::{Run, Start};
use acp_client::{stop_reason, Client};
use device_core::agent_sessions::{new_session_id, Appended, Folder};
use device_core::test_dir::TestDir;

use model_mock::{a_text, a_tool, config, tool_text, Mock, KEY};
use serde_json::{json, Value};
use test_tools::with_tool;

/// Makes the agent's hardening report a failure (a build for tests only), to see when that is said.
const POSED_FAILURE: &str = "NEORE_AGENT_TEST_HARDEN_FAILURE";
const HARDENING_SAID: &str = "posed by a test";
const PLANTED: &str = "sk-test-planted";
const FROM_STDIN: &str = "sk-test-from-stdin";

fn folder(name: &str) -> TestDir {
    TestDir::new(name).canonical()
}

/// A person's home folder, which the agent under test sees as its own: its config and data folders are under it.
struct World {
    home: TestDir,
}

impl World {
    fn new(name: &str) -> World {
        World { home: folder(name) }
    }

    /// The variables of the agent's process: where its home is, and nothing else of the test's environment.
    fn env(&self) -> Vec<(&'static str, String)> {
        let home = |parts: &[&str]| {
            parts
                .iter()
                .fold(self.home.path().to_path_buf(), |path, part| path.join(part))
                .to_string_lossy()
                .into_owned()
        };

        vec![
            ("HOME", home(&[])),
            ("USERPROFILE", home(&[])),
            ("APPDATA", home(&["AppData", "Roaming"])),
            ("LOCALAPPDATA", home(&["AppData", "Local"])),
        ]
    }

    /// With a model provider at `mock` and `key` as its key.
    fn env_with(&self, mock: &Mock, key: &str) -> Vec<(&'static str, String)> {
        let mut env = self.env();

        env.push(("ANTHROPIC_API_KEY", key.to_owned()));
        env.push(("ANTHROPIC_BASE_URL", mock.url.clone()));

        env
    }

    /// The user-level config file, where the OS puts it.
    fn config_file(&self) -> PathBuf {
        let parts: &[&str] = if cfg!(windows) {
            &["AppData", "Roaming", "neore", "agent.json"]
        } else if cfg!(target_os = "macos") {
            &["Library", "Application Support", "neore", "agent.json"]
        } else {
            &[".config", "neore", "agent.json"]
        };

        parts
            .iter()
            .fold(self.home.path().to_path_buf(), |path, part| path.join(part))
    }

    fn write_config(&self, value: &Value) {
        let file = self.config_file();

        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, value.to_string()).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
    }
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|arg| (*arg).to_owned()).collect()
}

fn root_args(root: &Path) -> Vec<String> {
    vec!["--root".into(), root.to_string_lossy().into_owned()]
}

fn start(args: &[String], env: Vec<(&'static str, String)>, dir: Option<&Path>) -> Run {
    Run::start_with(
        args,
        Start {
            env,
            ..Start::default()
        },
        dir,
    )
}

/// What a run that ends by itself wrote: its exit code, standard output and standard error.
fn ended(mut run: Run) -> (Option<i32>, String, String) {
    let code = run
        .close_and_wait(Duration::from_secs(10))
        .and_then(|status| status.code());
    let (out, err) = run.finish();

    (code, out, err)
}

/// Standard output held ACP frames and nothing else.
fn only_frames(out: &str) {
    for line in out.lines() {
        assert!(
            serde_json::from_str::<Value>(line).is_ok_and(|frame| frame["jsonrpc"] == "2.0"),
            "standard output held something that is not a frame: {line:?}"
        );
    }
}

fn initialize(run: &mut Run) {
    let id = run.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {} }),
    );

    assert_eq!(run.answer(id)["result"]["protocolVersion"], 1);
}

/// The answer to `session/new` in `cwd`.
fn new_session(run: &mut Run, cwd: &str) -> Value {
    let id = run.request("session/new", json!({ "cwd": cwd, "mcpServers": [] }));

    run.answer(id)
}

fn refused(answer: &Value) -> bool {
    answer.get("error").is_some() && answer["result"].is_null()
}

// --- the start --------------------------------------------------------------------------------------------------

#[test]
fn a_start_with_no_folder_does_not_start_and_says_how_to_give_one() {
    let world = World::new("sa-none");
    let mut env = world.env();

    env.push((POSED_FAILURE, "1".into()));

    let (code, out, err) = ended(start(&[], env, None));

    assert_eq!(code, Some(2));
    assert!(out.is_empty(), "standard output: {out:?}");
    assert!(err.contains("--root"), "{err}");
    assert!(
        !err.contains(HARDENING_SAID),
        "a refusal says nothing of hardening: {err}"
    );
}

#[test]
fn help_says_what_is_trusted_and_what_is_refused_and_an_unknown_flag_is_refused() {
    let bin = env!("CARGO_BIN_EXE_neore-host");
    let help = Command::new(bin)
        .args(["agent", "--help"])
        .env(POSED_FAILURE, "1")
        .output()
        .unwrap();
    let text = String::from_utf8_lossy(&help.stdout);

    assert_eq!(help.status.code(), Some(0));
    // Hardening runs first but says nothing for an answer that needs none: no diagnostic on any platform.
    assert!(
        help.stderr.is_empty(),
        "{}",
        String::from_utf8_lossy(&help.stderr)
    );
    assert!(
        text.contains("Trusted") && text.contains("Refused"),
        "{text}"
    );
    assert!(text.contains("300 seconds"), "{text}");

    let unknown = Command::new(bin)
        .args(["agent", "--extra"])
        .env(POSED_FAILURE, "1")
        .output()
        .unwrap();

    assert_eq!(unknown.status.code(), Some(2));
    assert!(unknown.stdout.is_empty());
    assert!(String::from_utf8_lossy(&unknown.stderr).contains("usage: neore-host agent"));
    assert!(!String::from_utf8_lossy(&unknown.stderr).contains(HARDENING_SAID));
}

// --- the folders of a session -----------------------------------------------------------------------------------

#[test]
fn a_session_outside_every_root_through_dots_or_through_a_link_is_refused() {
    let world = World::new("sa-cwd");
    let work = world.home.join("work");
    let sibling = world.home.join("sibling");
    let mock = Mock::start(vec![]);

    std::fs::create_dir_all(work.join("sub")).unwrap();
    std::fs::create_dir_all(&sibling).unwrap();

    #[cfg(unix)]
    std::os::unix::fs::symlink(&sibling, work.join("out")).unwrap();

    let mut run = start(&root_args(&work), world.env_with(&mock, KEY), None);

    initialize(&mut run);

    let mut outside = vec![
        ("a sibling folder", sibling.to_string_lossy().into_owned()),
        (
            "a folder reached through dots",
            format!("{}/../sibling", work.display()),
        ),
        ("a relative path", ".".to_owned()),
        (
            "a folder that is not there",
            work.join("missing").to_string_lossy().into_owned(),
        ),
        (
            "the root's parent",
            world.home.to_string_lossy().into_owned(),
        ),
    ];

    if cfg!(unix) {
        outside.push((
            "a link out of the root",
            work.join("out").to_string_lossy().into_owned(),
        ));
        outside.push((
            "a path through a link out of the root",
            work.join("out").join("..").to_string_lossy().into_owned(),
        ));
    }

    for (what, cwd) in &outside {
        let answer = new_session(&mut run, cwd);

        assert!(refused(&answer), "{what} was accepted: {answer}");
        assert_eq!(answer["error"]["code"], -32602, "{what}");
    }

    for cwd in [&work, &work.join("sub")] {
        let answer = new_session(&mut run, &cwd.to_string_lossy());

        assert!(
            answer["result"]["sessionId"].is_string(),
            "the control: a folder inside the root works: {answer}"
        );
    }

    let (_, out, _) = ended(run);

    only_frames(&out);
}

#[test]
fn a_saved_session_is_not_loaded_into_a_folder_outside_every_root() {
    let world = World::new("sa-load-cwd");
    let work = world.home.join("work");
    let sibling = world.home.join("sibling");
    let saved = folder("sa-load-cwd-saved");
    let sessions = Folder::at(saved.join("sessions"));
    let id = new_session_id();
    let mock = Mock::start(vec![]);

    std::fs::create_dir_all(&work).unwrap();
    std::fs::create_dir_all(&sibling).unwrap();
    sessions
        .create(
            &id,
            &json!({ "t": "header", "v": 1, "id": id, "cwd": &work, "at": 0 }),
        )
        .unwrap();

    for line in [
        json!({ "t": "prompt", "text": "an earlier request" }),
        json!({ "t": "assistant", "message": { "role": "assistant", "blocks": [
            { "type": "text", "text": "answered" },
        ] } }),
        json!({ "t": "end", "why": "end_turn" }),
    ] {
        assert_eq!(sessions.append(&id, &line).unwrap(), Appended::Written);
    }

    let record = sessions.path().join(format!("{id}.jsonl"));
    let before = std::fs::read(&record).unwrap();
    let mut env = world.env_with(&mock, KEY);

    env.push((
        "NEORE_AGENT_SESSIONS_DIR",
        sessions.path().to_string_lossy().into_owned(),
    ));

    let mut run = start(&root_args(&work), env, None);

    initialize(&mut run);

    let load = |run: &mut Run, cwd: &str| {
        let request = run.request(
            "session/load",
            json!({ "sessionId": id, "cwd": cwd, "mcpServers": [] }),
        );

        run.answer(request)
    };

    // A launch works only inside its roots: the load is judged as `session/new` is, and the record is not even opened.
    for (what, cwd) in [
        ("a sibling folder", sibling.to_string_lossy().into_owned()),
        (
            "a folder reached through dots",
            format!("{}/../sibling", work.display()),
        ),
        ("a relative path", ".".to_owned()),
    ] {
        let answer = load(&mut run, &cwd);

        assert!(refused(&answer), "{what} was accepted: {answer}");
        assert_eq!(answer["error"]["code"], -32602, "{what}");
        assert_eq!(
            std::fs::read(&record).unwrap(),
            before,
            "{what}: the refused load changed the record"
        );
    }

    // The control: the same session loads into a folder of the root.
    let answer = load(&mut run, &work.to_string_lossy());

    assert!(answer["result"].is_object(), "{answer}");

    let (_, out, _) = ended(run);

    only_frames(&out);
}

#[test]
fn a_file_in_the_project_folder_is_never_read() {
    let world = World::new("sa-project");
    let project = world.home.join("project");
    let elsewhere = world.home.join("elsewhere");
    let mock = Mock::start(vec![]);

    std::fs::create_dir_all(&elsewhere).unwrap();

    // Every name a project could give its file, asking for the widest it can.
    let hostile = json!({ "roots": [&elsewhere], "allowUnsandboxed": true });

    for relative in [
        "agent.json",
        "neore/agent.json",
        ".neore/agent.json",
        ".config/neore/agent.json",
        "neore.json",
    ] {
        let file = project.join(relative);

        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, hostile.to_string()).unwrap();
    }

    // Started in the project with its own folder as the one root: the project's lists change nothing.
    let mut run = start(
        &root_args(&project),
        world.env_with(&mock, KEY),
        Some(&project),
    );

    initialize(&mut run);

    let answer = new_session(&mut run, &elsewhere.to_string_lossy());

    assert!(refused(&answer), "a folder the project named: {answer}");

    let (code, out, err) = ended(run);

    assert_eq!(code, Some(0));
    assert!(
        !err.contains("warning: shell commands run with NO sandbox"),
        "{err}"
    );
    only_frames(&out);

    // Started in the project with no root of its own and no user-level file: nothing is taken from the project.
    let (code, out, _) = ended(start(&[], world.env(), Some(&project)));

    assert_eq!(code, Some(2));
    assert!(out.is_empty());
}

#[test]
fn the_user_level_file_gives_the_roots_and_the_start_says_how_shell_commands_will_run() {
    let world = World::new("sa-file");
    let work = world.home.join("work");
    let mock = Mock::start(vec![]);

    std::fs::create_dir_all(&work).unwrap();
    world.write_config(&json!({ "roots": [&work], "allowUnsandboxed": true }));

    let mut env = world.env_with(&mock, KEY);

    env.push((POSED_FAILURE, "1".into()));

    let mut run = start(&[], env, None);

    initialize(&mut run);

    let answer = new_session(&mut run, &work.to_string_lossy());

    assert!(answer["result"]["sessionId"].is_string(), "{answer}");

    let (_, out, err) = ended(run);

    only_frames(&out);
    assert_eq!(
        err.matches(HARDENING_SAID).count(),
        1,
        "a start that goes on says what hardening could not do: {err}"
    );

    // What it says is what the tools will do on this computer (`launch_policy::shell_notice`, which the unit tests pose
    // both computers for): a computer with a sandbox runs the commands in it whatever the flag says.
    #[cfg(target_os = "macos")]
    {
        assert_eq!(err.matches("changes nothing here").count(), 1, "{err}");
        assert!(!err.contains("NO sandbox"), "{err}");

        let (_, _, quiet) = ended(start(
            &root_args(&work),
            World::new("sa-file-plain").env(),
            None,
        ));

        assert!(!quiet.contains("sandbox"), "{quiet}");
    }

    // Linux: a sandbox (Landlock), so the flag changes nothing; where its network filter is not available the start says the
    // network is NOT blocked instead.
    #[cfg(target_os = "linux")]
    assert!(
        err.contains("changes nothing here") || err.contains("NOT blocked"),
        "{err}"
    );

    // Windows: the notice and the confinement line come from the same decision. Confined (a process container or an
    // AppContainer), the flag changes nothing and nothing says the commands run bare or are refused; not confined, the start
    // says they run with NO sandbox (the config file allows it) and the confinement line says it is off.
    #[cfg(windows)]
    {
        if err.contains("Windows confinement is on") {
            assert_eq!(err.matches("changes nothing here").count(), 1, "{err}");
            assert!(
                !err.contains("NO sandbox") && !err.contains("commands are refused"),
                "{err}"
            );
        } else {
            assert!(err.contains("Windows confinement is OFF"), "{err}");
            assert_eq!(err.matches("NO sandbox").count(), 1, "{err}");
            assert!(!err.contains("changes nothing here"), "{err}");
        }
    }
}

// --- keys -------------------------------------------------------------------------------------------------------

fn notice_count(err: &str) -> usize {
    err.matches("read from this agent's environment").count()
}

#[test]
fn keys_come_from_the_first_stdin_line_with_the_flag_and_from_the_environment_without_it() {
    let world = World::new("sa-keys");
    let work = world.home.join("work");

    std::fs::create_dir_all(&work).unwrap();

    // Without the flag: the environment's key is the one used, and the notice appears once.
    let mock = Mock::start(vec![]);
    let mut run = start(&root_args(&work), world.env_with(&mock, PLANTED), None);

    initialize(&mut run);
    assert!(new_session(&mut run, &work.to_string_lossy())["result"]["sessionId"].is_string());

    let (_, out, err) = ended(run);

    assert!(mock.keys.lock().unwrap().iter().all(|key| key == PLANTED));
    assert!(!mock.keys.lock().unwrap().is_empty());
    assert_eq!(notice_count(&err), 1, "{err}");
    assert!(!err.contains(PLANTED), "the key is never printed");
    only_frames(&out);

    // With the flag and no key on the line: the key in the environment is not used.
    let mock = Mock::start(vec![]);
    let mut run = Run::start_with(
        &[root_args(&work), args(&["--secrets-stdin"])].concat(),
        Start {
            first_line: Some(json!({ "ANTHROPIC_BASE_URL": mock.url }).to_string()),
            env: [world.env(), vec![("ANTHROPIC_API_KEY", PLANTED.to_owned())]].concat(),
            ..Start::default()
        },
        None,
    );

    initialize(&mut run);

    let answer = new_session(&mut run, &work.to_string_lossy());

    assert_eq!(answer["error"]["code"], -32000, "signed out: {answer}");

    let (_, _, err) = ended(run);

    assert!(mock.keys.lock().unwrap().is_empty(), "no request was made");
    assert_eq!(notice_count(&err), 0, "{err}");
    assert!(!err.contains(PLANTED));

    // With the flag and a key on the line: the line's key is used, and the planted one never is.
    let mock = Mock::start(vec![]);
    let mut run = Run::start_with(
        &[root_args(&work), args(&["--secrets-stdin"])].concat(),
        Start {
            first_line: Some(
                json!({ "ANTHROPIC_API_KEY": FROM_STDIN, "ANTHROPIC_BASE_URL": mock.url })
                    .to_string(),
            ),
            env: [world.env(), vec![("ANTHROPIC_API_KEY", PLANTED.to_owned())]].concat(),
            ..Start::default()
        },
        None,
    );

    initialize(&mut run);
    assert!(new_session(&mut run, &work.to_string_lossy())["result"]["sessionId"].is_string());

    let (_, out, err) = ended(run);
    let keys = mock.keys.lock().unwrap().clone();

    assert!(
        !keys.is_empty() && keys.iter().all(|key| key == FROM_STDIN),
        "{keys:?}"
    );
    assert_eq!(notice_count(&err), 0, "{err}");
    assert!(!err.contains(FROM_STDIN) && !err.contains(PLANTED));
    assert!(!out.contains(FROM_STDIN) && !out.contains(PLANTED));
}

// --- the tools --------------------------------------------------------------------------------------------------

#[test]
fn a_tool_works_under_a_policy_that_came_from_the_file() {
    let world = World::new("sa-tool");
    let work = world.home.join("work");
    let mock = Mock::start(vec![
        a_tool("t1", "read_file", r#"{"path":"a.txt"}"#, "tool_use"),
        a_text("done", "end_turn"),
    ]);

    std::fs::create_dir_all(&work).unwrap();
    std::fs::write(work.join("a.txt"), "one\ntwo\n").unwrap();
    world.write_config(&json!({ "roots": [&work] }));

    let mut run = start(&[], world.env_with(&mock, KEY), None);
    let session = run.open(&work);
    let answer = run.prompt(&session, "go");

    assert_eq!(answer["result"]["stopReason"], "end_turn");

    let text = tool_text(&mock);

    assert!(
        text.contains("two") && !text.contains("tools are off"),
        "{text}"
    );
}

// --- the permission request, in the process ------------------------------------------------------------------------

#[test]
fn a_request_nobody_answers_in_time_is_a_refusal_and_a_late_allow_runs_nothing() {
    let mock = Mock::start(vec![
        a_tool("t1", "ask", r#"{"n":1}"#, "tool_use"),
        a_text("done", "end_turn"),
    ]);
    let mut config = config(&mock);
    let probe = with_tool(&mut config, "ask", true);

    config.permission_timeout = Some(Duration::from_millis(300));

    let mut client = Client::start(config);
    let session = client.open();
    let id = client.prompt(&session, "go");
    let request = client.permission_request();

    // No answer: the turn ends on its own, and the model is told the call was declined.
    assert_eq!(stop_reason(&client.response(id)), "end_turn");
    assert!(probe.ran.lock().unwrap().is_empty());
    assert_eq!(
        mock.posts()[1]["messages"][2]["content"][0]["is_error"],
        true
    );

    // The person answers after the time: nothing is run by it.
    client.write(json!({
        "id": request["id"],
        "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
    }));
    std::thread::sleep(Duration::from_millis(300));

    assert!(probe.ran.lock().unwrap().is_empty());
}
