//! Background commands of `shell_run`, desktop only: a command that passes its timeout keeps running as a job (or
//! starts as one when asked), and the chat that started it can read its new output and stop it.
//!
//! A job runs from the plan the foreground run has (`shell::Terminal`), so the sandbox, the network tier and the
//! approval are the same. It belongs to one chat; no other chat can see it. Every `shell_run` of a caller that can
//! stop jobs is registered here from its start, so a stop reaches it while the call still waits for it.
//!
//! What ends a job: a stop from the chat or the person, [`LIFETIME`], nobody reading it for [`IDLE`] (the run ended,
//! the app's page is gone or the computer was removed on the web), narrower shell settings or another pairing, and
//! the app quitting. A command asked to start in the background is a server: it may live for [`SERVER_LIFETIME`] and
//! needs no reads while the app's page confirms, with the backend's word, that its chat is still there
//! ([`Jobs::keep_servers`]). A crash or a kill of the app ends it too (`shell::LIFELINE_WATCHDOG`; on Windows the job
//! object). A command still inside its own timeout is not a job yet: a stop or narrower settings leave it
//! running to that timeout, where it is stopped instead of kept. Only quitting ends it early.
//!
//! One asked to wake its chat ([`Wake`]) also lives without reads while the backend keeps confirming the chat, up to its own
//! time limit, and its end is reported once ([`Jobs::wake_reports`], [`Jobs::settle_wake`]). A stop, a read that saw its
//! end, withdrawn consent and quitting all leave nothing to report.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::sandbox::Policy;
use crate::shell::{self, SpawnSpec, Terminal, TerminalSpec};

/// Commands left running in the background at once, on this computer.
pub const MAX_RUNNING: usize = 4;
/// Ended jobs kept for one last read.
const MAX_ENDED: usize = 8;
/// The longest a job lives, from its start.
pub const LIFETIME: Duration = Duration::from_secs(30 * 60);
/// The longest a command lives that was asked to start in the background, such as a dev server.
pub const SERVER_LIFETIME: Duration = Duration::from_secs(12 * 60 * 60);
/// A background job nobody read, and nobody confirmed, for this long is stopped.
pub const IDLE: Duration = Duration::from_secs(10 * 60);
/// The longest a command that wakes its chat may be given, and what one that names no time gets.
pub const WAKE_LIFETIME: Duration = Duration::from_secs(2 * 60 * 60);
pub const WAKE_DEFAULT_LIFETIME: Duration = LIFETIME;
/// Commands of one chat that wake it, each counted until its end was reported.
pub const MAX_WAKES: usize = 2;
/// How much of a command's output its report carries: the last of it.
pub const WAKE_OUTPUT_BYTES: usize = 8 * 1024;
/// A report the backend did not take is dropped this long after the command ended.
const REPORT_KEPT: Duration = Duration::from_secs(60 * 60);
/// Output kept per job (its tail).
const CAP: usize = 1024 * 1024;
/// How long a stop waits for a job's processes to end.
const END_WAIT: Duration = Duration::from_secs(2);

pub const NO_SUCH_JOB: &str =
    "there is no such background command in this chat (it may have been stopped or have expired)";

/// Set, before the command is killed, when something other than itself or its timeout ended it: why.
pub type Stopped = Arc<OnceLock<&'static str>>;

const QUIT: &str = "the app is quitting";
const RUN_STOPPED: &str = "the run was stopped";
const TOO_MANY: &str = "too many commands already run in the background on this computer, of this chat or of others: one has to be stopped first";
const TOO_MANY_WAKES: &str =
    "two commands of this chat already wake it: wait for one to end, or stop one";
const UNCONFIRMED: &str = "the app heard nothing of this chat for 10 minutes";
const TIME_LIMIT: &str = "it ran past its time limit";

/// A command whose end is reported, so that the backend can wake the chat that started it.
pub struct Wake {
    /// The call that started it, which the report names.
    pub call_id: String,
    pub limit: Duration,
}

struct Waking {
    call_id: String,
    /// Kept in the background: a command that ended within its own call is answered by that call.
    armed: bool,
}

/// The end of a command that wakes its chat, as it is reported.
pub struct Ended {
    pub call_id: String,
    pub ended_seconds_ago: u64,
    pub exit_code: Option<i32>,
    pub job_id: String,
    pub output: String,
    /// Why it was ended from outside, when it was.
    pub reason: Option<&'static str>,
    pub thread: String,
    /// `output` is only the end of what the command wrote.
    pub truncated: bool,
}

