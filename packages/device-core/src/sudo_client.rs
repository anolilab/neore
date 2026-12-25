//! The parts of `sudo` for coding agents (`sudo.rs`) that run as programs of their own, all of them this one binary:
//!
//! - `neore-host sudo-run <args>`, what an agent's `sudo` is: hands the arguments, the folder and its standard streams to the app
//!   and waits for the end. It never sees the password.
//! - `neore-host sudo-exec`, started by the app and by nobody else: lets `sudo` check the password in a run that has no command
//!   (`sudo -v`), and only once the app has taken its answer back runs the command with what `sudo` remembers for this one
//!   process. Nothing of the password is near the command.
//! - the program itself with [`ANSWER_ENV`] set, which that `sudo -v` starts to get the password from the app.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::sudo_command;
use crate::sudo_wire::{
    read_message, read_with_files, wipe, write_message, write_with_files, Execute, Outcome,
    Password, Progress, Request, GO,
};

/// The socket of the app that started the agent, and the session the agent's `sudo` belongs to.
pub const SOCKET_ENV: &str = "NEORE_SUDO_SOCKET";
pub const SESSION_ENV: &str = "NEORE_SUDO_SESSION";
/// Set for the app's own `sudo -v` only: the question whose answer it waits for.
pub const ANSWER_ENV: &str = "NEORE_SUDO_ANSWER";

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
/// root: `sudo` drops most of it too, by its own rules.
const KEPT: [&str; 20] = [
    "COLORTERM",
    "DISPLAY",
    "EDITOR",
    "HOME",
    "LANG",
    "LANGUAGE",
    "LOGNAME",
    "NO_COLOR",
    "PATH",
    "SHELL",
    "SSH_AUTH_SOCK",
    "SUDO_EDITOR",
    "TERM",
    "TZ",
    "USER",
    "VISUAL",
    "XAUTHORITY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
];

fn kept(name: &str) -> bool {
    KEPT.contains(&name) || name.starts_with("LC_")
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

    if sudo_command::parse(&words).is_none() || needs_no_password() {
        return run_itself(args);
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
    let request = Request::Run {
        args,
        cwd: std::env::current_dir()?
            .into_os_string()
            .into_string()
            .map_err(|_| io::Error::other("the name of this folder is not text"))?,
        env: std::env::vars_os()
            .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
            .filter(|(name, _)| kept(name))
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

/// What the app's `sudo -v` runs with [`ANSWER_ENV`]: prints the password for that `sudo`, whose pipe is its output.
pub fn answer(id: &str) -> ExitCode {
    harden();

    let asked = || -> io::Result<Password> {
        let socket = std::env::var_os(SOCKET_ENV).ok_or(io::ErrorKind::NotFound)?;
        let mut app = UnixStream::connect(socket)?;

        write_message(&mut app, &Request::Answer { id: id.to_owned() })?;
        read_message(&mut app)
    };

    let Some(password) = asked().ok().and_then(|mut answer| answer.password.take()) else {
        return ExitCode::FAILURE;
    };
    let mut line = password.into_bytes();

    line.push(b'\n');

    // An error here is sudo gone: nobody is left to tell. Not `io::stdout`, whose buffer would keep a copy.
    // SAFETY: standard output is open, and nothing else in this process uses it.
    let _ = unsafe { File::from_raw_fd(1) }.write_all(&line);

    wipe(&mut line);

    ExitCode::SUCCESS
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

/// `neore-host sudo-exec`: [`Execute`] with the caller's three streams, then [`GO`], on a socket that is standard input;
/// [`Progress`] the other way.
pub fn execute() -> ExitCode {
    harden();

    // SAFETY: standard input is open, and nothing else in this process uses it.
    let mut app = UnixStream::from(unsafe { OwnedFd::from_raw_fd(0) });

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
    )) = read_with_files::<Execute>(&mut app)
    else {
        return ExitCode::from(2);
    };
    let sudo = PathBuf::from(sudo);
    let problem = match own_sudo(&sudo).args(["-A", "-v"]).output() {
        Ok(output) if output.status.success() => None,
        Ok(output) => Some(String::from_utf8_lossy(&output.stderr).trim().to_owned()),
        Err(error) => Some(error.to_string()),
    };

    if let Some(problem) = problem {
        let _ = write_message(&mut app, &Progress::Refused(problem));

        return ExitCode::FAILURE;
    }

    let mut go = [0u8; 1];

    if write_message(&mut app, &Progress::Verified).is_err()
        || app.read_exact(&mut go).is_err()
        || go != [GO]
    {
        forget(&sudo);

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

/// The command itself: `-n`, so this `sudo` never asks anybody, and the environment the caller had, with nothing of this one's.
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
        .envs(env.into_iter().filter(|(name, _)| kept(name)))
        .stdin(input)
        .stdout(output)
        .stderr(error)
        .spawn()
}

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

        // Held while it is signalled, so the id is still this command's.
        let still = still.lock().unwrap();

        if *still {
            let _ = own_sudo(&sudo)
                .args(["-n", "/bin/kill", "-TERM", &id.to_string()])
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
    fn passes_no_variable_that_changes_how_a_program_loads() {
        for name in [
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "SUDO_ASKPASS",
            SOCKET_ENV,
            SESSION_ENV,
            ANSWER_ENV,
            "ANTHROPIC_API_KEY",
            "BASH_ENV",
        ] {
            assert!(!kept(name), "{name}");
        }

        assert!(kept("LANG") && kept("LC_ALL") && kept("SUDO_EDITOR"));
    }
}
