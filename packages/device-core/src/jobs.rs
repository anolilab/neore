//! Background commands of `shell_run`, desktop only: a command that passes its timeout keeps running as a job (or
//! starts as one when asked), and the chat that started it can read its new output and stop it.
//!
//! A job runs from the plan the foreground run has (`shell::Terminal`), so the sandbox, the network tier and the
//! approval are the same. It belongs to one chat; no other chat can see it. Every `shell_run` of a caller that can
//! stop jobs is registered here from its start, so a stop reaches it while the call still waits for it.
//!
//! What ends a job: a stop from the chat or the person, [`LIFETIME`], nobody reading it for [`IDLE`] (the run ended,
//! the app's page is gone or the computer was removed on the web), a change of the shell's settings or the pairing,
//! and the app quitting.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::sandbox::Policy;
use crate::shell::{self, Terminal, TerminalSpec};

/// Commands left running in the background at once, on this computer.
pub const MAX_RUNNING: usize = 4;
/// Ended jobs kept for one last read.
const MAX_ENDED: usize = 8;
/// The longest a job lives, from its start.
pub const LIFETIME: Duration = Duration::from_secs(30 * 60);
/// A background job nobody read for this long is stopped.
pub const IDLE: Duration = Duration::from_secs(10 * 60);
/// Output kept per job (its tail).
const CAP: usize = 1024 * 1024;
/// How long a stop waits for a job's processes to end.
const END_WAIT: Duration = Duration::from_secs(2);

pub const NO_SUCH_JOB: &str =
    "there is no such background command in this chat (it may have been stopped or have expired)";

struct Job {
    background: bool,
    /// The next byte of the output a read returns.
    cursor: u64,
    read_at: Instant,
    terminal: Arc<Terminal>,
    thread: String,
}

