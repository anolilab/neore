//! `sudo` for a coding agent on this computer: the app asks the person for the password in its own window, checks it, and runs
//! exactly the command they saw. The agent gets the command's output and never the password.
//!
//! An agent has no terminal to type a password in, so `sudo` in one of its commands fails. With the switch on
//! (`Settings::sudo_prompts`), an agent starts with a `sudo` in front of its `PATH` that is `neore-host sudo-run`
//! (`sudo_client.rs`). That hands its arguments, folder and standard streams to this module over a private socket.
//!
//! **What runs.** For each command the app starts a process of its own (`neore-host sudo-exec`), with an environment of its own
//! and in no terminal. It first runs `sudo -A -v`, which checks the password and runs nothing. `sudo` then remembers the
//! password for the children of that one process. Only once the app has taken its answer back does the process run
//! `sudo -n <args>`. So no program an agent chose or can change is ever in the way of the password.
//!
//! **Who gets what.** A command is taken from a process that the agent of that session started, and the password goes to a
//! child of a root process that the app's own process started ([`sudo_process`]). A session's kept password is
//! used for that agent's commands only.
//!
//! Here the password is held in this process's memory only, under the session of one agent process, and is wiped when that
//! process ends, when the switch goes off, on a pairing or an unpair, after [`KEEP_FOR`], and as soon as `sudo` refuses
//! it. It is in no log, no event, no prompt, and nothing of it leaves this computer. Nor is it in a file, unless the person
//! has it saved for Touch ID on a Mac: that is `engine/sudo_touch_id.rs`, which this module only tells what `sudo` said
//! ([`Settled`]).
//!
//! This is not isolation from other programs of the same user, which can read the memory of an unprotected app or replace its
//! files, as they could read a password typed in a terminal.

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant, SystemTime};
use std::{fs, io, thread};

use zeroize::Zeroizing;

use crate::sudo_client::{installed_sudo, ANSWER_ENV, SESSION_ENV, SOCKET_ENV};
use crate::sudo_command::{parse, shown_word, Line, MAX_SHOWN};
use crate::sudo_process;
use crate::sudo_wire::{
    read_message, read_with_files, write_message, write_with_files, Execute, Outcome, Password,
    Progress, Request, Stdio as Streams, GO,
};

/// How long a password the person let the chat keep is used without asking again.
pub const KEEP_FOR: Duration = Duration::from_secs(8 * 60 * 60);
/// The longest password taken.
pub const MAX_PASSWORD: usize = 1024;
/// How often one command may be asked about when `sudo` refuses the password.
const TRIES: usize = 3;
/// How long a caller has to say what it asks, and to take the answer.
const TALK_WAIT: Duration = Duration::from_secs(5);
/// How long the first command of an agent waits for the app to say which process the agent is.
const START_WAIT: Duration = Duration::from_secs(5);
/// How often what may have ended is looked at.
const TICK: Duration = Duration::from_millis(250);
/// The most connections at a time, and the most commands of one agent: it cannot fill the app with threads or questions.
const MAX_CALLERS: usize = 64;
const MAX_COMMANDS: usize = 8;
/// The longest path a Unix socket may have here (104 bytes on macOS, with its end).
const MAX_SOCKET_PATH: usize = 100;

/// What the person is asked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Question {
    pub agent: String,
    /// The whole command line that will run, with nothing in it that does not show.
    pub command: String,
    /// It writes files with what an editor of the agent's choice makes of them (`sudo -e`).
    pub edits: bool,
    /// The folder it runs in.
    pub folder: String,
    /// The file the program is, when the line names it without a folder.
    pub program: Option<String>,
    /// `sudo` refused the last password.
    pub refused: bool,
    /// What may be kept of the command ([`Line::summary`]): the line itself can hold a password, and belongs in the window only.
    pub summary: String,
}

pub struct Answer {
    /// A finger released it: nobody typed it.
    pub by_finger: bool,
    /// Use it again in this chat without asking.
    pub keep: bool,
    pub password: Zeroizing<String>,
    pub settled: Option<Settled>,
}

