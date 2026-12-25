//! What each chat has read of the files on this machine, so that a write made from an older reading does not replace a file that
//! changed since: by the person, by another chat or by a command. Kept in memory only, as fingerprints and never as text.
//!
//! A chat that never read a file may still replace it: the person is shown the whole write and approves it.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::actions::Action;
use crate::fs::{Expected, Fingerprint, CHANGED};

/// Readings kept over all chats. The oldest goes first, and a write to that file is then held to nothing.
const MAX_READINGS: usize = 4096;

#[derive(Default)]
pub struct Reads {
    inner: Mutex<Readings>,
}

#[derive(Default)]
struct Readings {
    /// Counts up with every call that starts or ends, so that two that ran at once are known.
    clock: u64,
    files: HashMap<(String, PathBuf), Reading>,
}

struct Reading {
    /// When the last call that looked at the file ended.
    ended: u64,
    /// What the file held. More than one text when calls ran at once: nobody can say which of them saw it last.
    held: Vec<Fingerprint>,
}

impl Readings {
    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }
}

impl Reads {
    /// Why `action`, planned just now for `chat`, may not run: it replaces a file that is not what the chat last read or wrote.
    pub fn refusal(&self, chat: Option<&str>, action: &Action) -> Option<&'static str> {
        let (
            Some(chat),
            Action::Write {
                expected: Expected::Holds(now),
                path,
                ..
            },
        ) = (chat, action)
        else {
            // Nothing there to lose, or nothing to compare with.
            return None;
        };

        self.inner
            .lock()
            .unwrap()
            .files
            .get(&(chat.to_owned(), path.clone()))
            .is_some_and(|reading| !reading.held.contains(now))
            .then_some(CHANGED)
    }

    /// A call is about to run; [`Reads::note`] takes the answer once it has.
    pub fn begin(&self) -> u64 {
        self.inner.lock().unwrap().tick()
    }

    /// `chat` knows this file as it was during the call that began at `began`: it read it, or wrote it.
    pub fn note(&self, chat: Option<&str>, began: u64, seen: Option<(PathBuf, Fingerprint)>) {
        let (Some(chat), Some((path, fingerprint))) = (chat, seen) else {
            return;
        };
        let mut readings = self.inner.lock().unwrap();
        let ended = readings.tick();
        let reading = readings
            .files
            .entry((chat.to_owned(), path))
            .or_insert(Reading {
                ended: 0,
                held: Vec::new(),
            });

        // The one before had ended when this one began: only this one still counts.
        if reading.ended < began {
            reading.held.clear();
        }

        reading.ended = ended;

        if !reading.held.contains(&fingerprint) {
            reading.held.push(fingerprint);
        }

        if readings.files.len() > MAX_READINGS {
            let oldest = readings
                .files
                .iter()
                .min_by_key(|(_, reading)| reading.ended)
                .map(|(key, _)| key.clone());

            if let Some(key) = oldest {
                readings.files.remove(&key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::actions::{plan_builtin, run, ShellSettings};
    use crate::test_dir::TestDir;
    use serde_json::{json, Value};
    use std::time::Duration;

    /// One call of `chat`, as the engine and the host make it: planned, judged, run and noted.
    fn call(
        reads: &Reads,
        chat: &str,
        dir: &TestDir,
        tool: &str,
        input: Value,
    ) -> Result<String, String> {
        let roots = vec![dir.to_path_buf()];
        let action = plan_builtin(tool, &input, &roots, ShellSettings::default()).unwrap()?;

        if let Some(refusal) = reads.refusal(Some(chat), &action) {
            return Err(refusal.to_owned());
        }

        let began = reads.begin();
        let mut outcome = run(action, &roots, Duration::from_secs(5), None);

        reads.note(Some(chat), began, outcome.seen.take());
        outcome
            .error
            .map_or(Ok(outcome.output.unwrap_or_default()), Err)
    }

    fn write(text: &str) -> Value {
        json!({ "path": "a.txt", "content": text, "overwrite": true })
    }

    #[test]
    fn a_write_from_an_older_reading_is_refused_until_the_file_is_read_again() {
        let dir = TestDir::new("reads-stale").canonical();
        let reads = Reads::default();
        let read = json!({ "path": "a.txt" });

        std::fs::write(dir.join("a.txt"), "one").unwrap();
        call(&reads, "c1", &dir, "fs_read", read.clone()).unwrap();
        std::fs::write(dir.join("a.txt"), "two, by the person").unwrap();

        assert_eq!(
            call(&reads, "c1", &dir, "fs_write", write("mine")),
            Err(CHANGED.into())
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("a.txt")).unwrap(),
            "two, by the person"
        );

        call(&reads, "c1", &dir, "fs_read", read).unwrap();
        call(&reads, "c1", &dir, "fs_write", write("mine")).unwrap();
        // What it wrote itself it knows, and another chat's write counts as a change like any other.
        call(&reads, "c1", &dir, "fs_write", write("mine again")).unwrap();
        call(&reads, "c2", &dir, "fs_write", write("theirs")).unwrap();
        assert_eq!(
            call(&reads, "c1", &dir, "fs_write", write("mine")),
            Err(CHANGED.into())
        );
    }

    #[test]
    fn a_file_that_is_gone_can_be_made_again() {
        let dir = TestDir::new("reads-gone").canonical();
        let reads = Reads::default();

        std::fs::write(dir.join("a.txt"), "one").unwrap();
        call(&reads, "c1", &dir, "fs_read", json!({ "path": "a.txt" })).unwrap();
        std::fs::remove_file(dir.join("a.txt")).unwrap();
        call(&reads, "c1", &dir, "fs_write", write("again")).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "again");
    }

    #[test]
    fn the_oldest_reading_goes_when_there_are_too_many() {
        let reads = Reads::default();

        for index in 0..=MAX_READINGS {
            let began = reads.begin();

            reads.note(
                Some("c1"),
                began,
                Some((PathBuf::from(index.to_string()), Fingerprint::of(b"x"))),
            );
        }

        let files = &reads.inner.lock().unwrap().files;

        assert_eq!(files.len(), MAX_READINGS);
        assert!(!files.contains_key(&("c1".to_owned(), PathBuf::from("0"))));
    }

    /// A read that ran beside a write of the same chat may end after it with the text from before.
    #[test]
    fn calls_that_ran_at_once_refuse_neither_text() {
        let dir = TestDir::new("reads-at-once").canonical();
        let reads = Reads::default();
        let path = dir.join("a.txt");
        let (read, write_) = (reads.begin(), reads.begin());

        std::fs::write(&path, "written").unwrap();
        reads.note(
            Some("c1"),
            write_,
            Some((path.clone(), Fingerprint::of(b"written"))),
        );
        reads.note(
            Some("c1"),
            read,
            Some((path.clone(), Fingerprint::of(b"before"))),
        );
        call(&reads, "c1", &dir, "fs_write", write("again")).unwrap();

        // The next call that ran alone counts alone.
        std::fs::write(&path, "written").unwrap();
        assert_eq!(
            call(&reads, "c1", &dir, "fs_write", write("more")),
            Err(CHANGED.into())
        );
    }
}
