//! This computer's own record of the runs nobody was there for: one entry for each prompt that left. It is what the day's limit is counted from, and nothing the
//! backend says changes it.
//!
//! A record that is damaged says of no hour how many runs it had, so the day counts as full from then on. One that cannot be read or written lets none leave.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::envelope::RunSource;
use crate::state_file::{self, State, Wait, REAL_FILES};

/// The most runs that leave in 24 hours, of all agents and folders together.
pub const MAX_A_DAY: usize = 24;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// The most runs kept, the newest ones.
const MAX_RUNS: usize = 500;
const KEEP_MS: u64 = 30 * DAY_MS;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub agent_key: String,
    /// When its prompt left.
    pub at: u64,
    /// What a rule of the person's allowed it to change, noted as it is allowed. It names files that git does not show too, so what a run did is told from
    /// here and never from `git status`. Empty: no rule allows anything yet.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changes: Vec<Change>,
    pub folder_id: String,
    /// What the schedule, the webhook or the watch goes by.
    pub name: String,
    /// The agent's own id of the session.
    pub session_id: String,
    pub source: RunSource,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    /// Relative to the folder the session ran in.
    pub path: String,
    /// A program may run or read the file by itself later, so it is named to the person apart from the others.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub runs_later: bool,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    /// An earlier record was damaged, and this one began then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lost_at: Option<u64>,
    runs: Vec<Run>,
}

pub struct Runs {
    path: PathBuf,
    /// `None` while the file is there and could not be read: it is tried again at the next use, and nothing is written over it.
    record: Mutex<Option<Record>>,
}

impl Runs {
    pub fn open(path: &Path, now: u64) -> Self {
        let runs = Runs {
            path: path.to_owned(),
            record: Mutex::new(None),
        };

        drop(runs.record(now));

        runs
    }

    fn record(&self, now: u64) -> MutexGuard<'_, Option<Record>> {
        let mut record = self.record.lock().unwrap();

        if record.is_none() {
            *record = read(&self.path, now)
                .inspect_err(|error| {
                    eprintln!("[device-core] the unattended runs could not be read: {error}");
                })
                .ok();
        }

        // A clock that was ahead: what it dated later than now counts from now, and not until that day comes.
        if let Some(record) = record.as_mut() {
            record.lost_at = record.lost_at.map(|at| at.min(now));

            for run in &mut record.runs {
                run.at = run.at.min(now);
            }
        }

        record
    }

    /// Whether no run may leave now. A record that cannot be read is not full: [`Self::leaves`] says what is wrong.
    pub fn is_full(&self, now: u64) -> bool {
        self.record(now)
            .as_ref()
            .is_some_and(|record| record.is_full(now))
    }

    /// Notes a run whose prompt leaves. An error means it is not on disk, and the prompt must stay.
    pub fn leaves(&self, run: Run) -> Result<(), String> {
        let now = run.at;
        let mut held = self.record(now);
        let record = held
            .as_mut()
            .ok_or("the record could not be read, so nothing is written over it")?;

        if record.is_full(now) {
            return Err("the day is full".into());
        }

        let mut runs = record.runs.clone();

        runs.retain(|run| now - run.at < KEEP_MS);
        runs.push(run);
        runs.drain(..runs.len().saturating_sub(MAX_RUNS));

        let next = Record {
            lost_at: record.lost_at,
            runs,
        };

        write(&self.path, &next)?;
        *record = next;

        Ok(())
    }

    /// Forgets every run: they belong to the account that was paired.
    pub fn clear(&self) {
        let mut record = self.record.lock().unwrap();
        let empty = Record::default();

        if let Err(error) = write(&self.path, &empty) {
            eprintln!("[device-core] the unattended runs were not cleared: {error}");
        }

        *record = Some(empty);
    }
}

impl Record {
    fn is_full(&self, now: u64) -> bool {
        let is_today = |at: u64| now.saturating_sub(at) < DAY_MS;

        self.lost_at.is_some_and(is_today)
            || self.runs.iter().filter(|run| is_today(run.at)).count() >= MAX_A_DAY
    }
}

fn read(path: &Path, now: u64) -> Result<Record, String> {
    let parse = |bytes: &[u8]| {
        serde_json::from_slice::<Record>(bytes).map_err(|_| "not a list of runs".to_owned())
    };

    match state_file::read(path, parse).map_err(|error| error.to_string())? {
        State::Read(record) => Ok(record),
        State::Absent => Ok(Record::default()),
        State::Damaged => {
            let record = Record {
                lost_at: Some(now),
                runs: Vec::new(),
            };

            // Written at once: the day starts now, and not again at each start of the app.
            write(path, &record)?;

            Ok(record)
        }
    }
}

fn write(path: &Path, record: &Record) -> Result<(), String> {
    let text = serde_json::to_string(record).map_err(|error| error.to_string())?;

    state_file::write_owner_only(path, || Ok(text), || {}, Wait::Here, REAL_FILES).map(|_| ())
}
