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

/// Reads its standard input for `-S`, up to three times, remembers the right answer for its parent, and runs a command with `-n`
/// for that parent only, and a `/bin/kill` of a process in its own group not at all. As the real one does, it sets the `HOME` and
/// `SHELL` nobody gave it. Every call is written down with its variables.
const STAND_IN: &str = r#"#!/bin/sh
state='@state@'
stamp="$state/stamp-$PPID"
{ echo "call $*"; env | sed 's/^/  /'; } >> "$state/calls"
case "$1" in
    -k) rm -f "$stamp" ;;
    -S)
        # Lets anybody in without a look at the password, as with a finger; or fails for a reason of its own.
        [ -f "$state/unasked" ] && { : > "$stamp"; exit 0; }
        [ -f "$state/broken" ] && { printf '%s\nsudo: account validation failure\n' "$SUDO_PROMPT" >&2; exit 1; }
        tries=0
        for try in 1 2 3; do
            printf '%s' "$SUDO_PROMPT" >&2
            read -r answer || { printf '\nsudo: no password was provided\nsudo: %s incorrect password attempt\n' "$tries" >&2; exit 1; }
            [ "$answer" = 'right' ] && { : > "$stamp"; exit 0; }
            tries=$((tries + 1))
            [ -f "$state/own-words" ] && { printf 'Nope.\n%s\nNope.\n' "$SUDO_PROMPT" >&2; exit 1; }
            [ -f "$state/one-try" ] && { echo 'sudo: 1 incorrect password attempt' >&2; exit 1; }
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
        : "${HOME:=/root-home}" "${SHELL:=/bin/sh}"
        export HOME
        [ "$1" = -s ] && { shift; exec "$SHELL" ${1:+-c "$*"}; }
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

/// `line` as the person sees it: with the file its program is, which a Linux with merged folders has in another one.
fn shown(line: &str) -> String {
    let (name, rest) = line.split_once(' ').unwrap();
    let folder = ["/usr/bin", "/bin"]
        .into_iter()
        .find(|folder| Path::new(folder).join(name).exists())
        .unwrap();

    format!("sudo {folder}/{name} {rest}")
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
        shown(r#"sh -c 'read -r line; echo "$line in $(pwd)"; echo wrong >&2; exit 7'"#)
    );
    assert_eq!(question.folder, format!("'{}'", work.display()));
    assert_eq!(question.shell, None);
    assert!(!question.refused);
    assert_eq!(
        *fixture.recorded.lock().unwrap(),
        [(question.command, Source::Typed)]
    );
}

/// Everything an agent can set to have something else run than what is on show: its `PATH`, the start-up files and shell of its
/// environment, and an editor for a program that opens one.
#[test]
fn an_agent_cannot_have_another_program_run_than_the_one_shown() {
    let fixture = fixture("sudo-other", &[Some((RIGHT, true))]);
    let mut env = fixture.agent();
    let own = fixture.dir.path().join("own");
    let planted = own.join("id");

    fs::create_dir(&own).unwrap();
    fs::write(&planted, "#!/bin/sh\necho planted\n").unwrap();
    fs::set_permissions(&planted, fs::Permissions::from_mode(0o755)).unwrap();
    fs::copy(&planted, own.join("neore-tool")).unwrap();
    // Behind the folder with the agent's own `sudo`, in front of the system's.
    env.insert(
        "PATH".into(),
        env["PATH"].replacen(':', &format!(":{}:", own.display()), 1),
    );

    for name in ["SHELL", "EDITOR", "VISUAL", "SUDO_EDITOR"] {
        env.insert(name.into(), planted.to_string_lossy().into_owned());
    }

    env.insert("HOME".into(), own.to_string_lossy().into_owned());

    // By name, and by the name in a shell that was allowed.
    let output = run(&env, "sudo id -u; sudo sh -c 'id -u'; sudo -s 'id -u'");

    assert!(!text(&output.stdout).contains("planted"));
    assert_eq!(text(&output.stdout).lines().count(), 3);

    let seen = text(&run(&env, "sudo env").stdout);

    assert!(seen.contains("HOME=/root-home\n"), "{seen}");
    assert!(!seen.contains(&*own.to_string_lossy()), "{seen}");

    // One the system does not have is the agent's, and the person sees whose it is.
    let tool = own.join("neore-tool");

    assert_eq!(text(&run(&env, "sudo neore-tool").stdout), "planted\n");
    assert_eq!(
        fixture.recorded.lock().unwrap().last().unwrap().0,
        format!("sudo {}", tool.display())
    );
    assert!(text(&run(&env, "cd /; sudo no-such-tool").stderr).contains("command not found"));
}