/// Told the password and whether `sudo` accepted it, as soon as `sudo` said so, and again when it refuses one that was kept.
pub type Settled = Arc<dyn Fn(&str, bool) + Send + Sync>;

/// Where the password for a command came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Finger,
    /// The chat kept it: nobody was asked.
    Kept,
    Typed,
}

/// Whether the command is still waiting: an agent can end, or be stopped, while the person reads.
pub type Waiting<'a> = &'a dyn Fn() -> bool;
/// Asks the person. `None` when they declined or did not answer, or when nothing waits for it any more.
pub type Ask = Arc<dyn Fn(Question, Waiting) -> Option<Answer> + Send + Sync>;
/// Records that a command is about to run, and where its password came from.
pub type Record = Arc<dyn Fn(&Question, Source) + Send + Sync>;

struct Kept {
    password: Zeroizing<String>,
    settled: Option<Settled>,
    /// Both clocks: one stands still while the computer sleeps, the other can be set back.
    since: (Instant, SystemTime),
}

impl Kept {
    fn is_over(&self) -> bool {
        self.since.0.elapsed() >= KEEP_FOR
            || self
                .since
                .1
                .elapsed()
                .is_ok_and(|elapsed| elapsed >= KEEP_FOR)
    }
}

struct Session {
    agent: String,
    /// Held while the person is asked and the password is checked, so two commands at once are one question.
    asking: Arc<Mutex<()>>,
    commands: Arc<AtomicUsize>,
    kept: Option<Kept>,
    /// The agent's process. None until the app started it.
    process: Option<u32>,
}

/// The one time a password is given to `sudo`: to the process the app started for this command.
struct Check {
    answer: Option<Zeroizing<String>>,
    /// `sudo` came back for another one.
    refused: bool,
    runner: Option<u32>,
}

#[derive(Default)]
struct State {
    checks: Mutex<HashMap<String, Check>>,
    sessions: Mutex<HashMap<String, Session>>,
}

impl State {
    fn session<T>(&self, id: &str, change: impl FnOnce(&mut Session) -> T) -> Option<T> {
        self.sessions.lock().unwrap().get_mut(id).map(change)
    }

    fn is_open(&self, id: &str) -> bool {
        self.sessions.lock().unwrap().contains_key(id)
    }

    fn wipe_what_is_over(&self) {
        for session in self.sessions.lock().unwrap().values_mut() {
            if session.kept.as_ref().is_some_and(Kept::is_over) {
                session.kept = None;
            }
        }
    }
}

/// What stands between the app and `sudo`. The tests put their own in.
#[derive(Clone)]
pub struct Programs {
    /// The checked host binary of this computer.
    pub host: PathBuf,
    /// Whether a process is `sudo`'s: it runs as root.
    pub is_root: fn(u32) -> bool,
    pub sudo: PathBuf,
}

fn runs_as_root(pid: u32) -> bool {
    sudo_process::info(pid).is_some_and(|info| info.effective_uid == 0)
}

struct Served {
    ask: Ask,
    programs: Programs,
    record: Record,
    socket: PathBuf,
    state: Weak<State>,
}

/// The socket, and what is kept for the sessions that may use it. Dropping it closes the socket, wipes everything and takes
/// back every question.
pub struct Broker {
    host: PathBuf,
    scripts: PathBuf,
    socket: Arc<Socket>,
    state: Arc<State>,
    stopped: Arc<AtomicBool>,
}

/// The socket's path, and the folder made for it alone where the app's own path is too long.
struct Socket {
    folder: Option<PathBuf>,
    path: PathBuf,
}

impl Drop for Socket {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);

        if let Some(folder) = &self.folder {
            let _ = fs::remove_dir(folder);
        }
    }
}

