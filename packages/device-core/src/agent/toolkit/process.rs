//! `process` (the `s4b` arm): a long-running command the model starts, reads in parts and stops, such as a dev server or a
//! slow test run. It is planned from the same `shell_run` plan `bash` runs from, so it has the same sandbox, the same cleared
//! environment, the same shell and the same permission request, and it runs on `shell::Terminal`, the one machinery that
//! keeps a started command's output and ends it with its process group (a job on Windows).
//!
//! What the model cannot do, by design: send input (tool processes have their standard input closed, rule 1) or get a
//! terminal. What bounds it: [`MAX_PROCESSES`] kept per session (and [`MAX_TOTAL`] across the agent), [`TAIL_BYTES`] of output
//! each, a lifetime that ends the process whatever it is doing. Every process belongs to the session that started it and is
//! read, listed and stopped only there. A cancel (`Tool::cancel_session`, or `Tool::cancel_idle` while no turn runs) ends
//! the processes of the session it was sent for and no other's. The
//! agent's stop ends all of them, and so does the agent's end, however it comes (a lifeline each process holds, see
//! `shell::LIFELINE_WATCHDOG`; on Windows the job the agent joined).

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::{first_line, number_arg, refuse_in_plan_mode, text_arg, Toolkit};
use crate::agent::secrets::Scrubber;
use crate::agent::tools::{Ctx, PendingStop, ProcessView};
use crate::shell::{self, Terminal, TerminalExit, TerminalSpec};

/// How many processes a session keeps, running or ended and not yet let go, and how many the agent keeps for all its sessions.
const MAX_PROCESSES: usize = 8;
const MAX_TOTAL: usize = 16;
/// How much of a process's output is kept: the last of it.
const TAIL_BYTES: usize = 1 << 20;
/// How long a process lives when the model names no time, and the longest it may ask for: a dev server is there for the
/// next turns, and for a working day when it is asked for one. It ends with the agent whatever it was given.
const DEFAULT_LIFETIME: Duration = Duration::from_secs(60 * 60);
const MAX_LIFETIME: Duration = Duration::from_secs(12 * 60 * 60);
/// How much one read returns when the model names no size, and the most it may ask for.
const READ_DEFAULT: usize = 8_000;
const READ_MAX: usize = 30_000;
/// How long a stop waits for the process to end before it says it is still going.
const STOP_WAIT: Duration = Duration::from_secs(5);
/// How wide a command is shown in a listing.
const LIST_WIDTH: usize = 80;

/// What a call of the tool does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Start,
    Read,
    Stop,
    List,
}