#[derive(Default)]
struct Inner {
    closed: bool,
    /// Moves when every job is stopped, so a call approved before that starts nothing.
    epoch: u64,
    jobs: HashMap<String, Job>,
    /// When the backend signed the last "stop everything" of a chat: a command it signed no later never starts.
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
            Some("the app is quitting")
        } else if inner.epoch != start.epoch {
            Some("the pairing or the shell settings changed; nothing was started")
        } else if inner
            .stopped
            .get(start.thread)
            .is_some_and(|stopped| start.issued_at <= *stopped)
        {
            Some("the run was stopped; nothing was started")
        } else if start.background && running_in(&inner.jobs) >= MAX_RUNNING {
            Some("too many commands already run in the background; stop one first")
        } else {
            None
        }
    }

    /// Starts the command, registered but not yet in the background: [`Jobs::keep`] or [`Jobs::forget`] follows.
    pub fn start(&self, start: &Start) -> Result<(String, Arc<Terminal>), String> {
        // Held over the spawn, so a stop either refuses this start or finds its job.
        let mut inner = self.inner.lock().unwrap();

        if let Some(reason) = Self::refusal(&inner, start) {
            return Err(reason.into());
        }

        let spec = TerminalSpec {
            sandbox: start.sandbox,
            env: &[],
        };
        let terminal = Arc::new(Terminal::start_with(
            start.command,
            start.cwd,
            &spec,
            CAP,
            LIFETIME,
        )?);
        let id = format!(
            "job-{:x}-{}",
            crate::actions::now_ms(),
            self.next.fetch_add(1, Ordering::Relaxed)
        );

        inner.jobs.insert(
            id.clone(),
            Job {
                background: false,
                cursor: 0,
                read_at: Instant::now(),
                terminal: Arc::clone(&terminal),
                thread: start.thread.to_owned(),
            },
        );

        Ok((id, terminal))
    }

    /// Leaves a started command running in the background, its output up to `cursor` already returned. `false` when
    /// [`MAX_RUNNING`] are already there, or it was stopped meanwhile.
    pub fn keep(&self, id: &str, cursor: u64) -> bool {
        let mut inner = self.inner.lock().unwrap();
        let running = running_in(&inner.jobs);

        match inner.jobs.get_mut(id) {
            Some(job) if running < MAX_RUNNING => {
                job.background = true;
                job.cursor = cursor;
                job.read_at = Instant::now();
                prune(&mut inner.jobs);

                true
            }
            _ => false,
        }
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

        shell::end_now([terminal.as_ref()], END_WAIT);

        Ok(())
    }

    /// Stops every command of `thread`, a waiting one included, and refuses any the backend signed up to `issued_at`.
    /// Returns how many were still running.
    pub fn stop_thread(&self, thread: &str, issued_at: u64) -> usize {
        let ended: Vec<Job> = {
            let mut inner = self.inner.lock().unwrap();
            let mark = inner.stopped.entry(thread.to_owned()).or_default();

            *mark = (*mark).max(issued_at);

            take(&mut inner.jobs, |job| job.thread == thread)
        };

        end(&ended)
    }

    /// Stops every command: the pairing or the shell's settings changed, or the computer was removed.
    pub fn stop_all(&self) {
        let ended = {
            let mut inner = self.inner.lock().unwrap();

            inner.epoch += 1;
            take(&mut inner.jobs, |_| true)
        };

        end(&ended);
    }

    /// [`Jobs::stop_all`] for the app quitting: nothing starts afterwards.
    pub fn close(&self) {
        self.inner.lock().unwrap().closed = true;
        self.stop_all();
    }

    /// Stops background jobs nobody read for [`IDLE`].
    pub fn reap(&self) {
        self.reap_after(IDLE);
    }

    fn reap_after(&self, idle: Duration) {
        let inner = self.inner.lock().unwrap();

        for job in inner.jobs.values() {
            if job.background && job.read_at.elapsed() >= idle {
                job.terminal.kill();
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

fn take(jobs: &mut HashMap<String, Job>, which: impl Fn(&Job) -> bool) -> Vec<Job> {
    let ids: Vec<String> = jobs
        .iter()
        .filter(|(_, job)| which(job))
        .map(|(id, _)| id.clone())
        .collect();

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
        .filter(|(_, job)| job.background && job.terminal.exited())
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
        })
        .map(|(id, _)| id)
    }

    fn read(jobs: &Jobs, id: &str, wait: u64) -> Read {
        jobs.read("a", id, Duration::from_secs(wait), 1024).unwrap()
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

        assert!(jobs.keep(&id, 0));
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
    fn a_stopped_chat_starts_nothing_signed_before_the_stop() {
        let dir = TestDir::new("jobs-stop");
        let jobs = Jobs::default();
        let id = start(&jobs, dir.path(), "a", "sleep 60").unwrap();

        // Not in the background yet: a stop still reaches it.
        assert_eq!(jobs.stop_thread("a", 10), 1);
        assert!(!jobs.keep(&id, 0));
        assert!(start(&jobs, dir.path(), "a", "sleep 60").is_err());
        assert!(start(&jobs, dir.path(), "b", "true").is_ok());
        jobs.close();
        assert!(start(&jobs, dir.path(), "b", "true").is_err());
    }

    #[test]
    fn jobs_are_capped_and_an_unread_one_is_stopped() {
        let dir = TestDir::new("jobs-cap");
        let jobs = Jobs::default();
        let ids: Vec<String> = (0..=MAX_RUNNING)
            .map(|_| start(&jobs, dir.path(), "a", "sleep 60").unwrap())
            .collect();

        for id in &ids[..MAX_RUNNING] {
            assert!(jobs.keep(id, 0));
        }

        assert!(!jobs.keep(&ids[MAX_RUNNING], 0));
        assert_eq!(jobs.running(), MAX_RUNNING);

        jobs.reap_after(Duration::ZERO);

        assert!(!read(&jobs, &ids[0], 30).running);
        jobs.close();
        assert_eq!(jobs.running(), 0);
    }
}