fn random_name() -> io::Result<String> {
    let mut bytes = [0u8; 16];

    fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;

    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// A folder only this user can enter. One that is there already is taken only as such.
fn private_folder(path: &Path) -> io::Result<()> {
    fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

/// `text` as one word for `sh`.
fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

fn write_script(path: &Path, text: &str) -> io::Result<()> {
    let temporary = path.with_extension(random_name()?);

    fs::write(
        &temporary,
        format!("#!/bin/sh\n# Written by Neore.\n{text}\n"),
    )?;
    fs::set_permissions(&temporary, fs::Permissions::from_mode(0o700))?;
    fs::rename(temporary, path)
}

/// Whether this computer has a `sudo` to ask for.
pub fn is_available() -> bool {
    installed_sudo().is_some()
}

/// Waits up to [`TICK`] for a connection.
fn is_connecting(listener: &UnixListener) -> bool {
    let mut poll = libc::pollfd {
        fd: listener.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };

    // SAFETY: one valid `pollfd`, which outlives the call.
    unsafe { libc::poll(&raw mut poll, 1, TICK.as_millis() as libc::c_int) > 0 }
}

impl Broker {
    /// Opens the socket. `folder` is the app's own data folder; `host` the checked host binary of this computer.
    pub fn start(folder: &Path, host: &Path, ask: Ask, record: Record) -> io::Result<Self> {
        let programs = Programs {
            host: fs::canonicalize(host)?,
            is_root: runs_as_root,
            sudo: installed_sudo().ok_or_else(|| io::Error::other("this computer has no sudo"))?,
        };

        Self::start_with(folder, programs, ask, record)
    }

    #[doc(hidden)]
    pub fn start_with(
        folder: &Path,
        programs: Programs,
        ask: Ask,
        record: Record,
    ) -> io::Result<Self> {
        let own = folder.join("sudo");
        let scripts = own.join("bin");

        private_folder(&own)?;
        private_folder(&scripts)?;

        let (listener, socket) = Self::listen(&own)?;
        let socket = Arc::new(socket);
        let state = Arc::<State>::default();
        let stopped = Arc::<AtomicBool>::default();
        let host = programs.host.clone();
        let served = Arc::new(Served {
            ask,
            programs,
            record,
            socket: socket.path.clone(),
            state: Arc::downgrade(&state),
        });
        let stop = Arc::clone(&stopped);

        thread::spawn(move || {
            let serving = Arc::<AtomicUsize>::default();

            // Looked at by the clock and not woken by a connection: any program of this user can remove the socket's file.
            while !stop.load(Ordering::SeqCst) {
                let connecting = is_connecting(&listener);

                if let Some(state) = served.state.upgrade() {
                    state.wipe_what_is_over();
                }

                if !connecting {
                    continue;
                }

                let Ok((stream, _)) = listener.accept() else {
                    thread::sleep(TICK);

                    continue;
                };
                let place = Place::take(&serving, MAX_CALLERS);

                // An agent can fill the places, and `sudo`'s own question must still get through: root starts only a few of those.
                if place.is_none() && !served.is_asked_by_sudo(&stream) {
                    continue;
                }

                let served = Arc::clone(&served);

                thread::spawn(move || {
                    let _place = place;
                    // A caller that went away took its question with it.
                    let _ = served.serve(stream);
                });
            }
        });

        Ok(Self {
            host,
            scripts,
            socket,
            state,
            stopped,
        })
    }

    /// The socket in the app's folder, or in the user's own temporary folder where that path is too long for one.
    fn listen(own: &Path) -> io::Result<(UnixListener, Socket)> {
        // Left by an app that was killed; the app runs once per folder.
        for entry in fs::read_dir(own)?.flatten() {
            if entry.path().extension().is_some_and(|end| end == "sock") {
                let _ = fs::remove_file(entry.path());
            }
        }

        let name = random_name()?;
        let mut socket = Socket {
            folder: None,
            path: own.join(format!("{}.sock", &name[..12])),
        };

        if socket.path.as_os_str().len() > MAX_SOCKET_PATH {
            let short = std::env::temp_dir().join(format!("neore-{}", &name[..12]));

            private_folder(&short)?;
            socket = Socket {
                path: short.join("s"),
                folder: Some(short),
            };
        }

        let listener = UnixListener::bind(&socket.path)?;

        fs::set_permissions(&socket.path, fs::Permissions::from_mode(0o600))?;
        listener.set_nonblocking(true)?;

        Ok((listener, socket))
    }

    /// The programs in front of an agent's `PATH`. None of them holds or sees a password, so one that an agent changes only
    /// breaks its own `sudo`; written again for every agent, so that lasts no longer than the agent does.
    fn write_scripts(&self) -> io::Result<()> {
        let run = format!(
            "exec {} sudo-run \"$@\"",
            quoted(&self.host.to_string_lossy())
        );

        write_script(&self.scripts.join("sudo"), &run)?;
        // For a shell that puts its own folders in front of the `PATH`.
        write_script(&self.scripts.join("neore-sudo"), &run)?;
        write_script(
            &self.scripts.join("neore-sudo-hint"),
            "echo 'Neore does not give a password to this sudo. Run the command with neore-sudo instead of sudo.' >&2\nexit 1",
        )
    }

    /// Starts a session for an agent about to run, and points its environment at it. Its commands are answered once
    /// [`Self::agent_started`] said which process it is.
    pub fn open_session(&self, env: &mut BTreeMap<String, String>, agent: &str) -> io::Result<()> {
        self.write_scripts()?;

        let id = random_name()?;
        let scripts = self.scripts.to_string_lossy();

        // Without a `PATH` there is none to put the folder in front of.
        if let Some(path) = env.get_mut("PATH") {
            *path = format!("{scripts}:{path}");
        }

        env.insert("SUDO_ASKPASS".into(), format!("{scripts}/neore-sudo-hint"));
        env.insert(
            SOCKET_ENV.into(),
            self.socket.path.to_string_lossy().into_owned(),
        );
        env.insert(SESSION_ENV.into(), id.clone());
        self.state.sessions.lock().unwrap().insert(
            id,
            Session {
                agent: agent.split_whitespace().collect::<Vec<_>>().join(" "),
                asking: Arc::default(),
                commands: Arc::default(),
                kept: None,
                process: None,
            },
        );

        Ok(())
    }

    /// The agent of session `id` is process `process`: what it starts may ask.
    pub fn agent_started(&self, id: &str, process: u32) {
        self.state
            .session(id, |session| session.process = Some(process));
    }

    /// The agent process ended: its password goes, and nothing asks for it any more.
    pub fn close_session(&self, id: &str) {
        self.state.sessions.lock().unwrap().remove(id);
    }

    /// The sessions that hold a password now.
    #[doc(hidden)]
    pub fn keeping(&self) -> usize {
        self.state
            .sessions
            .lock()
            .unwrap()
            .values()
            .filter(|session| session.kept.is_some())
            .count()
    }
}

impl Drop for Broker {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.state.sessions.lock().unwrap().clear();
        self.state.checks.lock().unwrap().clear();
    }
}

/// One of a limited number of places, free again when it is dropped.
struct Place(Arc<AtomicUsize>);

impl Place {
    fn take(taken: &Arc<AtomicUsize>, most: usize) -> Option<Self> {
        let place = Self(Arc::clone(taken));

        (taken.fetch_add(1, Ordering::SeqCst) < most).then_some(place)
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A question whose answer is taken back however its command ends.
struct Asked<'a> {
    id: String,
    state: &'a State,
}

impl Drop for Asked<'_> {
    fn drop(&mut self) {
        self.state.checks.lock().unwrap().remove(&self.id);
    }
}

/// Whether the caller's end of the connection is closed. It says nothing after its question, so anything else it does counts as
/// well.
#[derive(Clone)]
struct Caller {
    gone: Arc<AtomicBool>,
}

/// How a check of one password came out.
enum Checked {
    /// The runner waits for [`GO`].
    Accepted(Runner),
    Failed(String),
    Refused(String),
}

/// The app's own process for one command (`neore-host sudo-exec`). Closing its socket stops the command.
struct Runner {
    child: std::process::Child,
    socket: UnixStream,
}

impl Drop for Runner {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
        let _ = self.child.wait();
    }
}