impl Action {
    const NAMES: [&'static str; 4] = ["start", "read", "stop", "list"];

    fn parse(name: &str) -> Option<Action> {
        Some(match name {
            "start" => Action::Start,
            "read" => Action::Read,
            "stop" => Action::Stop,
            "list" => Action::List,
            _ => return None,
        })
    }

    fn of(input: &Value) -> Option<Action> {
        input
            .get("action")
            .and_then(Value::as_str)
            .and_then(Action::parse)
    }
}

/// The tool as the model is told of it, made from the limits it keeps.
pub(super) fn spec() -> (&'static str, &'static str, Value) {
    static TEXT: OnceLock<String> = OnceLock::new();

    let text = TEXT.get_or_init(|| {
        format!(
            "Runs a command that takes long or never ends (a dev server, a test watcher, a slow build) in the background, in the same sandbox and shell as the command tool, so you can go on working while it runs. action start (with command, and optionally timeout in seconds: how long it may live, default {}, at most {}) gives it an id such as p1. action read (with id, and optionally offset and max_bytes, at most {READ_MAX}) returns the output from where your last read ended, or from the byte offset you name, and says where the next read starts, so nothing is read twice or missed; only the last {} bytes of output are kept. action stop (with id) ends it and everything it started. action list shows the processes. It has no standard input: it cannot be sent anything. At most {MAX_PROCESSES} are kept in a session; they end when your turn is cancelled and when the agent stops. A process that ends is reported on the result of your next call.",
            DEFAULT_LIFETIME.as_secs(),
            MAX_LIFETIME.as_secs(),
            TAIL_BYTES
        )
    });

    (
        "process",
        text,
        json!({ "type": "object", "properties": {
            "action": { "type": "string", "enum": Action::NAMES },
            "command": { "type": "string" },
            "id": { "type": "string" },
            "offset": { "type": "integer", "minimum": 0 },
            "max_bytes": { "type": "integer", "minimum": 1, "maximum": READ_MAX },
            "timeout": { "type": "integer", "minimum": 1, "maximum": MAX_LIFETIME.as_secs() },
        }, "required": ["action"] }),
    )
}

/// What the person is shown of a call: the first line of a command, and how many lines it has.
pub(super) fn title(input: &Value) -> String {
    let id = input.get("id").and_then(Value::as_str).unwrap_or("");

    match Action::of(input) {
        Some(Action::Start) => super::command_title(
            "Start in the background",
            input.get("command").and_then(Value::as_str).unwrap_or(""),
        ),
        Some(Action::Stop) => format!("Stop process {id}"),
        Some(Action::List) => "List processes".to_owned(),
        _ => format!("Read the output of process {id}"),
    }
}

/// Whether a call is asked about: starting runs a command, as `bash` is asked about; reading, stopping and listing only
/// touch what the agent itself started.
pub(super) fn needs_permission(input: &Value) -> bool {
    Action::of(input) == Some(Action::Start)
}

/// Who ended a process with a stop, if anyone did: the model (`process stop`) or the person (`neore/stopProcess`). The first one
/// to ask is the one that counts.
const STOPPED_BY_NOBODY: u8 = 0;
const STOPPED_BY_MODEL: u8 = 1;
const STOPPED_BY_PERSON: u8 = 2;

struct Entry {
    terminal: Terminal,
    session: String,
    command: String,
    lifetime: Duration,
    started_at: SystemTime,
    /// Where the next read without an offset starts.
    cursor: Mutex<u64>,
    /// Its end was told to the model.
    told: AtomicBool,
    /// One of the `STOPPED_BY_*` values. Set before the process is signalled, so whoever sees it ended sees who ended it; the
    /// exit signal says nothing on Windows.
    stopper: AtomicU8,
}

impl Entry {
    fn evictable(&self) -> bool {
        self.terminal.exited() && self.told.load(Ordering::SeqCst)
    }

    fn exit(&self) -> Option<TerminalExit> {
        self.terminal.wait(Duration::ZERO)
    }

    /// Ends the process now, on behalf of `by`, and says whether it was still running. The one stop the model's and the person's
    /// both use, so the lifeline, the process group (or job) and the book-keeping behave the same.
    fn request_stop(&self, by: u8) -> bool {
        let was_running = self.exit().is_none();

        if was_running {
            let _ = self.stopper.compare_exchange(
                STOPPED_BY_NOBODY,
                by,
                Ordering::SeqCst,
                Ordering::SeqCst,
            );
        }

        self.terminal.signal_now();

        was_running
    }

    /// Where the process stands, for the person.
    fn view(&self, id: u64, command: String) -> ProcessView {
        // What is held: the tail kept, not everything ever written (`total` counts the part dropped from the front too).
        let read = self.terminal.read_from(0, 0);
        let exit = self.exit();
        let state = match &exit {
            None => "running",
            Some(_) if self.terminal.timed_out() => "timedOut",
            Some(_) if self.stopper.load(Ordering::SeqCst) != STOPPED_BY_NOBODY => "stopped",
            Some(_) => "exited",
        };
        let exit = exit.unwrap_or_default();

        ProcessView {
            id: format!("p{id}"),
            command,
            state,
            exit_code: exit.exit_code,
            signal: exit.signal,
            started_at: self
                .started_at
                .duration_since(UNIX_EPOCH)
                .map_or(0, |since| since.as_millis() as u64),
            runtime_ms: self.terminal.runtime().as_millis() as u64,
            output_bytes: read.total - read.from,
        }
    }

    fn status(&self) -> String {
        match self.exit() {
            None => "is running".into(),
            Some(_) if self.terminal.timed_out() => format!(
                "reached its lifetime of {} s and was ended",
                self.lifetime.as_secs()
            ),
            Some(_) if self.stopper.load(Ordering::SeqCst) == STOPPED_BY_PERSON => {
                "was stopped by the person".into()
            }
            Some(TerminalExit {
                exit_code: Some(code),
                ..
            }) => format!("exited with code {code}"),
            Some(TerminalExit {
                signal: Some(signal),
                ..
            }) => format!("was ended by {signal}"),
            Some(_) => "ended".into(),
        }
    }