struct Job {
    /// Counted against [`MAX_RUNNING`]: asked to start in the background, or kept past its timeout.
    background: bool,
    /// A stop or narrower settings reached it while it was still inside its timeout: it is not kept past it.
    revoked: bool,
    /// The backend's clock when it signed the call that started it.
    issued_at: u64,
    stopped: Stopped,
    /// The next byte of the output a read returns.
    cursor: u64,
    /// When the backend's word came last that this server's chat is still there.
    kept_at: Option<Instant>,
    read_at: Instant,
    /// Asked to start in the background: it may be kept.
    server: bool,
    started_at: Instant,
    terminal: Arc<Terminal>,
    thread: String,
    wake: Option<Waking>,
}

impl Job {
    /// Its end is still owed to the backend, or will be.
    fn owes_wake(&self) -> bool {
        self.wake.is_some() && !self.report_lapsed(REPORT_KEPT)
    }

    fn report_lapsed(&self, kept: Duration) -> bool {
        self.terminal.exited()
            && self
                .started_at
                .elapsed()
                .saturating_sub(self.terminal.runtime())
                >= kept
    }
}

#[derive(Default)]
struct Inner {
    closed: bool,
    /// Moves when consent is withdrawn ([`Jobs::revoke`]), so a call approved before that starts nothing.
    epoch: u64,
    jobs: HashMap<String, Job>,
    /// When the backend signed the last "stop everything" of a chat: a command it signed no later is refused.
    stopped: HashMap<String, u64>,
}

#[derive(Default)]
pub struct Jobs {
    inner: Mutex<Inner>,
    next: AtomicU64,
}

/// The call a job is started by.
pub struct Start<'a> {
    /// Asked to run in the background from the start: refused when there is no room, before anything runs.
    pub background: bool,
    pub command: &'a str,
    pub cwd: &'a Path,
    /// From [`Jobs::epoch`], read before the call was approved.
    pub epoch: u64,
    /// The backend's clock when it signed the call.
    pub issued_at: u64,
    pub sandbox: Option<&'a Policy>,
    pub thread: &'a str,
    /// Report its end. Only ever with `background`.
    pub wake: Option<Wake>,
}

/// What a read returns.
pub struct Read {
    pub output: String,
    pub exit_code: Option<i32>,
    pub running: bool,
    pub truncated: bool,
}

impl Jobs {
    pub fn epoch(&self) -> u64 {
        self.inner.lock().unwrap().epoch
    }

