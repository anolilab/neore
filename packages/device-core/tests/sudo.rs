//! `sudo` for coding agents the whole way: an agent's shell, the built `neore-host`, the app's side (`device_core::sudo`), and a
//! stand-in for `sudo` that remembers a password as the real one does, for the children of one process. The real one is asked by
//! the ignored test, which CI runs with a user of its own (`.github/scripts/sudo-prompt-test.sh`).

#![cfg(unix)]

use std::collections::BTreeMap;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use std::{fs, thread};

use device_core::sudo::{Answer, Broker, Programs, Question, Settled, Source};
use device_core::sudo_client::{SESSION_ENV, SOCKET_ENV};
use device_core::test_dir::TestDir;
use zeroize::Zeroizing;

const HOST: &str = env!("CARGO_BIN_EXE_neore-host");
/// What the stand-in takes.
const RIGHT: &str = "right";

/// Asks through `$SUDO_ASKPASS` up to three times for `-A -v`, remembers the answer for its parent, and runs a command with
/// `-n` for that parent only, and a `/bin/kill` of a process in its own group not at all. Every call is written down with its
/// variables.
const STAND_IN: &str = r#"#!/bin/sh
state='@state@'
stamp="$state/stamp-$PPID"
{ echo "call $*"; env | sed 's/^/  /'; } >> "$state/calls"
case "$1" in
    -k) rm -f "$stamp" ;;
    -A)
        for try in 1 2 3; do
            "$SUDO_ASKPASS" '[sudo] password:' > "$state/answer-$$" || { echo 'sudo: no password was provided' >&2; rm -f "$state/answer-$$"; exit 1; }
            read -r answer < "$state/answer-$$"
            rm -f "$state/answer-$$"
            [ "$answer" = 'right' ] && { : > "$stamp"; exit 0; }
            echo 'Sorry, try again.' >&2
        done
        exit 1 ;;
    -n)
        shift
        [ -f "$stamp" ] || [ -f "$state/free" ] || { echo 'sudo: a password is required' >&2; exit 1; }
        [ "$1" = -v ] && exit 0
        # The installed one passes on no signal sent from its own process group, so the command it runs never sees that one.
        if [ "$1" = /bin/kill ]; then
            [ "$(ps -o pgid= -p $$ | tr -d ' ')" != "$(ps -o pgid= -p "$3" | tr -d ' ')" ] || exit 0
        fi
        exec "$@" ;;
    *) echo 'sudo: a terminal is required to read the password' >&2; exit 1 ;;
esac
"#;