    fn unread(&self) -> u64 {
        self.terminal
            .read_from(u64::MAX, 0)
            .total
            .saturating_sub(*self.cursor.lock().unwrap())
    }
}

#[derive(Default)]
struct Table {
    last: u64,
    entries: BTreeMap<u64, Arc<Entry>>,
}

impl Table {
    /// Whether the session may keep one more, without letting anything go. With `counting_evictable` off, a process that
    /// [`Table::make_room`] would let go does not count: a start asks that before it spawns, and lets nothing go for it.
    fn check(&self, session: &str, counting_evictable: bool) -> Result<(), String> {
        let counted = |entry: &&Arc<Entry>| counting_evictable || !entry.evictable();
        let held = self
            .entries
            .values()
            .filter(counted)
            .filter(|entry| entry.session == session)
            .count();

        if held >= MAX_PROCESSES {
            return Err(format!(
                "this session already keeps {MAX_PROCESSES} processes; stop one with process stop first (an ended one is let go once its end was told)"
            ));
        }

        if self.entries.values().filter(counted).count() >= MAX_TOTAL {
            return Err(format!(
                "the agent already keeps {MAX_TOTAL} processes and other sessions hold the slots"
            ));
        }

        Ok(())
    }

    /// Lets the oldest ended process whose end was told go, when one is in the way (the session's own first).
    fn make_room(&mut self, session: &str) {
        if self.check(session, true).is_ok() {
            return;
        }

        let oldest = |own: bool| {
            self.entries
                .iter()
                .find(|(_, entry)| entry.evictable() && (!own || entry.session == session))
                .map(|(id, _)| *id)
        };

        if let Some(id) = oldest(true).or_else(|| oldest(false)) {
            self.entries.remove(&id);
        }
    }
}

/// The processes of an agent, by number; the handle the model sees is `p<number>`.
#[derive(Default)]
pub(super) struct Processes {
    table: Mutex<Table>,
}

impl Processes {
    /// Whether the session can keep one more, before one is started: nothing is let go for it, so a start that fails does
    /// not cost an unread ended process its place.
    fn room(&self, session: &str) -> Result<(), String> {
        self.table.lock().unwrap().check(session, false)
    }

    /// Keeps a process, letting an ended and told one go if that makes room, all under one lock. A process that does not fit
    /// is ended on the spot, not left to the watcher.
    fn add(&self, entry: Entry) -> Result<u64, String> {
        let mut table = self.table.lock().unwrap();

        table.make_room(&entry.session);

        if let Err(error) = table.check(&entry.session, true) {
            entry.terminal.signal_now();

            return Err(error);
        }

        table.last += 1;

        let id = table.last;

        table.entries.insert(id, Arc::new(entry));

        Ok(id)
    }

    /// Lets a process go and ends it now, from the calling thread: dropping it would leave its end to the watcher, which looks
    /// every 25 ms, and a stopping agent does not wait for that.
    fn discard(&self, id: u64) {
        if let Some(entry) = self.table.lock().unwrap().entries.remove(&id) {
            entry.terminal.signal_now();
        }
    }

    fn get(&self, session: &str, handle: &str) -> Result<(u64, Arc<Entry>), String> {
        let id = handle
            .trim()
            .trim_start_matches(['p', 'P'])
            .parse::<u64>()
            .map_err(|_| format!("{handle:?} is not a process id (they look like p1)"))?;

        self.table
            .lock()
            .unwrap()
            .entries
            .get(&id)
            .filter(|entry| entry.session == session)
            .map(|entry| (id, Arc::clone(entry)))
            .ok_or_else(|| {
                format!("there is no process p{id} in this session (process list shows them)")
            })
    }

    /// The session's own processes, for the person: the same filter as `get`, the same scrubbed command as the model's list.
    pub(super) fn views(&self, session: &str, scrubber: &Scrubber) -> Vec<ProcessView> {
        let entries: Vec<(u64, Arc<Entry>)> = self
            .table
            .lock()
            .unwrap()
            .entries
            .iter()
            .filter(|(_, entry)| entry.session == session)
            .map(|(id, entry)| (*id, Arc::clone(entry)))
            .collect();

        entries
            .iter()
            .map(|(id, entry)| entry.view(*id, shown_command(scrubber, &entry.command)))
            .collect()
    }