    fn refusal(inner: &Inner, start: &Start) -> Option<&'static str> {
        if inner.closed {
            Some(QUIT)
        } else if inner.epoch != start.epoch {
            Some("the pairing or the shell settings changed")
        } else if inner
            .stopped
            .get(start.thread)
            .is_some_and(|stopped| start.issued_at <= *stopped)
        {
            Some(RUN_STOPPED)
        } else if start.background && running_in(&inner.jobs) >= MAX_RUNNING {
            Some(TOO_MANY)
        } else if start.wake.is_some()
            && inner
                .jobs
                .values()
                .filter(|job| job.thread == start.thread && job.owes_wake())
                .count()
                >= MAX_WAKES
        {
            Some(TOO_MANY_WAKES)
        } else {
            None
        }
    }

    /// Starts the command and registers it: [`Jobs::keep`] or [`Jobs::forget`] follows. The registry is not locked
    /// while it spawns, which can be slow and would hold up the quit question on the app's main thread.
    pub fn start(&self, start: &Start) -> Result<(String, Arc<Terminal>, Stopped), String> {
        if let Some(reason) = Self::refusal(&self.inner.lock().unwrap(), start) {
            return Err(reason.into());
        }

        let spec = TerminalSpec {
            spawn: SpawnSpec::plain(start.sandbox),
            env: &[],
        };
        let terminal = Arc::new(Terminal::start_with(
            start.command,
            start.cwd,
            &spec,
            CAP,
            match &start.wake {
                Some(wake) => wake.limit.min(WAKE_LIFETIME),
                None if start.background => SERVER_LIFETIME,
                None => LIFETIME,
            },
        )?);
        let mut inner = self.inner.lock().unwrap();

        // Asked again: a stop or a change of the settings may have landed while it spawned.
        if let Some(reason) = Self::refusal(&inner, start) {
            drop(inner);
            shell::end_now([terminal.as_ref()], END_WAIT);

            return Err(reason.into());
        }

        let id = format!(
            "job-{:x}-{}",
            crate::actions::now_ms(),
            self.next.fetch_add(1, Ordering::Relaxed)
        );
        let stopped = Stopped::default();

        inner.jobs.insert(
            id.clone(),
            Job {
                background: start.background,
                revoked: false,
                issued_at: start.issued_at,
                stopped: Arc::clone(&stopped),
                cursor: 0,
                kept_at: None,
                read_at: Instant::now(),
                server: start.background && start.wake.is_none(),
                started_at: Instant::now(),
                terminal: Arc::clone(&terminal),
                thread: start.thread.to_owned(),
                wake: start.wake.as_ref().map(|wake| Waking {
                    call_id: wake.call_id.clone(),
                    armed: false,
                }),
            },
        );

        Ok((id, terminal, stopped))
    }

    /// Leaves a started command running in the background, its output up to `cursor` already returned. The error says
    /// why it must not be: nothing to add when its consent was withdrawn.
    pub fn keep(&self, id: &str, cursor: u64) -> Result<(), Option<&'static str>> {
        let mut inner = self.inner.lock().unwrap();
        let running = running_in(&inner.jobs);
        let job = inner
            .jobs
            .get_mut(id)
            .filter(|job| !job.revoked)
            .ok_or(None)?;

        if !job.background && running >= MAX_RUNNING {
            return Err(Some(TOO_MANY));
        }

        job.background = true;
        job.cursor = cursor;
        job.read_at = Instant::now();

        if let Some(wake) = &mut job.wake {
            wake.armed = true;
        }

        prune(&mut inner.jobs);

        Ok(())
    }

    /// Ends a command and drops it.
    pub fn forget(&self, id: &str) {
        let job = self.inner.lock().unwrap().jobs.remove(id);

        if let Some(job) = job {
            shell::end_now([job.terminal.as_ref()], END_WAIT);
        }
    }

    /// The new output of a job of `thread`, after waiting up to `wait` for it to end.
    pub fn read(&self, thread: &str, id: &str, wait: Duration, max: usize) -> Result<Read, String> {
        let terminal = self.of(thread, id)?;

        terminal.wait(wait);

        let mut inner = self.inner.lock().unwrap();
        // Stopped or removed while waiting.
        let job = inner.jobs.get_mut(id).ok_or(NO_SUCH_JOB)?;
        let read = job.terminal.read_from(job.cursor, max);
        let dropped = read.from - job.cursor.min(read.from);
        let mut end = read.bytes.len();

        // A character split by the page's edge is left for the next read.
        if let Err(error) = std::str::from_utf8(&read.bytes) {
            if error.error_len().is_none() && read.exit.is_none() {
                end = error.valid_up_to();
            }
        }

        job.cursor = read.from + end as u64;
        job.read_at = Instant::now();

        // The chat's agent saw that it ended: there is nothing left to tell it.
        if read.exit.is_some() {
            job.wake = None;
        }

        let more = job.cursor < read.total;
        let mut output = String::from_utf8_lossy(&read.bytes[..end]).into_owned();

        if dropped > 0 {
            output = format!("[{dropped} bytes of older output were dropped]\n{output}");
        }

        Ok(Read {
            output,
            exit_code: read.exit.as_ref().and_then(|exit| exit.exit_code),
            running: read.exit.is_none(),
            truncated: more || dropped > 0,
        })
    }

    fn of(&self, thread: &str, id: &str) -> Result<Arc<Terminal>, String> {
        let mut inner = self.inner.lock().unwrap();
        let job = inner
            .jobs
            .get_mut(id)
            .filter(|job| job.background && job.thread == thread)
            .ok_or(NO_SUCH_JOB)?;

        job.read_at = Instant::now();

        Ok(Arc::clone(&job.terminal))
    }

    /// Stops one job of `thread`, keeping its output for one more read.
    pub fn stop(&self, thread: &str, id: &str) -> Result<(), String> {
        let terminal = self.of(thread, id)?;

        self.settle_wake(id);
        shell::end_now([terminal.as_ref()], END_WAIT);

        Ok(())
    }

    /// The ends not yet taken of commands that wake their chat.
    pub fn wake_reports(&self) -> Vec<Ended> {
        self.wake_reports_kept(REPORT_KEPT)
    }

    fn wake_reports_kept(&self, kept: Duration) -> Vec<Ended> {
        let mut inner = self.inner.lock().unwrap();

        inner
            .jobs
            .iter_mut()
            .filter_map(|(id, job)| {
                let exit = job.terminal.wait(Duration::ZERO)?;

                if job.report_lapsed(kept) {
                    job.wake = None;
                }

                let call_id = job.wake.as_ref().filter(|wake| wake.armed)?.call_id.clone();
                let total = job.terminal.read_from(u64::MAX, 0).total;
                let read = job.terminal.read_from(
                    total.saturating_sub(WAKE_OUTPUT_BYTES as u64),
                    WAKE_OUTPUT_BYTES,
                );

                Some(Ended {
                    call_id,
                    ended_seconds_ago: job
                        .started_at
                        .elapsed()
                        .saturating_sub(job.terminal.runtime())
                        .as_secs(),
                    exit_code: exit.exit_code,
                    job_id: id.clone(),
                    output: String::from_utf8_lossy(&read.bytes).into_owned(),
                    reason: job
                        .stopped
                        .get()
                        .copied()
                        .or_else(|| job.terminal.timed_out().then_some(TIME_LIMIT)),
                    thread: job.thread.clone(),
                    truncated: read.from > 0,
                })
            })
            .collect()
    }

    /// Nothing is reported of this command any more: the backend took its end, or somebody stopped it.
    pub fn settle_wake(&self, id: &str) {
        if let Some(job) = self.inner.lock().unwrap().jobs.get_mut(id) {
            job.wake = None;
        }
    }

    /// Stops the background commands of `thread` that the backend signed up to `issued_at`, and refuses any such
    /// command that has not started. Returns how many were still running.
    pub fn stop_thread(&self, thread: &str, issued_at: u64) -> usize {
        let ended = {
            let mut inner = self.inner.lock().unwrap();
            let mark = inner.stopped.entry(thread.to_owned()).or_default();

            *mark = (*mark).max(issued_at);

            withdraw(&mut inner.jobs, RUN_STOPPED, |job| {
                job.thread == thread && job.issued_at <= issued_at
            })
        };

        end(&ended)
    }

    /// Consent was withdrawn (narrower shell settings, another pairing, the computer removed): stops every background
    /// command, and nothing approved before this starts or is kept.
    pub fn revoke(&self) {
        let ended = {
            let mut inner = self.inner.lock().unwrap();

            inner.epoch += 1;
            withdraw(
                &mut inner.jobs,
                "the pairing or the shell settings changed",
                |_| true,
            )
        };

        end(&ended);
    }

    /// Stops every command, waiting ones included, for the app quitting: nothing starts afterwards.
    pub fn close(&self) {
        let ended = {
            let mut inner = self.inner.lock().unwrap();

            inner.closed = true;

            for job in inner.jobs.values_mut() {
                job.background = true;
            }

            withdraw(&mut inner.jobs, QUIT, |_| true)
        };

        end(&ended);
    }

    /// Stops background jobs nobody read for [`IDLE`], and those older than [`LIFETIME`], but for a server that was kept
    /// lately.
    pub fn reap(&self) {
        self.reap_after(IDLE, LIFETIME);
    }

    fn reap_after(&self, idle: Duration, lifetime: Duration) {
        let inner = self.inner.lock().unwrap();

        for job in inner.jobs.values() {
            let is_kept = job.kept_at.is_some_and(|at| at.elapsed() < idle);
            // A command that wakes its chat has its own time limit, which its terminal keeps.
            let is_over = job.read_at.elapsed() >= idle
                || (job.wake.is_none() && job.started_at.elapsed() >= lifetime);

            if job.background && !is_kept && is_over {
                if job.wake.is_some() && !job.terminal.exited() {
                    let _ = job.stopped.set(UNCONFIRMED);
                }

                job.terminal.kill();
            }
        }
    }

    /// The servers still running, and the commands still running that wake their chat, each with its chat and whether it
    /// is one of the latter.
    pub fn servers(&self) -> Vec<(String, String, bool)> {
        self.inner
            .lock()
            .unwrap()
            .jobs
            .iter()
            .filter(|(_, job)| {
                (job.server || job.wake.is_some()) && job.background && !job.terminal.exited()
            })
            .map(|(id, job)| (id.clone(), job.thread.clone(), job.wake.is_some()))
            .collect()
    }

    /// The backend said that these commands' chats are still there: they need no read for another [`IDLE`]. Nothing here
    /// makes one live past [`SERVER_LIFETIME`], or past its own limit when it wakes its chat.
    pub fn keep_servers(&self, ids: &[String]) {
        let mut inner = self.inner.lock().unwrap();

        for id in ids {
            if let Some(job) = inner
                .jobs
                .get_mut(id)
                .filter(|job| job.server || job.wake.is_some())
            {
                job.kept_at = Some(Instant::now());
            }
        }
    }

    /// Background jobs still running.
    pub fn running(&self) -> usize {
        running_in(&self.inner.lock().unwrap().jobs)
    }
}