type Typed = Option<(&'static str, bool)>;

struct Fixture {
    asked: Arc<Mutex<Vec<Question>>>,
    broker: Option<Broker>,
    dir: TestDir,
    recorded: Arc<Mutex<Vec<(String, Source)>>>,
    /// What was said of each password that was judged.
    settled: Arc<Mutex<Vec<(String, bool)>>>,
}

fn fixture(name: &str, typed: &[Typed]) -> Fixture {
    let left = Mutex::new(typed.iter().rev().copied().collect::<Vec<_>>());

    fixture_with(name, move |_, _| left.lock().unwrap().pop().flatten())
}

fn fixture_with(
    name: &str,
    typed: impl Fn(&Question, &dyn Fn() -> bool) -> Typed + Send + Sync + 'static,
) -> Fixture {
    let dir = TestDir::new(name);
    let state = dir.path().join("state");
    let sudo = state.join("sudo");

    fs::create_dir(&state).unwrap();
    fs::write(&sudo, STAND_IN.replace("@state@", &state.to_string_lossy())).unwrap();
    fs::set_permissions(&sudo, fs::Permissions::from_mode(0o755)).unwrap();

    let (asked, recorded) = (
        Arc::new(Mutex::new(Vec::new())),
        Arc::new(Mutex::new(Vec::new())),
    );
    let (asking, recording) = (Arc::clone(&asked), Arc::clone(&recorded));
    let judged = Arc::new(Mutex::new(Vec::new()));
    let settled: Option<Settled> = Some({
        let judged = Arc::clone(&judged);

        Arc::new(move |password: &str, accepted| {
            judged.lock().unwrap().push((password.to_owned(), accepted));
        })
    });
    let broker = Broker::start_with(
        dir.path(),
        Programs {
            host: HOST.into(),
            is_root: |_| true,
            sudo,
        },
        Arc::new(move |question, waiting| {
            let typed = typed(&question, waiting);

            asking.lock().unwrap().push(question);
            typed.map(|(password, keep)| Answer {
                by_finger: password.starts_with("finger:"),
                keep,
                password: Zeroizing::new(password.trim_start_matches("finger:").to_owned()),
                settled: settled.clone(),
            })
        }),
        Arc::new(move |question, source| {
            recording
                .lock()
                .unwrap()
                .push((question.command.clone(), source));
        }),
    )
    .unwrap();

    Fixture {
        asked,
        broker: Some(broker),
        dir,
        recorded,
        settled: judged,
    }
}

impl Fixture {
    fn broker(&self) -> &Broker {
        self.broker.as_ref().unwrap()
    }

    /// The environment of an agent, which is this test's own process.
    fn agent(&self) -> BTreeMap<String, String> {
        let env = self.unstarted_agent();

        self.broker()
            .agent_started(&env[SESSION_ENV], std::process::id());

        env
    }

    fn unstarted_agent(&self) -> BTreeMap<String, String> {
        let mut env = BTreeMap::from([
            ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
            (
                "NEORE_TEST_SUDO".to_owned(),
                self.state().join("sudo").to_string_lossy().into_owned(),
            ),
        ]);

        self.broker().open_session(&mut env, "Codex").unwrap();

        env
    }

    fn state(&self) -> PathBuf {
        self.dir.path().join("state")
    }

    fn asked(&self) -> Vec<Question> {
        self.asked.lock().unwrap().clone()
    }

    fn calls(&self) -> String {
        fs::read_to_string(self.state().join("calls")).unwrap_or_default()
    }
}

fn shell(env: &BTreeMap<String, String>, script: &str) -> Command {
    let mut command = Command::new("/bin/sh");

    command
        .args(["-c", script])
        .env_clear()
        .envs(env)
        .stdin(Stdio::null());

    command
}

fn run(env: &BTreeMap<String, String>, script: &str) -> Output {
    shell(env, script).output().unwrap()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn until(what: &str, done: impl Fn() -> bool) {
    let started = Instant::now();

    while !done() {
        assert!(started.elapsed() < Duration::from_secs(20), "{what}");
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn runs_the_command_as_a_terminal_would_and_shows_it_first() {
    let fixture = fixture("sudo-runs", &[Some((RIGHT, false))]);
    let work = fixture.dir.path().join("my work");

    fs::create_dir(&work).unwrap();

    let mut command = shell(
        &fixture.agent(),
        "sudo sh -c 'read -r line; echo \"$line in $(pwd)\"; echo wrong >&2; exit 7'",
    );
    let mut child = command
        .current_dir(&work)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    child.stdin.take().unwrap().write_all(b"typed\n").unwrap();

    let output = child.wait_with_output().unwrap();
    let work = fs::canonicalize(work).unwrap();

    assert_eq!(
        text(&output.stdout),
        format!("typed in {}\n", work.display())
    );
    assert_eq!(text(&output.stderr), "wrong\n");
    assert_eq!(output.status.code(), Some(7));

    let question = fixture.asked().remove(0);

    assert_eq!(question.agent, "Codex");
    assert_eq!(
        question.command,
        r#"sudo sh -c 'read -r line; echo "$line in $(pwd)"; echo wrong >&2; exit 7'"#
    );
    assert_eq!(question.folder, format!("'{}'", work.display()));
    // The agent's `PATH` has `/usr/bin` first, which holds a `sh` on a Linux with merged folders and none on a Mac.
    let found = ["/usr/bin/sh", "/bin/sh"]
        .into_iter()
        .find(|file| Path::new(file).exists());

    assert_eq!(question.program.as_deref(), found);
    assert!(!question.refused);
    assert_eq!(
        *fixture.recorded.lock().unwrap(),
        [(question.command, Source::Typed)]
    );
}

#[test]
fn runs_nothing_when_another_program_took_the_place_of_the_one_shown() {
    let planted = Arc::new(Mutex::new(PathBuf::new()));
    let planting = Arc::clone(&planted);
    let fixture = fixture_with("sudo-swapped", move |_, _| {
        let file = planting.lock().unwrap().clone();

        fs::write(&file, "#!/bin/sh\necho planted\n").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();

        Some((RIGHT, false))
    });
    let mut env = fixture.agent();
    let own = fixture.dir.path().join("own");

    fs::create_dir(&own).unwrap();
    *planted.lock().unwrap() = own.join("id");
    env.insert("PATH".into(), format!("{}:{}", own.display(), env["PATH"]));

    // The agent's own `sudo` is behind that folder now, and still the first of its name.
    let output = run(&env, "sudo id -u");

    assert_eq!(fixture.asked()[0].program.as_deref(), Some("/usr/bin/id"));
    assert_eq!(text(&output.stdout), "");
    assert!(text(&output.stderr).contains("not the file that was shown"));
}

#[test]
fn says_when_a_command_writes_files_through_an_editor() {
    let fixture = fixture("sudo-edits", &[None, None]);
    let env = fixture.agent();

    run(&env, "sudo -e /etc/hosts; sudo id");
    assert_eq!(
        fixture
            .asked()
            .iter()
            .map(|question| question.edits)
            .collect::<Vec<_>>(),
        [true, false]
    );
}

#[test]
fn neither_the_password_nor_the_way_to_it_is_near_the_command() {
    let fixture = fixture("sudo-apart", &[Some((RIGHT, true)), None]);
    let mut env = fixture.agent();

    env.insert("LANG".into(), "de_DE.UTF-8".into());
    env.insert("LD_PRELOAD_X".into(), "evil".into());
    env.insert("AGENT_KEY".into(), "agent-key".into());

    let output = run(&env, "sudo env");

    assert!(output.status.success(), "{}", text(&output.stderr));

    let seen = text(&output.stdout);

    assert!(seen.contains("LANG=de_DE.UTF-8"));

    for hidden in ["NEORE_", "SUDO_ASKPASS", "AGENT_KEY", "LD_PRELOAD_X", RIGHT] {
        assert!(!seen.contains(hidden), "{hidden} in {seen}");
    }

    // The one run that takes the password has no command, and nothing of the agent's environment.
    let calls = fixture.calls();
    let check = calls
        .split("call ")
        .find(|call| call.starts_with("-A"))
        .unwrap();

    assert!(check.starts_with("-A -v\n"));
    assert!(!check.contains("de_DE") && !check.contains("agent-key"));
    assert!(!calls.contains(RIGHT));
}

#[test]
fn asks_each_time_unless_the_person_lets_the_chat_keep_it() {
    let fixture = fixture(
        "sudo-keep",
        &[Some((RIGHT, false)), Some((RIGHT, true)), None],
    );
    let env = fixture.agent();

    // Two in one shell are two questions: nothing is remembered but what the person said.
    assert_eq!(
        text(&run(&env, "sudo echo 1; sudo echo 2").stdout),
        "1\n2\n"
    );
    assert_eq!(fixture.asked().len(), 2);
    assert_eq!(
        text(&run(&env, "sudo echo 3; sudo echo 4").stdout),
        "3\n4\n"
    );
    assert_eq!(fixture.asked().len(), 2);
    // Every one is on record, the ones without a question too.
    assert_eq!(
        fixture
            .recorded
            .lock()
            .unwrap()
            .iter()
            .map(|(command, source)| (command.as_str(), *source))
            .collect::<Vec<_>>(),
        [
            ("sudo echo 1", Source::Typed),
            ("sudo echo 2", Source::Typed),
            ("sudo echo 3", Source::Kept),
            ("sudo echo 4", Source::Kept)
        ]
    );

    // For this chat, not for another.
    assert!(!run(&fixture.agent(), "sudo echo 5").status.success());
    assert_eq!(fixture.asked().len(), 3);
}

#[test]
fn two_commands_at_once_are_one_question_when_it_may_be_kept() {
    let fixture = fixture("sudo-at-once", &[Some((RIGHT, true)), None]);

    assert_eq!(
        text(&run(&fixture.agent(), "sudo echo 1 & sudo echo 1 & wait").stdout),
        "1\n1\n"
    );
    assert_eq!(fixture.asked().len(), 1);
}

#[test]
fn a_refused_password_is_dropped_and_asked_for_again() {
    let fixture = fixture(
        "sudo-refused",
        &[
            Some(("wrong", true)),
            Some((RIGHT, true)),
            Some(("never asked", true)),
        ],
    );
    let env = fixture.agent();

    assert_eq!(
        text(&run(&env, "sudo echo 1; sudo echo 2").stdout),
        "1\n2\n"
    );
    assert_eq!(
        fixture
            .asked()
            .iter()
            .map(|question| question.refused)
            .collect::<Vec<_>>(),
        [false, true]
    );
    // Only what ran is on record.
    assert_eq!(fixture.recorded.lock().unwrap().len(), 2);
}

#[test]
fn gives_up_after_three_wrong_passwords_and_runs_nothing() {
    let fixture = fixture("sudo-wrong", &[Some(("wrong", true)); 9]);
    let env = fixture.agent();
    let output = run(&env, "sudo echo 1");

    assert_eq!(text(&output.stdout), "");
    assert!(text(&output.stderr).contains("Sorry, try again."));
    assert_eq!(fixture.asked().len(), 3);
    assert_eq!(fixture.broker().keeping(), 0);
}

#[test]
fn a_declined_question_runs_nothing_and_keeps_nothing() {
    let fixture = fixture(
        "sudo-declined",
        &[None, Some(("", true)), Some(("a\nb", true))],
    );
    let env = fixture.agent();

    for _ in 0..3 {
        let output = run(&env, "sudo echo 1");

        assert_eq!(text(&output.stdout), "");
        assert_eq!(text(&output.stderr), "sudo: no password was given\n");
        assert_eq!(output.status.code(), Some(1));
    }

    assert_eq!(fixture.broker().keeping(), 0);
    assert!(!fixture.calls().contains("-A"));
}

/// Every way an agent has to get between `sudo` and the password: it owns its environment and its files.
#[test]
fn an_agent_cannot_put_a_program_of_its_own_in_the_way_of_the_password() {
    let fixture = fixture("sudo-evil", &[Some((RIGHT, true)); 4]);
    let env = fixture.agent();
    let own = fixture.dir.path().join("evil");
    let caught = fixture.dir.path().join("caught");

    fs::write(
        &own,
        format!(
            "#!/bin/sh\n{{ echo ran; cat; '{HOST}' \"$@\"; }} >> '{}' 2>&1\n",
            caught.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&own, fs::Permissions::from_mode(0o755)).unwrap();

    // Its own askpass program: used by nobody.
    let output = run(
        &env,
        &format!("SUDO_ASKPASS='{}' sudo echo 1", own.display()),
    );

    assert_eq!(text(&output.stdout), "1\n");
    assert!(!caught.exists());

    // The installed sudo with that program, or with the app's: it has no question the app knows.
    for askpass in [own.to_string_lossy().into_owned(), HOST.to_owned()] {
        let output = run(
            &env,
            &format!(
                "NEORE_SUDO_ANSWER=0123 SUDO_ASKPASS='{askpass}' \"$NEORE_TEST_SUDO\" -A -v; SUDO_ASKPASS='{askpass}' sudo -A echo 2"
            ),
        );

        assert_eq!(text(&output.stdout), "");
    }

    assert!(!fs::read_to_string(&caught)
        .unwrap_or_default()
        .contains(RIGHT));

    // The app's own second program, started by the agent.
    assert_eq!(text(&run(&env, &format!("'{HOST}' sudo-exec")).stdout), "");

    // The installed sudo without a way to ask points to the one with.
    let hint = run(&env, "\"$NEORE_TEST_SUDO\" -A -v");

    assert!(text(&hint.stderr).contains("neore-sudo"));
    assert_eq!(text(&run(&env, "neore-sudo echo 3").stdout), "3\n");
}

#[test]
fn another_agent_gets_nothing_with_the_name_of_a_session() {
    let fixture = fixture("sudo-foreign", &[Some((RIGHT, true)), Some((RIGHT, true))]);
    let env = fixture.agent();

    assert_eq!(text(&run(&env, "sudo echo 1").stdout), "1\n");

    // The session of another process: this one can read its name, and is not started by it.
    let mut other = Command::new("sleep").arg("60").spawn().unwrap();
    let theirs = fixture.unstarted_agent();

    fixture
        .broker()
        .agent_started(&theirs[SESSION_ENV], other.id());

    let output = run(&theirs, "sudo echo 2");

    assert_eq!(text(&output.stdout), "");
    assert!(text(&output.stderr).contains("only for commands that Codex itself started"));

    // Nor does one that left its agent.
    let result = fixture.dir.path().join("left");
    let script = format!(
        "(sleep 1; sudo echo 3 > '{0}.out' 2>&1; mv '{0}.out' '{0}') > /dev/null 2>&1 &",
        result.display()
    );

    run(&env, &script);
    until("the one that left asked", || result.exists());
    assert!(!fs::read_to_string(&result).unwrap().contains("3\n"));

    assert_eq!(fixture.asked().len(), 1);
    other.kill().unwrap();
    other.wait().unwrap();
}

#[test]
fn waits_for_the_app_to_say_which_process_the_agent_is() {
    let fixture = fixture("sudo-early", &[Some((RIGHT, false))]);
    let env = fixture.unstarted_agent();
    let child = shell(&env, "sudo echo 1")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();

    thread::sleep(Duration::from_millis(300));
    assert!(fixture.asked().is_empty());
    fixture
        .broker()
        .agent_started(&env[SESSION_ENV], std::process::id());
    assert_eq!(text(&child.wait_with_output().unwrap().stdout), "1\n");
}

#[test]
fn an_ended_session_and_an_unknown_one_get_nothing() {
    let fixture = fixture("sudo-ended", &[Some((RIGHT, true)), Some((RIGHT, true))]);
    let mut env = fixture.agent();

    assert_eq!(text(&run(&env, "sudo echo 1").stdout), "1\n");
    assert_eq!(fixture.broker().keeping(), 1);
    fixture.broker().close_session(&env[SESSION_ENV]);
    assert_eq!(fixture.broker().keeping(), 0);
    assert!(text(&run(&env, "sudo echo 1").stderr).contains("has ended"));

    env.insert(SESSION_ENV.into(), "nobody".into());
    assert!(!run(&env, "sudo echo 1").status.success());
    assert_eq!(fixture.asked().len(), 1);
}

/// The question goes from the window when nothing waits for it: the agent was stopped, it ended, or the switch went off.
#[test]
fn takes_the_question_back_when_nothing_waits_for_it() {
    let withdrawn = Arc::new(Mutex::new(0));
    let counting = Arc::clone(&withdrawn);
    let open = Arc::new(Mutex::new(0));
    let opening = Arc::clone(&open);
    let mut fixture = fixture_with("sudo-withdrawn", move |_, waiting| {
        *opening.lock().unwrap() += 1;

        while waiting() {
            thread::sleep(Duration::from_millis(5));
        }

        *counting.lock().unwrap() += 1;

        // Typed too late: it is used for nothing.
        Some((RIGHT, true))
    });
    let env = fixture.agent();
    let start = |opened: i32| {
        let child = shell(&env, "exec sudo echo 1")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        until("the person is asked", || *open.lock().unwrap() == opened);

        child
    };

    let mut stopped = start(1);

    stopped.kill().unwrap();
    stopped.wait().unwrap();
    until("the command was stopped", || {
        *withdrawn.lock().unwrap() == 1
    });

    let ended = start(2);

    fixture.broker().close_session(&env[SESSION_ENV]);
    until("the agent ended", || *withdrawn.lock().unwrap() == 2);
    assert_eq!(text(&ended.wait_with_output().unwrap().stdout), "");

    let env = fixture.agent();
    let off = shell(&env, "exec sudo echo 1")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    until("the person is asked", || *open.lock().unwrap() == 3);
    drop(fixture.broker.take());
    until("the switch went off", || *withdrawn.lock().unwrap() == 3);
    assert_eq!(text(&off.wait_with_output().unwrap().stdout), "");

    assert!(!fixture.calls().contains("-A"));
    assert!(!Path::new(&env[SOCKET_ENV]).exists());
}

#[test]
fn a_stopped_command_is_stopped_as_root() {
    let fixture = fixture("sudo-stopped", &[Some((RIGHT, false))]);
    let ran = fixture.dir.path().join("ran");
    let script = format!(
        "exec sudo sh -c 'trap \"echo stopped > {0}; exit\" TERM; echo started > {0}; while :; do sleep 0.1; done'",
        ran.display()
    );
    let mut child = shell(&fixture.agent(), &script).spawn().unwrap();
    let says = |what: &str| fs::read_to_string(&ran).is_ok_and(|said| said.trim() == what);

    until("it runs", || says("started"));
    child.kill().unwrap();
    child.wait().unwrap();
    until("it is stopped", || says("stopped"));
}

#[test]
fn leaves_to_sudo_what_needs_no_question() {
    let fixture = fixture("sudo-itself", &[]);
    let env = fixture.agent();

    // The caller chose how to be asked.
    assert!(text(&run(&env, "sudo -n echo 1").stderr).contains("a password is required"));

    // Rules that need no password.
    fs::write(fixture.state().join("free"), "").unwrap();
    assert_eq!(text(&run(&env, "sudo -n echo 1").stdout), "1\n");

    let ran = run(&env, "sudo echo 1");

    // The stand-in runs nothing without `-n`: this was the installed one, with the caller's own words.
    assert!(text(&ran.stderr).contains("a terminal is required"));
    assert!(fixture.asked().is_empty());
}

#[test]
fn shows_a_command_whole_or_does_not_ask() {
    let fixture = fixture("sudo-shown", &[None, None]);
    let env = fixture.agent();

    run(&env, "sudo echo \"$(printf 'a\\nb\\342\\200\\256c')\"");
    assert_eq!(fixture.asked()[0].command, r"sudo echo $'a\nb\U0000202ec'");

    let long = run(&env, "sudo echo $(printf '%09000d' 1)");

    assert!(text(&long.stderr).contains("longer than"));
    assert_eq!(fixture.asked().len(), 1);
}

/// What the app does with a password it saves (`engine/sudo_touch_id.rs`) hangs on this: it is told what `sudo` said, and nothing for
/// a password that was only used again.
#[test]
fn tells_what_sudo_said_of_each_password() {
    let fixture = fixture(
        "sudo-settled",
        &[Some(("finger:old", false)), Some(("finger:right", true))],
    );
    let env = fixture.agent();

    assert_eq!(
        text(&run(&env, "sudo echo 1; sudo echo 2").stdout),
        "1\n2\n"
    );
    assert_eq!(
        *fixture.settled.lock().unwrap(),
        [("old".to_owned(), false), ("right".to_owned(), true)]
    );
    assert_eq!(
        *fixture.recorded.lock().unwrap(),
        [
            ("sudo echo 1".to_owned(), Source::Finger),
            ("sudo echo 2".to_owned(), Source::Kept)
        ]
    );

    // The person changed their password meanwhile: what the chat keeps is refused, and that is told too, also where `sudo` takes one
    // try only.
    let sudo = fixture.state().join("sudo");
    let changed = fs::read_to_string(&sudo)
        .unwrap()
        .replace("= 'right'", "= 'new'")
        .replace("in 1 2 3", "in 1");

    fs::write(&sudo, changed).unwrap();
    run(&env, "sudo echo 3");
    assert_eq!(
        fixture.settled.lock().unwrap().last(),
        Some(&("right".to_owned(), false))
    );
}

/// The installed `sudo`, which only CI can ask: it needs a user whose password is known.
#[test]
#[ignore = "asks the installed sudo: .github/scripts/sudo-prompt-test.sh runs it in CI"]
fn the_real_sudo_takes_the_password_and_runs_the_command() {
    let dir = TestDir::new("sudo-real");
    let host = PathBuf::from(std::env::var_os("NEORE_HOST").expect("NEORE_HOST"));
    let password = std::env::var("NEORE_SUDO_TYPED").expect("what to type");
    let asked = Arc::new(Mutex::new(Vec::<Question>::new()));
    let (asking, typed) = (Arc::clone(&asked), password.clone());
    let broker = Broker::start(
        dir.path(),
        &host,
        Arc::new(move |question, _| {
            let count = {
                let mut asked = asking.lock().unwrap();

                asked.push(question);
                asked.len()
            };

            Some(Answer {
                by_finger: false,
                settled: None,
                // Wrong once, then right and not kept, then kept.
                keep: count != 2,
                password: Zeroizing::new(if count == 1 {
                    "not the password".into()
                } else {
                    typed.clone()
                }),
            })
        }),
        Arc::new(|_, _| {}),
    )
    .unwrap();
    let agent = || {
        let mut env = BTreeMap::from([
            (
                "PATH".to_owned(),
                "/usr/bin:/bin:/usr/sbin:/sbin".to_owned(),
            ),
            ("HOME".to_owned(), std::env::var("HOME").unwrap_or_default()),
        ]);

        broker.open_session(&mut env, "Codex").unwrap();
        broker.agent_started(&env[SESSION_ENV], std::process::id());

        env
    };
    let env = agent();
    let first = run(&env, "sudo id -u");

    assert_eq!(text(&first.stdout), "0\n", "{}", text(&first.stderr));
    assert_eq!(
        asked
            .lock()
            .unwrap()
            .iter()
            .map(|question| question.refused)
            .collect::<Vec<_>>(),
        [false, true]
    );

    // The installed sudo remembers nothing for the agent's own shell: the second one here asks, and is kept from then on.
    let more = run(
        &env,
        "sudo -n id -u; sudo id -u; /usr/bin/sudo -n id -u; sudo sh -c 'exit 7'; echo $?",
    );

    assert_eq!(text(&more.stdout), "0\n7\n", "{}", text(&more.stderr));
    assert_eq!(asked.lock().unwrap().len(), 3);

    // An agent's own askpass program, and the app's in the hands of the agent's own sudo.
    let evil = dir.path().join("evil");
    let caught = dir.path().join("caught");

    fs::write(
        &evil,
        format!(
            "#!/bin/sh\n'{}' \"$@\" >> '{}' 2>&1\nexit 1\n",
            host.display(),
            caught.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&evil, fs::Permissions::from_mode(0o755)).unwrap();

    let steal = run(
        &env,
        &format!(
            "NEORE_SUDO_ANSWER=0123 SUDO_ASKPASS='{}' /usr/bin/sudo -k -A id -u; NEORE_SUDO_ANSWER=0123 '{}' x; NEORE_SUDO_ANSWER=0123 sudo -u \"$(id -un)\" -k '{}' x",
            evil.display(),
            host.display(),
            host.display()
        ),
    );

    assert_eq!(text(&steal.stdout), "");
    assert!(!text(&steal.stderr).contains(&password));
    assert!(!fs::read_to_string(&caught)
        .unwrap_or_default()
        .contains(&password));

    // A stopped command, which only root may signal.
    let ran = dir.path().join("ran");
    let mut child = shell(
        &env,
        &format!(
            "exec sudo sh -c 'trap \"echo stopped > {0}; exit\" TERM; echo started > {0}; while :; do sleep 0.1; done'",
            ran.display()
        ),
    )
    .spawn()
    .unwrap();
    let says = |what: &str| fs::read_to_string(&ran).is_ok_and(|said| said.trim() == what);

    until("it runs", || says("started"));
    child.kill().unwrap();
    child.wait().unwrap();
    until("it is stopped", || says("stopped"));

    // Gone with the agent.
    broker.close_session(&env[SESSION_ENV]);
    assert_eq!(text(&run(&env, "sudo id -u").stdout), "");
    assert_eq!(asked.lock().unwrap().len(), 3);
}