    /// A stop the person asked for. The process is signalled here, at once; waiting for it to end is left to the caller, on a
    /// thread that may wait. It is not told to the model as ended: the model hears of it on its next result, with the note
    /// that the person stopped it.
    pub(super) fn stop_for_person(
        &self,
        session: &str,
        handle: &str,
        scrubber: &Scrubber,
    ) -> Result<PendingStop, String> {
        let (id, entry) = self.get(session, handle)?;
        let command = shown_command(scrubber, &entry.command);

        entry.request_stop(STOPPED_BY_PERSON);

        Ok(PendingStop::new(move || {
            entry.terminal.wait(STOP_WAIT);

            entry.view(id, command)
        }))
    }

    /// Ends the processes of one session, now (a `session/cancel` while no turn runs).
    pub(super) fn kill_session(&self, session: &str) {
        self.table.lock().unwrap().entries.retain(|_, entry| {
            let keep = entry.session != session;

            if !keep {
                entry.terminal.signal_now();
            }

            keep
        });
    }

    /// Ends every process and waits a little for the groups to be gone (the agent is stopping).
    pub(super) fn shutdown(&self) {
        let entries = std::mem::take(&mut self.table.lock().unwrap().entries);

        shell::end_now(
            entries.values().map(|entry| &entry.terminal),
            Duration::from_secs(3),
        );
    }

    /// A line for each process of the session that ended since the model was last told, once.
    pub(super) fn ended_notes(&self, session: &str) -> Vec<String> {
        let entries: Vec<(u64, Arc<Entry>)> = self
            .table
            .lock()
            .unwrap()
            .entries
            .iter()
            .filter(|(_, entry)| entry.session == session)
            .map(|(id, entry)| (*id, Arc::clone(entry)))
            .collect();

        entries
            .into_iter()
            .filter(|(_, entry)| {
                entry.terminal.exited() && !entry.told.swap(true, Ordering::SeqCst)
            })
            .map(|(id, entry)| {
                format!(
                    "[process p{id} {}; {} bytes of its output are unread]",
                    entry.status(),
                    entry.unread()
                )
            })
            .collect()
    }
}

/// A process's command as the model and the person are shown it: its first line, with the agent's keys removed from the WHOLE
/// command before the line is cut, so a key that straddles the cut is not left half shown.
fn shown_command(scrubber: &Scrubber, command: &str) -> String {
    first_line(&scrubber.scrub(command), LIST_WIDTH)
}

/// The length of the longest prefix of `bytes` that does not end inside a character: a character cut by the end of what is
/// there so far is read whole next time.
fn complete_chars(bytes: &[u8]) -> usize {
    let len = bytes.len();

    for back in 1..=3.min(len) {
        let byte = bytes[len - back];

        if byte & 0xC0 == 0x80 {
            continue;
        }

        let need = match byte {
            0xF8.. => 1,
            0xF0.. => 4,
            0xE0.. => 3,
            0xC0.. => 2,
            _ => 1,
        };

        return if need > back { len - back } else { len };
    }

    len
}

impl Toolkit {
    pub(super) fn process(
        &self,
        ctx: &Ctx,
        input: &Value,
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        let name = text_arg(input, "action")?;

        match Action::parse(name) {
            Some(Action::Start) => self.start_process(ctx, input, cancel),
            Some(Action::Read) => self.read_process(ctx, input),
            Some(Action::Stop) => self.stop_process(ctx, input),
            Some(Action::List) => self.list_processes(ctx),
            None => Err(format!(
                "action is {}, not {name:?}",
                Action::NAMES.join(", ")
            )),
        }
    }

    /// The notes on processes that ended since the model was told, added to the result of whatever call comes next.
    pub(super) fn with_process_notes(
        &self,
        ctx: &Ctx,
        result: Result<String, String>,
    ) -> Result<String, String> {
        if !self.arms.s4b {
            return result;
        }

        let notes = self.processes.ended_notes(&ctx.session).join("\n");

        if notes.is_empty() {
            return result;
        }

        let join = |text: String| format!("{text}\n{notes}");

        result.map(join).map_err(join)
    }