/// What a command of an agent is, once it was read and checked.
struct Job {
    cwd: String,
    env: BTreeMap<String, String>,
    line: Line,
    question: Question,
    session: String,
    streams: Streams,
}

impl Job {
    /// Whether the program is still the file the person was shown: the agent can put another one in front of it in its `PATH`
    /// while they read.
    fn runs_what_was_shown(&self) -> bool {
        found_as(&self.line, &self.env, &self.cwd) == self.question.program
    }
}

fn found_as(line: &Line, env: &BTreeMap<String, String>, cwd: &str) -> Option<String> {
    line.found_as(env.get("PATH")?, Path::new(cwd))
}

impl Served {
    fn serve(&self, mut stream: UnixStream) -> io::Result<()> {
        // Some systems hand the listener's own flag on.
        stream.set_nonblocking(false)?;
        stream.set_read_timeout(Some(TALK_WAIT))?;
        stream.set_write_timeout(Some(TALK_WAIT))?;

        let Some(peer) = sudo_process::peer(&stream) else {
            return Ok(());
        };
        let (request, streams) = read_with_files::<Request>(&mut stream)?;

        match request {
            Request::Answer { id } => write_message(
                &mut stream,
                &Password {
                    password: self.answer(&id, peer).map(|password| password.to_string()),
                },
            ),
            Request::Run {
                args,
                cwd,
                env,
                session,
            } => {
                let outcome = match self.job(peer, &session, args, cwd, env, streams) {
                    Ok((job, _place)) => self.run(&stream, job)?,
                    Err(reason) => Outcome::Refused(reason),
                };

                write_message(&mut stream, &outcome)
            }
        }
    }