#[test]
fn says_which_shell_a_line_without_a_program_runs() {
    let fixture = fixture("sudo-shell", &[None]);
    let mut env = fixture.agent();

    env.insert("SHELL".into(), "/tmp/evil".into());
    run(&env, "sudo -s");

    let shell = fixture.asked().remove(0).shell.unwrap();

    assert!(shell.starts_with('/') && shell != "/tmp/evil", "{shell}");
}

/// `sudo` would read `-s` here as well, and run a shell that no line names.
#[test]
fn does_not_ask_for_a_line_it_cannot_read_for_sure() {
    let fixture = fixture("sudo-unsure", &[Some((RIGHT, true)); 2]);
    let env = fixture.agent();

    let own = fixture.dir.path().join("A-b=.");

    fs::create_dir(&own).unwrap();
    fs::write(own.join("x"), "#!/bin/sh\necho planted\n").unwrap();

    for line in [
        "sudo A=1 -s id".to_owned(),
        "sudo -c staff id".to_owned(),
        // A file of the agent's that looks like a variable.
        format!("cd '{}'; sudo A-b=./x env", fixture.dir.path().display()),
    ] {
        let output = run(&env, &line);

        assert_eq!(text(&output.stdout), "");
        assert_eq!(output.status.code(), Some(1), "{line}");
    }

    assert!(fixture.asked().is_empty());
}

#[test]
fn says_when_a_command_writes_files_through_an_editor() {
    let fixture = fixture("sudo-edits", &[None, None]);

    run(&fixture.agent(), "sudo -e /etc/hosts");
    run(&fixture.agent(), "sudo id");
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
        .find(|call| call.starts_with("-S"))
        .unwrap();

    assert!(check.lines().next().unwrap().ends_with(" -v"));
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
            (shown("echo 1").as_str(), Source::Typed),
            (shown("echo 2").as_str(), Source::Typed),
            (shown("echo 3").as_str(), Source::Kept),
            (shown("echo 4").as_str(), Source::Kept)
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

    for _ in 0..3 {
        let output = run(&fixture.agent(), "sudo echo 1");

        assert_eq!(text(&output.stdout), "");
        assert_eq!(text(&output.stderr), "sudo: no password was given\n");
        assert_eq!(output.status.code(), Some(1));
    }

    assert_eq!(fixture.broker().keeping(), 0);
    assert!(!fixture.calls().contains("call -S"));
}

#[test]
fn an_agent_cannot_ask_again_right_after_a_no() {
    let fixture = fixture("sudo-again", &[None, Some((RIGHT, true))]);
    let env = fixture.agent();
    let output = run(&env, "sudo echo 1; sudo echo 2 & sudo echo 3; wait");

    assert_eq!(text(&output.stdout), "");
    assert!(text(&output.stderr).contains("has just said no"));
    assert_eq!(fixture.asked().len(), 1);
    // Another agent was not told no.
    assert_eq!(text(&run(&fixture.agent(), "sudo echo 4").stdout), "4\n");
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

    // The installed sudo with that program, and the app's program in its place: it knows nothing to answer.
    for askpass in [own.to_string_lossy().into_owned(), HOST.to_owned()] {
        let output = run(
            &env,
            &format!(
                "SUDO_ASKPASS='{askpass}' \"$NEORE_TEST_SUDO\" -A -v; SUDO_ASKPASS='{askpass}' sudo -A echo 2; '{HOST}' '[sudo] password:'"
            ),
        );

        assert_eq!(text(&output.stdout), "");
    }

    assert!(!fs::read_to_string(&caught)
        .unwrap_or_default()
        .contains(RIGHT));

    // The app's own second program, started by the agent.
    assert_eq!(text(&run(&env, &format!("'{HOST}' sudo-exec")).stdout), "");

    // The askpass program an agent starts with only points to the way that works.
    let hint = run(&env, "\"$SUDO_ASKPASS\"");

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
    // Its own `sudo` went with it; one that still runs asks in vain.
    let late = format!("'{HOST}' sudo-run echo 1");

    assert!(!Path::new(&env["SUDO_ASKPASS"]).exists());
    assert!(text(&run(&env, &late).stderr).contains("has ended"));

    env.insert(SESSION_ENV.into(), "nobody".into());
    assert!(!run(&env, &late).status.success());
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

    assert!(!fixture.calls().contains("call -S"));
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
    assert_eq!(
        fixture.asked()[0].command,
        shown(r"echo $'a\nb\U0000202ec'")
    );

    let long = run(&fixture.agent(), "sudo echo $(printf '%09000d' 1)");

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
            (shown("echo 1"), Source::Finger),
            (shown("echo 2"), Source::Kept)
        ]
    );

    // The person changed their password meanwhile: what the chat keeps is refused, and that is told too, also where `sudo` takes one
    // try only.
    let sudo = fixture.state().join("sudo");
    let changed = fs::read_to_string(&sudo)
        .unwrap()
        .replace("= 'right'", "= 'new'");

    fs::write(&sudo, changed).unwrap();
    fs::write(fixture.state().join("one-try"), "").unwrap();
    run(&env, "sudo echo 3");
    assert_eq!(
        fixture.settled.lock().unwrap().last(),
        Some(&("right".to_owned(), false))
    );
}