    fn start_process(
        &self,
        ctx: &Ctx,
        input: &Value,
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        refuse_in_plan_mode(ctx)?;

        let cwd = self.working(ctx)?;
        let planned = self.plan(
            "shell_run",
            &json!({ "command": text_arg(input, "command")?, "cwd": cwd.to_string_lossy() }),
        )?;
        let (command, cwd, spawn) = planned.shell_start().ok_or("this is not a command")?;
        let lifetime = input
            .get("timeout")
            .and_then(Value::as_u64)
            .map_or(DEFAULT_LIFETIME, Duration::from_secs)
            .clamp(Duration::from_secs(1), MAX_LIFETIME);

        self.processes.room(&ctx.session)?;

        // Taken before the cancel flag is read, as `bash` does: a cancel sets the flag and then ends the group, so one of
        // the two sees every process that has not started yet.
        let owner = self.group.owner();

        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }

        let spec = TerminalSpec { spawn, env: &[] };
        let terminal = Terminal::start_with(command, cwd, &spec, TAIL_BYTES, lifetime)?;
        let id = self.processes.add(Entry {
            terminal,
            session: ctx.session.clone(),
            command: command.to_owned(),
            lifetime,
            started_at: SystemTime::now(),
            cursor: Mutex::new(0),
            told: AtomicBool::new(false),
            stopper: AtomicU8::new(STOPPED_BY_NOBODY),
        })?;

        // A cancel that came after the owner was taken and has already emptied the table did not see this process.
        if owner.ended() {
            self.processes.discard(id);

            return Err("cancelled".into());
        }

        Ok(format!(
            "started process p{id} (it ends by itself after {} s); read its output with process read, id p{id}, and stop it with process stop",
            lifetime.as_secs()
        ))
    }

    fn read_process(&self, ctx: &Ctx, input: &Value) -> Result<String, String> {
        let (id, entry) = self.processes.get(&ctx.session, text_arg(input, "id")?)?;
        let reach = self.scrubber.reach();
        // A window must hold a whole secret, or a cut could never avoid splitting one.
        let max = number_arg(input, "max_bytes")
            .unwrap_or(READ_DEFAULT)
            .clamp(1, READ_MAX)
            .max(2 * reach + 1);
        let mut cursor = entry.cursor.lock().unwrap();
        let offset = input
            .get("offset")
            .and_then(Value::as_u64)
            .unwrap_or(*cursor);
        // The bytes just ahead of the offset are read too, to see whether it falls inside a key, and `reach` more beyond the
        // most that is shown plus `reach` for what skipping the rest of a key takes up, so a key that starts near the cut is
        // whole in the window.
        let back = reach.saturating_sub(1);
        let read = entry
            .terminal
            .read_from(offset.saturating_sub(back as u64), back + max + 2 * reach);
        let lead = (offset.max(read.from) - read.from).min(read.bytes.len() as u64) as usize;
        let (before, window) = read.bytes.split_at(lead);
        let lost = read.from.saturating_sub(offset);
        let mut begin = read.from + lead as u64;
        // What is left of a key the offset cuts into is not shown.
        let mut skip = self.scrubber.finish_len(before, window);

        // Less than a key's length is known ahead of the offset, and not because the output starts there: the front of a tail
        // whose start was dropped. A key that began before it ends inside it, and nothing says where, so a run that is the end
        // of a key is taken for one from a few bytes on, up to its end.
        if read.from > 0 && lead < back {
            skip = skip.max(self.scrubber.leading_end(&read.bytes).saturating_sub(lead));
        }

        let window = &window[skip..];

        begin += skip as u64;

        let finished = read.exit.is_some();
        let window_end = begin + window.len() as u64;
        // At the end of what is written so far while it is still being written, the last bytes may be the start of a key, so
        // they wait for the rest (a cut by size is judged against what is left).
        let live_end = !finished && window_end == read.total && reach > 0;
        let limit = if live_end {
            window.len() - self.scrubber.trailing_start(window)
        } else {
            window.len()
        };
        let mut end = limit.min(max);
        let by_size = end < limit || window_end < read.total;

        if by_size {
            // Cut by size: at the end of a line, when the window has one.
            if let Some(newline) = window[..end].iter().rposition(|byte| *byte == b'\n') {
                end = newline + 1;
            }
        }

        if !(finished && begin + end as u64 == read.total) {
            end = complete_chars(&window[..end]);
        }

        end = self.scrubber.safe_end(window, end);

        let next = begin + end as u64;
        let text = self
            .scrubber
            .scrub(&String::from_utf8_lossy(&window[..end]))
            .replace("\r\n", "\n");
        let text = if skip > 0 {
            format!("{}{text}", crate::agent::secrets::REMOVED)
        } else {
            text
        };
        let mut out = format!(
            "process p{id} {}: bytes {begin}..{next} of {}\n",
            entry.status(),
            read.total
        );

        if lost > 0 {
            out.push_str(&format!(
                "[{lost} bytes before offset {offset} were dropped from the last {TAIL_BYTES} bytes it keeps and cannot be read]\n"
            ));
        }

        out.push_str(&text);

        if !text.ends_with('\n') && !text.is_empty() {
            out.push('\n');
        }

        *cursor = next.min(read.total);

        out.push_str(&if next >= read.total && finished {
            "[the process has ended and all of its output was read]".to_owned()
        } else if next >= read.total {
            "[no more output yet: read again later]".to_owned()
        } else if by_size {
            format!(
                "[{} more bytes: read again with offset {next}, or without an offset]",
                read.total - next
            )
        } else {
            format!(
                "[output may still be arriving: {} bytes at the end are held back until more comes (they could be the start of a secret or of a character); read again later]",
                read.total - next
            )
        });

        Ok(out)
    }