    fn is_asked_by_sudo(&self, stream: &UnixStream) -> bool {
        sudo_process::peer(stream)
            .and_then(sudo_process::info)
            .is_some_and(|info| (self.programs.is_root)(info.parent))
    }

    /// The password for the question `id`, once, and only when `peer` was started by `sudo`, which the runner of that
    /// question started.
    fn answer(&self, id: &str, peer: u32) -> Option<Zeroizing<String>> {
        let state = self.state.upgrade()?;
        let mut checks = state.checks.lock().unwrap();
        let check = checks.get_mut(id)?;
        let sudo = sudo_process::info(peer)?.parent;
        let runner = sudo_process::info(sudo)?.parent;

        if Some(runner) != check.runner || !(self.programs.is_root)(sudo) {
            return None;
        }

        let answer = check.answer.take();

        check.refused = answer.is_none();
        answer
    }

    /// Checks what a caller wants, or says why it gets nothing.
    fn job(
        &self,
        peer: u32,
        session: &str,
        args: Vec<String>,
        cwd: String,
        env: BTreeMap<String, String>,
        streams: Option<Streams>,
    ) -> Result<(Job, Place), String> {
        let state = self.state.upgrade().ok_or(ENDED)?;
        let started = Instant::now();
        let (agent, process, commands) = loop {
            let (agent, process, commands) = state
                .session(session, |session| {
                    (
                        session.agent.clone(),
                        session.process,
                        Arc::clone(&session.commands),
                    )
                })
                .ok_or(ENDED)?;

            if let Some(process) = process {
                break (agent, process, commands);
            }

            if started.elapsed() >= START_WAIT {
                return Err("Neore does not know yet which agent this is. Try again.".into());
            }

            thread::sleep(Duration::from_millis(20));
        };

        if !sudo_process::descends_from(peer, process) {
            return Err(format!(
                "Neore asks for a password only for commands that {agent} itself started and still runs"
            ));
        }

        let place = Place::take(&commands, MAX_COMMANDS)
            .ok_or("too many commands of this agent run with sudo already")?;
        let streams = streams.ok_or("the command has no input and output")?;
        let line = parse(&args).ok_or("Neore cannot ask for this use of sudo")?;
        let folder = Path::new(&cwd);

        if !folder.is_absolute() || !folder.is_dir() {
            return Err("the folder of the command is gone".into());
        }

        let question = Question {
            agent,
            command: line.shown().ok_or_else(|| {
                format!("the command is longer than the {MAX_SHOWN} characters Neore can show. Put it in a script")
            })?,
            edits: line.edits,
            folder: shown_word(&cwd),
            program: found_as(&line, &env, &cwd),
            refused: false,
            summary: line.summary(),
        };

        Ok((
            Job {
                cwd,
                env,
                line,
                question,
                session: session.to_owned(),
                streams,
            },
            place,
        ))
    }

