//! This computer's own record of the runs nobody was there for: one entry for each prompt that left. It is what the day's limit is counted from, and nothing the
//! backend says changes it.
//!
//! A record that is damaged says of no hour how many runs it had, so the day counts as full from then on. One that cannot be read or written lets none leave.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use super::clock::Clock;
use super::{DAY_FULL, OTHERS_FULL};
use crate::acp_call::NOT_RECORDED;
use crate::envelope::RunSource;
use crate::request_rules::Change;
use crate::state_file::Ledger;

/// The most runs that leave in 24 hours, of all agents and folders together. The device window says the number too (`device.html`).
pub const MAX_A_DAY: usize = 24;
/// Those of them whose text others wrote, which a sender could have start one after the other: the rest of the day stays the person's own.
pub const MAX_OTHERS_A_DAY: usize = 8;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// The most runs kept, the newest ones.
const MAX_RUNS: usize = 500;
const KEEP_MS: u64 = 30 * DAY_MS;
/// The files one run may change under a rule. What comes after them waits.
pub const MAX_CHANGES: usize = 200;
/// The changes of all runs that are kept: the file is written whole for each. More than a day of runs can have, so a run of today never goes for them.
const MAX_ALL_CHANGES: usize = 5000;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub agent_key: String,
    /// The id of the call that brought its prompt, by which the run is found again.
    pub call_id: String,
    /// What a rule of the person's allowed it to change, noted before the agent heard the yes: it can name a file the agent then did not write, and never leaves out
    /// one. Git does not show every such file, so what a run did is told from here and not from `git status`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changes: Vec<Change>,
    pub folder_id: String,
    /// What the schedule, the webhook or the watch goes by.
    pub name: String,
    /// The agent's own id of the session.
    pub session_id: String,
    pub source: RunSource,
}

/// When something was, by both clocks.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
struct Moment {
    at: u64,
    /// By the clock that runs from the start of the computer. Of an entry an earlier run of the app wrote it is worked out as the file is read, and can lie before
    /// that start.
    #[serde(skip)]
    up: Option<i64>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Entry {
    #[serde(flatten)]
    left: Moment,
    #[serde(flatten)]
    run: Run,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    /// The pairing the runs belong to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
    /// An earlier record was damaged, and this one began then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lost: Option<Moment>,
    runs: Vec<Entry>,
}

pub struct Runs {
    record: Mutex<Ledger<Record>>,
}

impl Runs {
    pub fn open(path: &Path, clock: Clock) -> Self {
        let runs = Runs {
            record: Mutex::new(Ledger::new(path)),
        };

        drop(runs.record(clock));

        runs
    }

    /// The record, read again first where it could not be so far.
    fn record(&self, clock: Clock) -> MutexGuard<'_, Ledger<Record>> {
        let mut record = self.record.lock().unwrap();

        record.read(
            || Record {
                lost: Some(Moment::of(clock)),
                ..Record::default()
            },
            // Nothing is noted while it is unread.
            |read, _| {
                for entry in &mut read.runs {
                    entry.left.place(clock);
                }

                if let Some(lost) = &mut read.lost {
                    lost.place(clock);
                }
            },
        );

        record
    }

    /// Why no run may leave now, or `None` when one may. `of_others`: it brings what others wrote.
    pub fn refusal(&self, of_others: bool, clock: Clock) -> Option<&'static str> {
        let record = self.record(clock);

        if record.is_unread() {
            return Some(NOT_RECORDED);
        }