    fn stop_process(&self, ctx: &Ctx, input: &Value) -> Result<String, String> {
        let (id, entry) = self.processes.get(&ctx.session, text_arg(input, "id")?)?;
        let was_running = entry.request_stop(STOPPED_BY_MODEL);

        if entry.terminal.wait(STOP_WAIT).is_none() {
            return Err(format!(
                "process p{id} did not end within {} s of being stopped",
                STOP_WAIT.as_secs()
            ));
        }

        entry.told.store(true, Ordering::SeqCst);

        Ok(format!(
            "{} p{id}: it {}; {} bytes of its output are unread (process read gets them)",
            if was_running { "stopped" } else { "process" },
            entry.status(),
            entry.unread()
        ))
    }

    fn list_processes(&self, ctx: &Ctx) -> Result<String, String> {
        let table = self.processes.table.lock().unwrap();
        let lines: Vec<String> = table
            .entries
            .iter()
            .filter(|(_, entry)| entry.session == ctx.session)
            .map(|(id, entry)| {
                format!(
                    "p{id}: {}; {} bytes unread; {}",
                    entry.status(),
                    entry.unread(),
                    shown_command(&self.scrubber, &entry.command)
                )
            })
            .collect();

        Ok(if lines.is_empty() {
            "no processes".into()
        } else {
            lines.join("\n")
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cut_character_waits_for_its_end() {
        let text = "aé€😀".as_bytes();

        // Every cut inside a character is moved back to the character's start.
        for cut in 0..=text.len() {
            let kept = complete_chars(&text[..cut]);

            assert!(std::str::from_utf8(&text[..kept]).is_ok(), "cut at {cut}");
            assert!(cut - kept < 4, "cut at {cut}");
        }

        assert_eq!(complete_chars(text), text.len());
        // Bytes that never were a character are not held back for one.
        assert_eq!(complete_chars(&[0xFF, 0xFF]), 2);
    }

    #[test]
    fn what_the_model_is_told_is_what_the_code_keeps() {
        let (name, text, schema) = spec();
        let properties = &schema["properties"];

        assert_eq!(name, "process");
        assert_eq!(properties["action"]["enum"], json!(Action::NAMES));
        assert_eq!(properties["max_bytes"]["maximum"], json!(READ_MAX));
        assert_eq!(
            properties["timeout"]["maximum"],
            json!(MAX_LIFETIME.as_secs())
        );

        for number in [
            DEFAULT_LIFETIME.as_secs() as usize,
            MAX_LIFETIME.as_secs() as usize,
            READ_MAX,
            MAX_PROCESSES,
            TAIL_BYTES,
        ] {
            assert!(text.contains(&number.to_string()), "{number} in {text}");
        }

        // Every action the schema names is one the code does something with, and none else.
        for action in Action::NAMES {
            assert!(Action::parse(action).is_some(), "{action}");
        }

        assert_eq!(Action::parse("input"), None);
    }

    #[test]
    fn a_title_marks_a_command_of_more_than_one_line() {
        assert_eq!(
            title(&json!({ "action": "start", "command": "npm run dev" })),
            "Start in the background: npm run dev"
        );
        assert_eq!(
            title(&json!({ "action": "start", "command": "cd app\nnpm run dev" })),
            "Start in the background: cd app (2 lines)"
        );
        assert_eq!(
            title(&json!({ "action": "stop", "id": "p2" })),
            "Stop process p2"
        );
    }
}