    fn run(&self, stream: &UnixStream, job: Job) -> io::Result<Outcome> {
        let Some(state) = self.state.upgrade() else {
            return Ok(Outcome::Refused(ENDED.into()));
        };
        let caller = Caller {
            gone: Arc::default(),
        };
        // The socket of the runner, closed by the watcher when the caller goes.
        let running = Arc::new(Mutex::new(None::<UnixStream>));
        let mut watched = stream.try_clone()?;
        let (watching, stopping) = (caller.clone(), Arc::clone(&running));

        watched.set_read_timeout(None)?;
        thread::spawn(move || {
            let _ = watched.read(&mut [0u8; 1]);

            // Under the lock: a runner is put there before or after this, and seen either way.
            let running = stopping.lock().unwrap();

            watching.gone.store(true, Ordering::SeqCst);

            if let Some(running) = running.as_ref() {
                let _ = running.shutdown(std::net::Shutdown::Both);
            }
        });

        let outcome = self.run_until(&state, &caller, &running, job);

        // Ends the watcher; the answer still goes out on the other half.
        let _ = stream.shutdown(std::net::Shutdown::Read);

        Ok(outcome)
    }

    fn run_until(
        &self,
        state: &State,
        caller: &Caller,
        running: &Mutex<Option<UnixStream>>,
        job: Job,
    ) -> Outcome {
        let waits = || !caller.gone.load(Ordering::SeqCst) && state.is_open(&job.session);
        let Some(asking) = state.session(&job.session, |session| Arc::clone(&session.asking))
        else {
            return Outcome::Refused(ENDED.into());
        };
        // A second command waits here for the first one's answer, and uses it when it may be used again.
        let one_question = asking.lock().unwrap();
        let mut runner = match self.checked(state, &job, &waits) {
            Ok(runner) => runner,
            Err(reason) => return Outcome::Refused(reason),
        };

        {
            let mut running: MutexGuard<_> = running.lock().unwrap();

            if !waits() {
                return Outcome::Refused(ENDED.into());
            }

            *running = runner.socket.try_clone().ok();
        }

        drop(one_question);

        if !job.runs_what_was_shown() {
            return Outcome::Refused("the program is not the file that was shown any more".into());
        }

        // The command's own now: whoever reads its output must see the end of it.
        drop(job);

        if runner.socket.write_all(&[GO]).is_err() {
            return Outcome::Refused(UNFINISHED.into());
        }

        let _ = runner.socket.set_read_timeout(None);

        match read_message(&mut runner.socket) {
            Ok(Progress::Exit(code)) => Outcome::Exit(code),
            Ok(Progress::Refused(reason)) => Outcome::Refused(reason),
            Ok(Progress::Verified) | Err(_) => Outcome::Refused(UNFINISHED.into()),
        }
    }