        record.record().fullness(of_others, clock)
    }

    /// Whether the run of this call may have been noted: not where the record says what it holds, and it is not among it.
    pub fn may_have(&self, call_id: &str, clock: Clock) -> bool {
        let held = self.record(clock);
        let record = held.record();

        held.is_unread()
            || record.lost.is_some()
            || record.runs.iter().any(|entry| entry.run.call_id == call_id)
    }

    /// Notes a run of this pairing whose prompt leaves. An error means it is not on disk, and the prompt must stay.
    pub fn leaves(&self, run: Run, device_id: &str, clock: Clock) -> Result<(), String> {
        let mut held = self.record(clock);
        let record = held.record();

        if let Some(full) = record.fullness(run.source.brings_others_text(), clock) {
            return Err(full.into());
        }

        let is_ours = record.device_id.as_deref() == Some(device_id);
        let is_kept =
            |left: &Moment| left.is_today(clock) || clock.wall.saturating_sub(left.at) < KEEP_MS;
        let mut runs: Vec<Entry> = record
            .runs
            .iter()
            .filter(|entry| is_ours && is_kept(&entry.left))
            .cloned()
            .collect();

        for entry in &mut runs {
            // Dated by a clock that was ahead, and not by one that is right while this one is behind: the other clock would still count it.
            if !entry.left.is_today(clock) {
                entry.left.at = entry.left.at.min(clock.wall);
            }
        }

        runs.push(Entry {
            left: Moment::of(clock),
            run,
        });
        runs.drain(..runs.len().saturating_sub(MAX_RUNS));

        let next = Record {
            device_id: Some(device_id.to_owned()),
            // Its day is over, or the check above had refused.
            lost: None,
            runs,
        };

        held.replace(next)
    }

    /// Notes what a rule is about to allow the run of this call. An error means it is not on disk, and the rule must not answer.
    pub fn changes(&self, call_id: &str, change: Change, clock: Clock) -> Result<(), String> {
        let mut held = self.record(clock);
        let record = held.record();
        let mut runs = record.runs.clone();
        let run = runs
            .iter_mut()
            .find(|entry| entry.run.call_id == call_id)
            .map(|entry| &mut entry.run)
            .ok_or("the run is not in the record")?;

        if run.changes.contains(&change) {
            return Ok(());
        }

        if run.changes.len() >= MAX_CHANGES {
            return Err("the run changed as many files as it may".into());
        }

        run.changes.push(change);

        // Whole runs go, the oldest first: one without its list would say that it changed nothing.
        while runs
            .iter()
            .map(|entry| entry.run.changes.len())
            .sum::<usize>()
            > MAX_ALL_CHANGES
            && runs
                .first()
                .is_some_and(|oldest| !oldest.left.is_today(clock))
        {
            runs.remove(0);
        }

        let next = Record {
            device_id: record.device_id.clone(),
            lost: record.lost,
            runs,
        };

        held.replace(next)
    }

    /// The run of this call, or `None` when no such run left. Reading it changes nothing.
    pub fn run_of(&self, call_id: &str, clock: Clock) -> Option<Run> {
        let held = self.record(clock);

        held.record()
            .runs
            .iter()
            .find(|entry| entry.run.call_id == call_id)
            .map(|entry| entry.run.clone())
    }

    /// Forgets every run: they belong to the account that was paired. What cannot be erased now is erased as the app starts again ([`Self::keep_for`]).
    pub fn clear(&self) {
        if let Err(error) = self.record.lock().unwrap().clear() {
            eprintln!("[device-core] the unattended runs were not erased: {error}");
        }
    }

    /// Erases what belongs to another pairing than this one.
    pub fn keep_for(&self, device_id: Option<&str>, clock: Clock) {
        let is_others = self
            .record(clock)
            .record()
            .device_id
            .as_deref()
            .is_some_and(|owner| Some(owner) != device_id);

        if is_others {
            self.clear();
        }
    }
}

impl Record {
    fn fullness(&self, of_others: bool, clock: Clock) -> Option<&'static str> {
        let today = || self.runs.iter().filter(|run| run.left.is_today(clock));

        if self.lost.is_some_and(|lost| lost.is_today(clock)) || today().count() >= MAX_A_DAY {
            return Some(DAY_FULL);
        }

        let others = today().filter(|entry| entry.run.source.brings_others_text());

        (of_others && others.count() >= MAX_OTHERS_A_DAY).then_some(OTHERS_FULL)
    }
}

impl Moment {
    fn of(clock: Clock) -> Self {
        Moment {
            at: clock.wall,
            up: Some(clock.up.cast_signed()),
        }
    }

    /// Works out where it lies on the clock that cannot be set, from its age on the wall. One dated later than now is as old as this look at it.
    fn place(&mut self, clock: Clock) {
        let age = clock.wall.saturating_sub(self.at);

        self.up = Some(clock.up.cast_signed().saturating_sub_unsigned(age));
    }

    /// Whether it was in the last 24 hours, by either clock: a time on the wall that is wrong for a while frees nothing. One that is dated later than now goes by the
    /// other clock alone.
    fn is_today(&self, clock: Clock) -> bool {
        let by_wall = self.at <= clock.wall && clock.wall - self.at < DAY_MS;
        let by_up = self
            .up
            .is_some_and(|up| clock.up.cast_signed().saturating_sub(up) < DAY_MS.cast_signed());

        by_wall || by_up
    }
}