fn running_in(jobs: &HashMap<String, Job>) -> usize {
    jobs.values()
        .filter(|job| job.background && !job.terminal.exited())
        .count()
}

/// Takes out the background commands `which` names, marked with `reason`. One still inside its timeout stays, and is
/// only no longer to be kept.
fn withdraw(
    jobs: &mut HashMap<String, Job>,
    reason: &'static str,
    which: impl Fn(&Job) -> bool,
) -> Vec<Job> {
    let mut ids = Vec::new();

    for (id, job) in jobs.iter_mut().filter(|(_, job)| which(job)) {
        if job.background {
            let _ = job.stopped.set(reason);
            ids.push(id.clone());
        } else {
            job.revoked = true;
        }
    }

    ids.iter().filter_map(|id| jobs.remove(id)).collect()
}

fn end(jobs: &[Job]) -> usize {
    let running = jobs.iter().filter(|job| !job.terminal.exited()).count();

    shell::end_now(jobs.iter().map(|job| job.terminal.as_ref()), END_WAIT);

    running
}

/// Drops the longest-unread ended jobs past [`MAX_ENDED`].
fn prune(jobs: &mut HashMap<String, Job>) {
    let mut ended: Vec<(Instant, String)> = jobs
        .iter()
        .filter(|(_, job)| job.background && job.terminal.exited() && !job.owes_wake())
        .map(|(id, job)| (job.read_at, id.clone()))
        .collect();

    ended.sort();

    for (_, id) in ended.iter().take(ended.len().saturating_sub(MAX_ENDED)) {
        jobs.remove(id);
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    fn start(jobs: &Jobs, dir: &Path, thread: &str, command: &str) -> Result<String, String> {
        jobs.start(&Start {
            background: false,
            command,
            cwd: dir,
            epoch: jobs.epoch(),
            issued_at: 10,
            sandbox: None,
            thread,
            wake: None,
        })
        .map(|(id, ..)| id)
    }

    /// A command that wakes chat `a`, kept in the background as `shell_run` keeps one.
    fn waking(jobs: &Jobs, dir: &Path, command: &str, limit: Duration) -> Result<String, String> {
        let (id, ..) = jobs.start(&Start {
            background: true,
            command,
            cwd: dir,
            epoch: jobs.epoch(),
            issued_at: 10,
            sandbox: None,
            thread: "a",
            wake: Some(Wake {
                call_id: "c1".to_owned(),
                limit,
            }),
        })?;

        jobs.keep(&id, 0).unwrap();

        Ok(id)
    }

    fn ended(jobs: &Jobs, id: &str) -> Ended {
        jobs.of("a", id).unwrap().wait(Duration::from_secs(30));

        jobs.wake_reports()
            .into_iter()
            .find(|report| report.job_id == id)
            .unwrap()
    }

    #[test]
    fn a_waking_command_is_reported_until_settled_with_the_end_of_its_output() {
        let dir = TestDir::new("jobs-wake");
        let jobs = Jobs::default();
        let minute = Duration::from_secs(60);
        let id = waking(
            &jobs,
            dir.path(),
            "while [ ! -e go ]; do sleep 0.05; done; head -c 20000 /dev/zero | tr '\\0' x; echo END; exit 3",
            minute,
        )
        .unwrap();

        assert!(jobs.wake_reports().is_empty(), "a running command");
        assert_eq!(jobs.servers(), [(id.clone(), "a".to_owned(), true)]);
        std::fs::write(dir.path().join("go"), "").unwrap();

        let report = ended(&jobs, &id);

        assert_eq!(
            (report.call_id.as_str(), report.thread.as_str()),
            ("c1", "a")
        );
        assert_eq!((report.exit_code, report.reason), (Some(3), None));
        assert_eq!(report.output.len(), WAKE_OUTPUT_BYTES);
        assert!(report.output.ends_with("xxEND\n") && report.truncated);
        // Not taken yet: it is told again.
        assert_eq!(jobs.wake_reports().len(), 1);
        jobs.settle_wake(&id);
        assert!(jobs.wake_reports().is_empty());
        jobs.close();
    }

    #[test]
    fn a_waking_command_is_ended_at_its_limit_and_says_so() {
        let dir = TestDir::new("jobs-wake-limit");
        let jobs = Jobs::default();
        let id = waking(&jobs, dir.path(), "sleep 60", Duration::from_millis(300)).unwrap();

        assert_eq!(ended(&jobs, &id).reason, Some(TIME_LIMIT));
        jobs.close();
    }

    #[test]
    fn nothing_is_reported_of_a_command_that_was_stopped_or_seen_to_end() {
        let dir = TestDir::new("jobs-wake-quiet");
        let jobs = Jobs::default();
        let minute = Duration::from_secs(60);
        let stopped = waking(&jobs, dir.path(), "sleep 60", minute).unwrap();

        jobs.stop("a", &stopped).unwrap();
        assert!(jobs.wake_reports().is_empty());

        let seen = waking(&jobs, dir.path(), "true", minute).unwrap();

        assert!(!read(&jobs, &seen, 30).running);
        assert!(jobs.wake_reports().is_empty());

        for end in [
            (|jobs: &Jobs| {
                jobs.stop_thread("a", 10);
            }) as fn(&Jobs),
            Jobs::revoke,
            Jobs::close,
        ] {
            let jobs = Jobs::default();

            waking(&jobs, dir.path(), "sleep 60", minute).unwrap();
            end(&jobs);
            assert!(jobs.wake_reports().is_empty());
        }

        jobs.close();
    }

    #[test]
    fn two_commands_of_a_chat_may_wake_it_and_an_ended_one_counts_until_its_report_is_taken() {
        let dir = TestDir::new("jobs-wake-cap");
        let jobs = Jobs::default();
        let minute = Duration::from_secs(60);
        let first = waking(&jobs, dir.path(), "true", minute).unwrap();

        waking(&jobs, dir.path(), "sleep 60", minute).unwrap();
        ended(&jobs, &first);
        assert_eq!(
            waking(&jobs, dir.path(), "true", minute),
            Err(TOO_MANY_WAKES.to_owned())
        );
        // Another kind of background command is not counted.
        assert!(start(&jobs, dir.path(), "a", "true").is_ok());

        // Nobody took it in time: it is dropped, and its place is free.
        assert!(jobs.wake_reports_kept(Duration::ZERO).is_empty());
        assert!(waking(&jobs, dir.path(), "true", minute).is_ok());
        jobs.close();
    }

    #[test]
    fn a_waking_command_lives_unread_only_while_its_chat_is_confirmed() {
        let dir = TestDir::new("jobs-wake-idle");
        let jobs = Jobs::default();
        let minute = Duration::from_secs(60);
        let confirmed = waking(&jobs, dir.path(), "sleep 60", minute).unwrap();
        let lost = waking(&jobs, dir.path(), "sleep 60", minute).unwrap();
        let idle = Duration::from_millis(400);

        std::thread::sleep(idle);
        jobs.keep_servers(std::slice::from_ref(&confirmed));
        // A lifetime of nothing: it does not apply to a command with its own limit.
        jobs.reap_after(idle, Duration::ZERO);

        assert_eq!(ended(&jobs, &lost).reason, Some(UNCONFIRMED));
        assert!(!jobs.of("a", &confirmed).unwrap().exited());
        jobs.close();
    }

    fn read(jobs: &Jobs, id: &str, wait: u64) -> Read {
        jobs.read("a", id, Duration::from_secs(wait), 1024).unwrap()
    }

    #[test]
    fn a_server_lives_unread_while_its_chat_is_confirmed_and_no_other_command_does() {
        let dir = TestDir::new("jobs-server");
        let jobs = Jobs::default();
        let run = |background: bool| {
            let (id, ..) = jobs
                .start(&Start {
                    background,
                    command: "sleep 30",
                    cwd: dir.path(),
                    epoch: jobs.epoch(),
                    issued_at: 10,
                    sandbox: None,
                    thread: "a",
                    wake: None,
                })
                .unwrap();

            jobs.keep(&id, 0).unwrap();

            id
        };
        let (server, confirmed, slow) = (run(true), run(true), run(false));
        let idle = Duration::from_millis(400);
        let mut found = jobs.servers();
        let mut expected = vec![
            (server.clone(), "a".to_owned(), false),
            (confirmed.clone(), "a".to_owned(), false),
        ];

        found.sort();
        expected.sort();
        assert_eq!(found, expected);

        std::thread::sleep(idle);
        // A command that only outlasted its timeout is none, whoever asks; nor is one that does not exist.
        jobs.keep_servers(&[confirmed.clone(), slow.clone(), "job-0-0".to_owned()]);
        jobs.reap_after(idle, LIFETIME);

        assert!(!read(&jobs, &server, 5).running);
        assert!(!read(&jobs, &slow, 5).running);
        assert!(read(&jobs, &confirmed, 0).running);
        assert_eq!(jobs.servers(), [(confirmed.clone(), "a".to_owned(), false)]);

        // Read all the time, but not kept any more: it gets as old as any other command.
        std::thread::sleep(idle);
        assert!(read(&jobs, &confirmed, 0).running);
        jobs.reap_after(idle, idle);
        assert!(!read(&jobs, &confirmed, 5).running);
        jobs.close();
    }

    #[test]
    fn a_job_returns_only_new_output_and_only_to_its_chat() {
        let dir = TestDir::new("jobs-read");
        let jobs = Jobs::default();
        let id = start(
            &jobs,
            dir.path(),
            "a",
            "echo one; while [ ! -e go ]; do sleep 0.05; done; echo two",
        )
        .unwrap();

        assert!(jobs.keep(&id, 0).is_ok());
        assert!(jobs.read("b", &id, Duration::ZERO, 1024).is_err());
        assert!(jobs.stop("b", &id).is_err());

        let mut first = String::new();

        while !first.contains("one") {
            first.push_str(&read(&jobs, &id, 0).output);
            std::thread::yield_now();
        }

        std::fs::write(dir.path().join("go"), "").unwrap();

        let second = read(&jobs, &id, 30);

        assert_eq!(second.output, "two\n");
        assert_eq!((second.running, second.exit_code), (false, Some(0)));
        jobs.close();
    }

    #[test]
    fn a_stop_takes_only_what_was_signed_before_it_and_lets_a_waiting_command_run() {
        let dir = TestDir::new("jobs-stop");
        let jobs = Jobs::default();
        let waiting = start(&jobs, dir.path(), "a", "sleep 60").unwrap();
        let kept = start(&jobs, dir.path(), "a", "sleep 60").unwrap();

        assert!(jobs.keep(&kept, 0).is_ok());
        // Signed at 10: a stop signed before that is late, and takes neither.
        assert_eq!(jobs.stop_thread("a", 9), 0);
        assert_eq!(jobs.running(), 1);

        assert_eq!(jobs.stop_thread("a", 10), 1);
        assert_eq!(jobs.running(), 0);
        // Still inside its timeout: it runs on, and is not kept past it.
        assert!(!jobs.inner.lock().unwrap().jobs[&waiting].terminal.exited());
        assert_eq!(jobs.keep(&waiting, 0), Err(None));

        // Withdrawn consent treats a waiting command the same way.
        let other = start(&jobs, dir.path(), "b", "sleep 60").unwrap();

        jobs.revoke();
        assert!(!jobs.inner.lock().unwrap().jobs[&other].terminal.exited());
        assert_eq!(jobs.keep(&other, 0), Err(None));
        assert!(start(&jobs, dir.path(), "a", "sleep 60").is_err());
        assert!(start(&jobs, dir.path(), "b", "true").is_ok());
        jobs.close();
        assert!(start(&jobs, dir.path(), "b", "true").is_err());
    }

    #[test]
    fn a_stop_that_lands_while_a_command_spawns_refuses_it_without_deadlock() {
        let dir = TestDir::new("jobs-spawn");
        let jobs = Arc::new(Jobs::default());
        let during = Arc::clone(&jobs);
        let started = shell::with_spawn_gate(
            move || {
                during.stop_thread("a", 10);

                Ok(())
            },
            || start(&jobs, dir.path(), "a", "sleep 60"),
        );

        assert_eq!(started, Err(RUN_STOPPED.to_owned()));
    }

    #[test]
    fn jobs_are_capped_and_an_unread_one_is_stopped() {
        let dir = TestDir::new("jobs-cap");
        let jobs = Jobs::default();
        let ids: Vec<String> = (0..=MAX_RUNNING)
            .map(|_| start(&jobs, dir.path(), "a", "sleep 60").unwrap())
            .collect();

        for id in &ids[..MAX_RUNNING] {
            assert!(jobs.keep(id, 0).is_ok());
        }

        assert_eq!(jobs.keep(&ids[MAX_RUNNING], 0), Err(Some(TOO_MANY)));
        assert_eq!(jobs.running(), MAX_RUNNING);

        jobs.reap_after(Duration::ZERO, LIFETIME);

        assert!(!read(&jobs, &ids[0], 30).running);
        jobs.close();
        assert_eq!(jobs.running(), 0);
    }
}

/// A host that is killed takes its commands with it. The host is this test binary, started again as a helper.
#[cfg(all(test, any(unix, windows)))]
mod lifeline_tests {
    use std::path::Path;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    use super::*;
    use crate::test_dir::TestDir;

    const DIR: &str = "NEORE_STAND_IN_DIR";
    const MODE: &str = "NEORE_STAND_IN_MODE";

    /// The shell, a child of it and a grandchild, each noting its pid.
    #[cfg(unix)]
    const COMMAND: &str = "echo $$ >> pids; sleep 300 & echo $! >> pids; \
                           sh -c 'sleep 300 & echo $! >> pids; wait' & wait";
    /// A child `cmd` that would leave `late` behind a few seconds from now.
    #[cfg(windows)]
    const COMMAND: &str = "echo.>ready& cmd /C ping -n 8 127.0.0.1 ^>nul ^& echo.^>late";

    fn policy(dir: &Path) -> Policy {
        let home = std::env::var_os("HOME").map(std::path::PathBuf::from);

        Policy::for_roots(&[dir.to_path_buf()], home.as_deref())
    }

    /// The host the tests below kill. Run only by them.
    #[test]
    #[ignore = "the host that the lifeline tests kill"]
    fn stand_in_for_the_host() {
        let Some(dir) = std::env::var_os(DIR) else {
            return;
        };
        let dir = std::path::PathBuf::from(dir);
        let mode = std::env::var(MODE).unwrap_or_default();
        let sandbox = (mode == "sandboxed").then(|| policy(&dir));

        if mode == "foreground" {
            let _ = shell::run(COMMAND, &dir, Duration::from_secs(300), 1024, None);

            return;
        }

        if mode == "agent" {
            let cap = Duration::from_secs(300);
            let _terminal =
                shell::Terminal::start(COMMAND, &dir, &policy(&dir), &[], 1024, cap).unwrap();
            std::thread::sleep(cap);

            return;
        }

        let jobs = Jobs::default();
        let (id, ..) = jobs
            .start(&Start {
                background: true,
                command: COMMAND,
                cwd: &dir,
                epoch: jobs.epoch(),
                issued_at: 1,
                sandbox: sandbox.as_ref(),
                thread: "a",
                wake: None,
            })
            .unwrap();

        jobs.keep(&id, 0).unwrap();
        std::thread::sleep(Duration::from_secs(300));
    }

    struct Host(Child);

    impl Drop for Host {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn host(dir: &Path, mode: &str) -> Host {
        Host(
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--ignored",
                    "--exact",
                    "jobs::lifeline_tests::stand_in_for_the_host",
                ])
                .env(DIR, dir)
                .env(MODE, mode)
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        )
    }

    /// Ends what a failed test would leave running.
    #[cfg(unix)]
    struct Leftovers(Vec<String>);

    #[cfg(unix)]
    impl Drop for Leftovers {
        fn drop(&mut self) {
            for pid in self.0.iter().filter(|pid| alive(pid)) {
                let _ = Command::new("kill").args(["-9", pid]).status();
            }
        }
    }

    fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(30);

        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(unix)]
    fn alive(pid: &str) -> bool {
        let output = Command::new("ps")
            .args(["-o", "stat=", "-p", pid])
            .output()
            .unwrap();
        let state = String::from_utf8_lossy(&output.stdout);

        !state.trim().is_empty() && !state.trim().starts_with('Z')
    }

    #[cfg(unix)]
    fn a_killed_host_leaves_nothing_running(mode: &str) {
        let dir = TestDir::new(&format!("lifeline-{mode}"));
        let dir = std::fs::canonicalize(dir.path()).unwrap();
        let mut host = host(&dir, mode);
        let mut pids = Leftovers(Vec::new());

        wait_for("the command's processes", || {
            pids.0 = std::fs::read_to_string(dir.join("pids"))
                .unwrap_or_default()
                .split_whitespace()
                .map(str::to_owned)
                .collect();

            pids.0.len() == 3
        });
        assert!(pids.0.iter().all(|pid| alive(pid)));

        // SIGKILL: no handler, no destructor, nothing of the host's own runs.
        host.0.kill().unwrap();
        host.0.wait().unwrap();

        wait_for("the processes to end with the host", || {
            !pids.0.iter().any(|pid| alive(pid))
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_job_ends_when_its_host_is_killed() {
        a_killed_host_leaves_nothing_running("job");
    }

    #[cfg(unix)]
    #[test]
    fn a_foreground_command_ends_when_its_host_is_killed() {
        a_killed_host_leaves_nothing_running("foreground");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_sandboxed_job_ends_when_its_host_is_killed() {
        if !sandboxed() {
            return;
        }

        a_killed_host_leaves_nothing_running("sandboxed");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_coding_agents_terminal_ends_when_its_host_is_killed() {
        if !sandboxed() {
            return;
        }

        a_killed_host_leaves_nothing_running("agent");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn sandboxed() -> bool {
        #[cfg(target_os = "linux")]
        if let Err(reason) = crate::sandbox::network_filter() {
            eprintln!("skipping: {reason}");

            return false;
        }

        match crate::sandbox::support() {
            crate::sandbox::Support::Available(_) => true,
            crate::sandbox::Support::Unavailable(reason) => {
                eprintln!("skipping: {reason}");

                false
            }
        }
    }

    /// The watchdog is not a job of the command's shell, on Linux not even once the shell, a subreaper, adopted it.
    #[cfg(unix)]
    #[test]
    fn a_bare_wait_in_a_command_returns() {
        let dir = TestDir::new("lifeline-wait");
        let dir = std::fs::canonicalize(dir.path()).unwrap();
        let mut sandboxes = vec![None];

        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if sandboxed() {
            sandboxes.push(Some(policy(&dir)));
        }

        for sandbox in sandboxes {
            let result = shell::run(
                "sleep 0.2 & wait; echo done",
                &dir,
                Duration::from_secs(20),
                1024,
                sandbox.as_ref(),
            )
            .unwrap();

            assert_eq!(
                (result.timed_out, result.exit_code, result.output.as_str()),
                (false, Some(0), "done\n")
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_job_ends_when_its_host_is_killed() {
        let dir = TestDir::new("lifeline-job");
        let mut host = host(dir.path(), "job");

        wait_for("the command", || dir.path().join("ready").exists());
        host.0.kill().unwrap();
        host.0.wait().unwrap();
        // Longer than the child `cmd` needs to write `late`, had it lived.
        std::thread::sleep(Duration::from_secs(12));

        assert!(!dir.path().join("late").exists());
    }
}