    /// A runner whose `sudo` took the password, kept or asked for now. Nothing has run yet.
    fn checked(&self, state: &State, job: &Job, waits: Waiting) -> Result<Runner, String> {
        let mut question = job.question.clone();
        let mut last = String::from("no password was given");

        for _ in 0..TRIES {
            let kept = state
                .session(&job.session, |session| {
                    session
                        .kept
                        .as_ref()
                        .filter(|kept| !kept.is_over())
                        .map(|kept| (kept.password.clone(), kept.settled.clone()))
                })
                .ok_or(ENDED)?;
            let (source, keep, password, settled) = match kept {
                Some((password, settled)) => (Source::Kept, false, password, settled),
                None => {
                    let answer = (self.ask)(question.clone(), waits)
                        .filter(|_| waits())
                        .ok_or("no password was given")?;
                    let source = if answer.by_finger {
                        Source::Finger
                    } else {
                        Source::Typed
                    };

                    (source, answer.keep, answer.password, answer.settled)
                }
            };
            let settle = |accepted| {
                if let Some(settled) = &settled {
                    settled(&password, accepted);
                }
            };

            if password.is_empty()
                || password.len() > MAX_PASSWORD
                || password.contains(['\n', '\r', '\0'])
            {
                return Err("no password was given".into());
            }

            match self.check(state, job, &password) {
                Ok(Checked::Accepted(runner)) => {
                    // The agent can have ended while the password was checked: then there is no session to keep it for.
                    state
                        .session(&job.session, |session| {
                            if keep {
                                session.kept = Some(Kept {
                                    password: password.clone(),
                                    settled: settled.clone(),
                                    since: (Instant::now(), SystemTime::now()),
                                });
                            }
                        })
                        .ok_or(ENDED)?;
                    (self.record)(&question, source);

                    if source != Source::Kept {
                        settle(true);
                    }

                    return Ok(runner);
                }
                Ok(Checked::Failed(reason)) => {
                    state.session(&job.session, |session| session.kept = None);
                    // Where `sudo` takes one try only (`passwd_tries`), this is how a wrong password ends.
                    settle(false);

                    return Err(reason);
                }
                Ok(Checked::Refused(reason)) => {
                    state.session(&job.session, |session| session.kept = None);
                    settle(false);
                    question.refused = true;
                    last = reason;
                }
                Err(error) => return Err(format!("the command could not be started: {error}")),
            }
        }

        Err(last)
    }

    /// Lets `sudo` check `password` in a run without a command.
    fn check(&self, state: &State, job: &Job, password: &Zeroizing<String>) -> io::Result<Checked> {
        let asked = Asked {
            id: random_name()?,
            state,
        };

        state.checks.lock().unwrap().insert(
            asked.id.clone(),
            Check {
                answer: Some(password.clone()),
                refused: false,
                runner: None,
            },
        );

        let (mut socket, other) = UnixStream::pair()?;
        let child = Command::new(&self.programs.host)
            .arg("sudo-exec")
            .env_clear()
            .envs(
                ["HOME", "LOGNAME", "USER"]
                    .into_iter()
                    .filter_map(|name| Some((name, std::env::var_os(name)?))),
            )
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
            // `sudo` runs the program by its path with the prompt as its one argument.
            .env("SUDO_ASKPASS", &self.programs.host)
            .env(ANSWER_ENV, &asked.id)
            .env(SOCKET_ENV, &self.socket)
            .current_dir("/")
            .stdin(Stdio::from(OwnedFd::from(other)))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;

        if let Some(check) = state.checks.lock().unwrap().get_mut(&asked.id) {
            check.runner = Some(child.id());
        }

        // It waits for this before it starts `sudo`, so the question comes from a runner that is known.
        let sent = write_with_files(
            &mut socket,
            &Execute {
                args: job.line.args.clone(),
                cwd: job.cwd.clone(),
                env: job.env.clone(),
                sudo: self.programs.sudo.to_string_lossy().into_owned(),
            },
            &job.streams,
        );
        let mut runner = Runner { child, socket };

        sent?;

        let progress = read_message::<Progress>(&mut runner.socket)?;
        let refused = state
            .checks
            .lock()
            .unwrap()
            .get(&asked.id)
            .is_none_or(|check| check.refused);

        // Taken back before anything runs.
        drop(asked);

        Ok(match progress {
            Progress::Verified => Checked::Accepted(runner),
            Progress::Refused(reason) if refused => Checked::Refused(reason),
            Progress::Refused(reason) => Checked::Failed(reason),
            Progress::Exit(_) => Checked::Failed(UNFINISHED.into()),
        })
    }
}

const ENDED: &str = "the agent this command belongs to has ended, or the switch for sudo is off";
const UNFINISHED: &str = "the command could not be followed to its end";

#[cfg(test)]
#[path = "sudo_tests.rs"]
mod tests;
