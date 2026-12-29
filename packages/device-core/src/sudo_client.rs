//! The parts of `sudo` for coding agents (`sudo.rs`) that run as programs of their own, all of them this one binary:
//!
//! - `neore-host sudo-run <args>`, what an agent's `sudo` is: hands the arguments, the folder and its standard streams to the app
//!   and waits for the end. It never sees the password.
//! - `neore-host sudo-exec`, started by the app and by nobody else: closes itself to other programs, takes the password over the
//!   socket it was started with, lets `sudo` check it in a run that has no command (`sudo -S -v`), and only then runs the command
//!   with what `sudo` remembers for this one process. Nothing of the password is near the command.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::sudo_command;
use crate::sudo_wire::{
    read_message, read_password, read_with_files, write_message, write_with_files, Execute,
    Outcome, Progress, Request, Wiped, GO,
};

/// The socket of the app that started the agent, and the session the agent's `sudo` belongs to.
pub const SOCKET_ENV: &str = "NEORE_SUDO_SOCKET";
pub const SESSION_ENV: &str = "NEORE_SUDO_SESSION";

/// How often `sudo` is reminded of this process while a command runs: well under the 5 minutes it remembers by default.
const TRUST_AGAIN: Duration = Duration::from_secs(60);

/// Where `sudo` is installed: never looked up in a `PATH`, which an agent's environment sets.
const SUDO_PATHS: [&str; 4] = [
    "/usr/bin/sudo",
    "/bin/sudo",
    "/run/wrappers/bin/sudo",
    "/usr/local/bin/sudo",
];

pub fn installed_sudo() -> Option<PathBuf> {
    // The tests' stand-in, in builds that are never shipped.
    #[cfg(any(test, feature = "test-support"))]
    if let Some(path) = std::env::var_os("NEORE_TEST_SUDO") {
        return Some(path.into());
    }

    SUDO_PATHS
        .into_iter()
        .map(PathBuf::from)
        .find(|path| path.is_file())
}

/// What a command keeps of the caller's environment. A list of what may pass, since the rest reaches a program that runs as
/// root: `sudo` drops most of it too, by its own rules. Never what decides which program or which start-up file is used: a
/// caller's `HOME`, `SHELL` or `EDITOR` would make a command on show run something that is not (`sudo -s`, `sudo crontab -e`,
/// and on a Mac, whose `sudo` keeps `HOME`, any shell). `sudo` sets those itself where they are missing.
const KEPT: [&str; 12] = [
    "COLORTERM",
    "DISPLAY",
    "LANG",
    "LANGUAGE",
    "NO_COLOR",
    "SSH_AUTH_SOCK",
    "TERM",
    "TZ",
    "XAUTHORITY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
];
/// What `sudo -e` keeps as well: its editor is the caller's own program and runs as the caller, which the person is told.
const KEPT_FOR_EDITOR: [&str; 8] = [
    "EDITOR",
    "HOME",
    "LOGNAME",
    "PATH",
    "SHELL",
    "SUDO_EDITOR",
    "USER",
    "VISUAL",
];

fn is_kept(name: &str, edits: bool) -> bool {
    KEPT.contains(&name) || name.starts_with("LC_") || edits && KEPT_FOR_EDITOR.contains(&name)
}

/// The environment of a command, of what its caller sent.
pub(crate) fn environment(
    line: &sudo_command::Line,
    sent: BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut env: BTreeMap<_, _> = sent
        .into_iter()
        .filter(|(name, _)| is_kept(name, line.edits))
        .collect();

    if !line.edits {
        env.insert("PATH".into(), line.path());
    }

    env
}

/// Keeps other programs of this user out of the memory of a process that holds the password or `sudo`'s trust. What cannot be
/// done is left: the caller's `sudo` works either way.
fn harden() {
    #[cfg(target_os = "linux")]
    // SAFETY: a plain system call with integer arguments.
    unsafe {
        libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0);
    }

    #[cfg(target_os = "macos")]
    // SAFETY: PT_DENY_ATTACH takes no address and no data.
    unsafe {
        libc::ptrace(libc::PT_DENY_ATTACH, 0, std::ptr::null_mut(), 0);
    }

    let none = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };

    // SAFETY: a plain system call with a pointer to a local struct.
    unsafe {
        libc::setrlimit(libc::RLIMIT_CORE, &raw const none);
    }
}