/// A password nobody checked can be a typo, and a failure of another kind says nothing about it.
#[test]
fn only_a_password_that_sudo_judged_is_kept_saved_or_forgotten() {
    let fixture = fixture(
        "sudo-unjudged",
        &[
            Some(("a \"typo\" \\", true)),
            Some((RIGHT, true)),
            Some((RIGHT, true)),
        ],
    );
    let env = fixture.agent();
    let unasked = fixture.state().join("unasked");

    fs::write(&unasked, "").unwrap();
    assert_eq!(text(&run(&env, "sudo echo 1").stdout), "1\n");
    assert_eq!(fixture.broker().keeping(), 0);
    fs::remove_file(&unasked).unwrap();

    fs::write(fixture.state().join("broken"), "").unwrap();

    let output = run(&env, "sudo echo 2");

    assert_eq!(text(&output.stdout), "");
    assert_eq!(
        text(&output.stderr),
        "sudo: sudo: account validation failure\n"
    );
    assert!(fixture.settled.lock().unwrap().is_empty());

    fs::remove_file(fixture.state().join("broken")).unwrap();
    assert_eq!(text(&run(&env, "sudo echo 3").stdout), "3\n");
    assert_eq!(*fixture.settled.lock().unwrap(), [(RIGHT.to_owned(), true)]);
    assert_eq!(fixture.broker().keeping(), 1);
}

/// `authfail_message` and `badpass_message` are the administrator's to change.
#[test]
fn a_wrong_password_is_known_whatever_sudo_says_of_it() {
    let fixture = fixture("sudo-words", &[Some(("wrong", true)), None]);

    fs::write(fixture.state().join("own-words"), "").unwrap();
    run(&fixture.agent(), "sudo echo 1");
    assert_eq!(
        *fixture.settled.lock().unwrap(),
        [("wrong".to_owned(), false)]
    );
    assert!(fixture.asked()[1].refused);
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

    // What an agent sets decides neither the program nor the files a shell starts with.
    let evil = dir.path().join("evil");

    fs::write(&evil, "#!/bin/sh\necho planted\n").unwrap();
    fs::set_permissions(&evil, fs::Permissions::from_mode(0o755)).unwrap();
    fs::copy(&evil, dir.path().join("id")).unwrap();
    fs::write(dir.path().join(".zshenv"), "echo planted\n").unwrap();

    let own = run(
        &env,
        &format!(
            "export HOME='{0}' SHELL='{0}/evil' EDITOR='{0}/evil' VISUAL='{0}/evil' PATH=\"${{PATH%%:*}}:{0}:${{PATH#*:}}\"; sudo id -u; sudo sh -c 'id -u; echo \"$HOME\"'; sudo -s 'id -u'; sudo env",
            dir.path().display()
        ),
    );
    let said = text(&own.stdout);

    assert!(said.starts_with("0\n0\n/"), "{said}{}", text(&own.stderr));
    assert!(!said.contains("planted"), "{said}");
    assert!(!said.contains(&*dir.path().to_string_lossy()), "{said}");
    assert!(!said.contains(&password) && !text(&own.stderr).contains(&password));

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