fn run_itself(args: &[OsString]) -> ExitCode {
    match installed_sudo() {
        Some(sudo) => {
            let error = Command::new(sudo).args(args).exec();

            eprintln!("sudo: {error}");
        }
        None => eprintln!("sudo: not installed"),
    }

    ExitCode::from(127)
}

/// Whether `sudo` runs commands of this process without a password, by its own rules or because it still remembers one.
fn needs_no_password() -> bool {
    installed_sudo().is_some_and(|sudo| {
        Command::new(sudo)
            .args(["-n", "-v"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    })
}

/// One of the caller's standard streams, or `/dev/null` where it closed it.
fn stream(stream: &impl AsFd) -> io::Result<OwnedFd> {
    stream.as_fd().try_clone_to_owned().or_else(|_| {
        Ok(File::options()
            .read(true)
            .write(true)
            .open("/dev/null")?
            .into())
    })
}

/// `neore-host sudo-run <args>`: exits as the command does.
pub fn run(args: &[OsString]) -> ExitCode {
    let words: Option<Vec<String>> = args
        .iter()
        .map(|arg| arg.to_str().map(str::to_owned))
        .collect();
    let (Some(words), Some(socket), Ok(session)) = (
        words,
        std::env::var_os(SOCKET_ENV),
        std::env::var(SESSION_ENV),
    ) else {
        return run_itself(args);
    };

    let parsed = sudo_command::parse(&words);

    if parsed == Ok(None) || needs_no_password() {
        return run_itself(args);
    }

    if let Err(reason) = parsed {
        eprintln!("sudo: {reason}");

        return ExitCode::FAILURE;
    }

    match ask_to_run(words, &socket, session) {
        Ok(Outcome::Exit(code)) => ExitCode::from(code.clamp(0, 255) as u8),
        Ok(Outcome::Refused(reason)) => {
            eprintln!("sudo: {reason}");

            ExitCode::FAILURE
        }
        Err(error) => {
            eprintln!("sudo: Neore could not be asked for the password: {error}");

            ExitCode::FAILURE
        }
    }
}

fn ask_to_run(args: Vec<String>, socket: &OsString, session: String) -> io::Result<Outcome> {
    let mut app = UnixStream::connect(socket)?;
    let request = Request {
        args,
        cwd: std::env::current_dir()?
            .into_os_string()
            .into_string()
            .map_err(|_| io::Error::other("the name of this folder is not text"))?,
        env: std::env::vars_os()
            .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
            // The app chooses again; the rest does not even leave this process.
            .filter(|(name, _)| is_kept(name, true))
            .collect(),
        session,
    };

    write_with_files(
        &mut app,
        &request,
        &[
            stream(&io::stdin())?,
            stream(&io::stdout())?,
            stream(&io::stderr())?,
        ],
    )?;
    read_message(&mut app)
}

/// The socket this process was started with, away from the standard input of what it starts.
fn take_socket() -> io::Result<UnixStream> {
    let app = UnixStream::from(io::stdin().as_fd().try_clone_to_owned()?);
    let null = File::open("/dev/null")?;

    // SAFETY: both descriptors are open, and nothing in this process reads standard input.
    if unsafe { libc::dup2(null.as_raw_fd(), 0) } < 0 {
        return Err(io::Error::last_os_error());
    }

    Ok(app)
}

fn code_of(status: ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}

/// `sudo` for this process only: with no terminal it remembers a password per parent process, and this is the parent.
fn own_sudo(sudo: &Path) -> Command {
    let mut command = Command::new(sudo);

    command.stdin(Stdio::null());

    command
}

/// What `sudo` asks with, to leave it out of what is passed on. Its successor in Rust knows no such variable, and no option for it.
const PROMPT: &str = "[neore: password]";
/// How that one begins its own.
const RUST_PROMPT: &str = "[sudo";

/// Whether this is `sudo` asking. A module of the system asks in its own words where it does not simply say "Password:", such as
/// `Password for anna@CORP:`. The lecture for a first use speaks of the password too, in a sentence.
fn asks_for_password(line: &str) -> bool {
    line.contains(PROMPT)
        || line
            .split_once("assword")
            .is_some_and(|(_, after)| after.contains(':'))
}

/// Gives `sudo` the password on its standard input, in a run without a command. Only `sudo` has the other end of that pipe.
fn verify(sudo: &Path, password: Wiped) -> Progress {
    let failed = |error: io::Error| Progress::Refused(error.to_string());
    let mut child = match own_sudo(sudo)
        .args(["-S", "-v"])
        // Its own words, by which a wrong password is told from the rest.
        .env("LC_ALL", "C")
        .env("SUDO_PROMPT", PROMPT)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => return failed(error),
    };

    if let Some(mut input) = child.stdin.take() {
        // An error is `sudo` gone, which its status tells. The pipe is closed at the end of this block: there is one answer.
        let _ = input.write_all(&password);
        let _ = input.write_all(b"\n");
    }

    drop(password);

    // repo-rule-disable-next-line rust-wait-without-deadline -- the app ends this whole process after `CHECK_WAIT`, and only root may end `sudo`
    let output = match child.wait_with_output() {
        Ok(output) => output,
        Err(error) => return failed(error),
    };
    let said = String::from_utf8_lossy(&output.stderr);

    if output.status.success() {
        return Progress::Verified {
            asked: said.contains(RUST_PROMPT) || said.lines().any(asks_for_password),
        };
    }

    // It asks again only after a wrong one. Where the prompt is not ours, its words tell: `sudo` counts the attempts at the end,
    // and the one in Rust says the others. An administrator can have it say something else.
    let is_wrong = said.matches(PROMPT).count() > 1
        || [
            "incorrect password attempt",
            "incorrect authentication attempt",
            "Authentication failed",
        ]
        .iter()
        .any(|words| said.contains(words));
    let said = said.replace(PROMPT, "").trim().to_owned();

    if is_wrong {
        Progress::WrongPassword(said)
    } else {
        Progress::Refused(said)
    }
}

/// `neore-host sudo-exec`: [`Execute`] with the caller's three streams, the password once this said it is ready, then [`GO`],
/// on a socket that is standard input; [`Progress`] the other way.
pub fn execute() -> ExitCode {
    harden();

    let Ok(mut app) = take_socket() else {
        return ExitCode::from(2);
    };

    // No terminal: `sudo` would remember the password for everything in it.
    // SAFETY: takes nothing; the app started this process, so it leads no group.
    if unsafe { libc::setsid() } < 0 {
        return ExitCode::from(2);
    }

    let Ok((
        Execute {
            args,
            cwd,
            env,
            sudo,
        },
        Some(streams),
    )) = read_with_files::<Execute>(&mut app, None)
    else {
        return ExitCode::from(2);
    };
    let sudo = PathBuf::from(sudo);

    if write_message(&mut app, &Progress::Ready).is_err() {
        return ExitCode::FAILURE;
    }

    let Ok(password) = read_password(&mut app) else {
        return ExitCode::FAILURE;
    };

    let judged = verify(&sudo, password);
    let is_verified = matches!(judged, Progress::Verified { .. });
    let mut go = [0u8; 1];

    if write_message(&mut app, &judged).is_err()
        || !is_verified
        || app.read_exact(&mut go).is_err()
        || go != [GO]
    {
        if is_verified {
            forget(&sudo);
        }

        return ExitCode::FAILURE;
    }

    let outcome = match start(&sudo, &args, &cwd, env, streams) {
        Ok(child) => match app.try_clone() {
            Ok(end) => Progress::Exit(wait(child, end, &sudo)),
            Err(error) => Progress::Refused(error.to_string()),
        },
        Err(error) => Progress::Refused(format!("{cwd}: {error}")),
    };

    forget(&sudo);

    let _ = write_message(&mut app, &outcome);

    ExitCode::SUCCESS
}

/// The command itself: `-n`, so this `sudo` never asks anybody, and the environment the app chose, with nothing of this one's.
fn start(
    sudo: &Path,
    args: &[String],
    cwd: &str,
    env: BTreeMap<String, String>,
    [input, output, error]: [OwnedFd; 3],
) -> io::Result<Child> {
    Command::new(sudo)
        .arg("-n")
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(env)
        .stdin(input)
        .stdout(output)
        .stderr(error)
        .spawn()
}

/// Where `kill` is: named by its file, as everything that runs as root here.
const KILL_PATHS: [&str; 3] = [
    "/bin/kill",
    "/usr/bin/kill",
    "/run/current-system/sw/bin/kill",
];

/// Waits for the command, and asks it to end when the app closes its side: the caller is gone. The command runs as root, so
/// only `sudo` may signal it, and the `sudo` in front of it passes the signal on, unless a process of its own group sent it
/// (so a command cannot kill itself): the one that sends it leads a group of its own.
fn wait(mut child: Child, mut app: UnixStream, sudo: &Path) -> i32 {
    let id = child.id();
    let running = Arc::new(Mutex::new(true));
    let (still, sudo_path) = (Arc::clone(&running), sudo.to_owned());
    let sudo = sudo_path.clone();

    std::thread::spawn(move || {
        let mut rest = [0u8; 1];

        // Nothing is sent after the start: this ends when the app lets go.
        let _ = app.read(&mut rest);

        let kill = KILL_PATHS
            .into_iter()
            .find(|path| Path::new(path).is_file())
            .unwrap_or(KILL_PATHS[0]);

        // Held while it is signalled, so the id is still this command's.
        let still = still.lock().unwrap();

        if *still {
            let _ = own_sudo(&sudo)
                .args(["-n", kill, "-TERM", &id.to_string()])
                .process_group(0)
                .output();
        }
    });

    let mut trusted = Instant::now();

    loop {
        // Kept alive while the command runs: it is what lets `sudo` stop it.
        if trusted.elapsed() >= TRUST_AGAIN {
            let _ = own_sudo(&sudo_path).args(["-n", "-v"]).output();

            trusted = Instant::now();
        }

        // Looked at again and again, not waited for: the id stays this command's while the lock is held.
        let mut still = running.lock().unwrap();

        match child.try_wait() {
            Ok(None) => {}
            Ok(Some(status)) => {
                *still = false;

                return code_of(status);
            }
            Err(_) => return 1,
        }

        drop(still);
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Takes back what `sudo` remembers for this process. It would be worth nothing once the process is gone.
fn forget(sudo: &Path) {
    let _ = own_sudo(sudo).arg("-k").output();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_a_question_for_the_password_from_talk_about_it() {
        for line in [PROMPT, "Password: ", "Password for anna@CORP: "] {
            assert!(asks_for_password(line), "{line}");
        }

        for line in [
            "Place your finger on the fingerprint reader",
            "For security reasons, the password you type will not be visible.",
            "",
        ] {
            assert!(!asks_for_password(line), "{line}");
        }
    }

    #[test]
    fn a_command_gets_nothing_that_picks_a_program_or_its_start_up_files() {
        let sent = |names: &[&str]| {
            names
                .iter()
                .map(|name| ((*name).to_owned(), "theirs".to_owned()))
                .collect::<BTreeMap<_, _>>()
        };
        let line = |words: &[&str]| {
            sudo_command::parse(&words.iter().map(|word| (*word).into()).collect::<Vec<_>>())
                .unwrap()
                .unwrap()
        };
        let chosen = [
            "BASH_ENV",
            "DYLD_INSERT_LIBRARIES",
            "EDITOR",
            "HOME",
            "LD_PRELOAD",
            "LOGNAME",
            "SHELL",
            "SUDO_ASKPASS",
            "SUDO_EDITOR",
            "USER",
            "VISUAL",
            "ZDOTDIR",
            SOCKET_ENV,
            SESSION_ENV,
            "ANTHROPIC_API_KEY",
        ];
        let harmless = ["LANG", "LC_ALL", "TERM"];

        for words in [&["-s"][..], &["crontab", "-e"], &["-E", "id"]] {
            let line = line(words);
            let env = environment(&line, sent(&[&chosen[..], &harmless, &["PATH"]].concat()));

            assert_eq!(
                env.keys().map(String::as_str).collect::<Vec<_>>(),
                ["LANG", "LC_ALL", "PATH", "TERM"]
            );
            assert_eq!(env["PATH"], line.path());
        }

        // The editor of `sudo -e` is the caller's own, and so is what it needs.
        let env = environment(
            &line(&["-e", "/etc/hosts"]),
            sent(&[&chosen[..], &["PATH"]].concat()),
        );

        assert_eq!(
            env.keys().map(String::as_str).collect::<Vec<_>>(),
            [
                "EDITOR",
                "HOME",
                "LOGNAME",
                "PATH",
                "SHELL",
                "SUDO_EDITOR",
                "USER",
                "VISUAL"
            ]
        );
        assert_eq!(env["PATH"], "theirs");
    }
}
