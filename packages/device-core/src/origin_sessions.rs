//! The agents' saved sessions on this computer that a prompt nobody typed began or reached, by the agent's own id of the session.
//!
//! The marks of a session that runs live in memory (`acp_permission.rs`) and are gone with the app, while the agent keeps what it was given. This
//! record is what is left of them: a start that loads or forks a session listed here is marked again, whatever the backend signs
//! ([`crate::engine::DeviceState::acp_prepare`]), and a chat such a prompt began is put in the mode in which its agent asks each time its session is opened.
//! Only this computer writes it, from what happened here.
//!
//! A record that is damaged or cannot be read says nothing of any session, so each counts as reached by one. One that cannot be read is tried again at the
//! next use: a scanner or a backup can hold it for a moment when the app starts.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::envelope::MAX_ENVELOPE_AHEAD_MS;
use crate::state_file::Ledger;

/// The most sessions kept. Past it the ones not used for [`KEEP_MS`] go, and then the ones unused the longest: the backend's own mark still holds those.
const MAX_SESSIONS: usize = 10_000;
/// Agents delete their saved sessions long before this.
const KEEP_MS: u64 = 180 * 24 * 60 * 60 * 1000;
/// The calls kept whose prompt left, the newest: far more than arrive while one of them could still be given again.
const MAX_CALLS: usize = 1000;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
struct Entry {
    /// When such a prompt last left for it, or it was last opened.
    at: u64,
    /// One left for it, or for the session it goes on from.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    prompted: bool,
    /// One made the chat it belongs to.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    started: bool,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    /// The ids of the calls whose prompt left, the newest last. An app that stopped before its receipt log was told finds the call there again and would hand the
    /// prompt over once more.
    #[serde(default)]
    calls: Vec<String>,
    /// When an earlier record was lost: a session that is not listed may have been in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lost_at: Option<u64>,
    sessions: HashMap<String, Entry>,
}

/// How a session that opened now came to be.
pub struct Opened<'a> {
    /// The agent's own id of it.
    pub id: &'a str,
    /// What nobody typed made the chat with this start, and asked for no saved session.
    pub by_origin: bool,
    /// The saved session the start asked for, whether or not the agent had it still: the chat goes on from it.
    pub from: Option<&'a str>,
    /// `from` was to be forked: a chat of the person's own, beside the one it is of.
    pub is_fork: bool,
}

pub struct OriginSessions {
    book: Mutex<Ledger<Record>>,
}

impl OriginSessions {
    pub fn open(path: &Path, now: u64) -> Self {
        let sessions = OriginSessions {
            book: Mutex::new(Ledger::new(path)),
        };

        drop(sessions.book(now));

        sessions
    }

    /// The record, read again first where it could not be so far.
    fn book(&self, now: u64) -> MutexGuard<'_, Ledger<Record>> {
        let mut book = self.book.lock().unwrap();

        book.read(
            || Record {
                lost_at: Some(now),
                ..Record::default()
            },
            Record::join,
        );

        // Dated by a clock that was ahead: what was lost then is of no use from now on, not from that day on. Written, or the next start would begin the time anew.
        if book.record().lost_at.is_some_and(|at| at > now) {
            book.record_mut().lost_at = Some(now);

            if let Err(error) = book.save() {
                eprintln!(
                    "[device-core] when the sessions of API keys were lost was not saved: {error}"
                );
            }
        }

        book
    }

    /// Whether the prompt of this call left already, as far as is noted.
    pub fn had_call(&self, call_id: &str, now: u64) -> bool {
        self.book(now).record().calls.iter().any(|id| id == call_id)
    }

    /// Whether a prompt nobody typed left for this saved session, or nobody can say that none did.
    pub fn was_prompted(&self, id: &str, now: u64) -> bool {
        was_prompted(&self.book(now), id, now)
    }

    /// Whether such a prompt began the chat of this saved session, as far as is noted: a record that was lost says of none that one did.
    pub fn was_started(&self, id: &str, now: u64) -> bool {
        self.book(now)
            .record()
            .sessions
            .get(id)
            .is_some_and(|entry| entry.started)
    }

    /// Notes what a session that opened goes on from, and answers whether such a prompt began its chat. A write that fails costs the note of this one after a restart,
    /// never the session: [`Self::prompt_leaves`] is what must be on disk.
    pub fn opened(&self, session: &Opened<'_>, now: u64) -> bool {
        let mut book = self.book(now);
        let known = book.record().sessions.get(session.id).copied();
        let from = session.from.and_then(|id| book.record().sessions.get(id));
        let started = session.by_origin
            || known.is_some_and(|entry| entry.started)
            || (!session.is_fork && from.is_some_and(|entry| entry.started));
        let prompted = known.is_some_and(|entry| entry.prompted)
            || session.from.is_some_and(|id| was_prompted(&book, id, now));

        if started || prompted {
            book.record_mut().put(
                session.id,
                Entry {
                    at: now,
                    prompted,
                    started,
                },
            );

            if let Err(error) = book.save() {
                eprintln!(
                    "[device-core] a session a prompt nobody typed began was not noted: {error}"
                );
            }
        }

        started
    }

    /// Notes that the prompt of this call leaves for this session. An error means it is not on disk, and the prompt must stay.
    pub fn prompt_leaves(&self, id: &str, call_id: &str, now: u64) -> Result<(), String> {
        if id.is_empty() {
            return Err("the agent gave its session no id".into());
        }

        let mut book = self.book(now);
        let record = book.record_mut();

        // Any call that is still good may have been in it.
        if record
            .lost_at
            .is_some_and(|at| now.saturating_sub(at) < MAX_ENVELOPE_AHEAD_MS)
        {
            return Err("the calls carried out before were lost".into());
        }

        let known = record.sessions.get(id).copied().unwrap_or_default();

        record.put(
            id,
            Entry {
                at: now,
                prompted: true,
                ..known
            },
        );
        record.calls.push(call_id.to_owned());

        let excess = record.calls.len().saturating_sub(MAX_CALLS);

        record.calls.drain(..excess);

        // The mark stays in memory, which costs a question more. The call does not: its prompt stayed.
        book.save().inspect_err(|_| {
            book.record_mut().calls.pop();
        })
    }

    /// Forgets a call that was noted and whose prompt then stayed. The mark of its session stays, which costs a question more.
    pub fn take_back(&self, call_id: &str, now: u64) {
        let mut book = self.book(now);

        book.record_mut().calls.retain(|id| id != call_id);

        if let Err(error) = book.save() {
            eprintln!("[device-core] a prompt that stayed is still noted: {error}");
        }
    }
}

fn was_prompted(book: &Ledger<Record>, id: &str, now: u64) -> bool {
    let Record {
        lost_at, sessions, ..
    } = book.record();

    book.is_unread()
        || lost_at.is_some_and(|at| now.saturating_sub(at) < KEEP_MS)
        || sessions.get(id).is_some_and(|entry| entry.prompted)
}

impl Record {
    /// Adds what was noted before the file could be read.
    fn join(&mut self, noted: Record) {
        for (id, noted) in noted.sessions {
            let entry = self.sessions.entry(id).or_default();

            entry.at = entry.at.max(noted.at);
            entry.prompted |= noted.prompted;
            entry.started |= noted.started;
        }
    }

    fn put(&mut self, id: &str, entry: Entry) {
        let sessions = &mut self.sessions;

        if sessions.len() >= MAX_SESSIONS && !sessions.contains_key(id) {
            sessions.retain(|_, other| entry.at.saturating_sub(other.at) < KEEP_MS);
        }

        while sessions.len() >= MAX_SESSIONS && !sessions.contains_key(id) {
            let Some(oldest) = sessions
                .iter()
                .min_by_key(|(_, other)| other.at)
                .map(|(id, _)| id.clone())
            else {
                break;
            };

            sessions.remove(&oldest);
        }

        sessions.insert(id.to_owned(), entry);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    const DAY: u64 = 24 * 60 * 60 * 1000;

    fn fresh(id: &str) -> Opened<'_> {
        Opened {
            id,
            by_origin: false,
            from: None,
            is_fork: false,
        }
    }

    #[test]
    fn a_prompt_is_on_disk_before_it_leaves_and_marks_that_session_alone() {
        let dir = TestDir::new("origin-sessions-prompt");
        let path = dir.path().join("sessions.json");
        let sessions = OriginSessions::open(&path, 1);

        assert!(!sessions.was_prompted("a", 1));
        assert!(!sessions.was_started("a", 1));
        sessions.prompt_leaves("a", "call", 1).unwrap();

        let again = OriginSessions::open(&path, 2);

        assert!(again.was_prompted("a", 2));
        assert!(!again.was_prompted("b", 2));
        // Written to by a key, not begun by one.
        assert!(!again.opened(
            &Opened {
                from: Some("a"),
                ..fresh("a")
            },
            2
        ));
        assert!(sessions.prompt_leaves("", "call", 1).is_err());
    }

    #[test]
    fn a_call_whose_prompt_left_is_known_after_a_restart_and_one_that_stayed_is_not() {
        let dir = TestDir::new("origin-sessions-calls");
        let path = dir.path().join("sessions.json");
        let sessions = OriginSessions::open(&path, 1);

        sessions.prompt_leaves("a", "first", 1).unwrap();
        assert!(sessions.prompt_leaves("", "no session", 1).is_err());

        let again = OriginSessions::open(&path, 2);

        assert!(again.had_call("first", 2));
        assert!(!again.had_call("no session", 2));

        for call in 0..MAX_CALLS {
            let call = format!("c{call}");

            again.book.lock().unwrap().record_mut().calls.push(call);
        }

        again.prompt_leaves("a", "last", 2).unwrap();
        assert!(!again.had_call("first", 2));
        assert!(again.had_call("last", 2));
        assert_eq!(again.book.lock().unwrap().record().calls.len(), MAX_CALLS);
    }

    #[test]
    fn a_chat_a_key_began_is_known_each_time_it_goes_on_and_a_fork_of_it_is_the_persons() {
        let dir = TestDir::new("origin-sessions-began");
        let path = dir.path().join("sessions.json");

        assert!(OriginSessions::open(&path, 1).opened(
            &Opened {
                by_origin: true,
                ..fresh("a")
            },
            1
        ));

        let sessions = OriginSessions::open(&path, 2);

        sessions.prompt_leaves("a", "call", 2).unwrap();
        assert!(sessions.opened(
            &Opened {
                from: Some("a"),
                ..fresh("a")
            },
            2
        ));
        // The agent did not have it any more: the chat goes on in a new one.
        assert!(sessions.opened(
            &Opened {
                from: Some("a"),
                ..fresh("b")
            },
            2
        ));
        assert!(!sessions.opened(
            &Opened {
                from: Some("a"),
                is_fork: true,
                ..fresh("c")
            },
            2
        ));
        assert_eq!(
            ["a", "b", "c", "d"].map(|id| sessions.was_started(id, 2)),
            [true, true, false, false]
        );
        // The fork holds what the key sent all the same.
        assert!(sessions.was_prompted("b", 2));
        assert!(sessions.was_prompted("c", 2));
        assert!(!sessions.opened(&fresh("d"), 2));
        assert!(!sessions.was_prompted("d", 2));
    }

    #[test]
    fn a_record_that_is_lost_or_cannot_be_read_counts_every_session_as_written_to() {
        let dir = TestDir::new("origin-sessions-lost");
        let path = dir.path().join("sessions.json");

        std::fs::write(&path, "{").unwrap();

        let sessions = OriginSessions::open(&path, 1);

        assert!(sessions.was_prompted("a", 1));
        // Never taken for begun by a key: that would change the mode of a chat of the person's.
        assert!(!sessions.opened(
            &Opened {
                from: Some("a"),
                ..fresh("a")
            },
            1
        ));
        // A new record does not make up for the one that was lost, for as long as an agent keeps a session.
        assert!(OriginSessions::open(&path, 2).was_prompted("c", 2));
        assert!(!OriginSessions::open(&path, 2).was_prompted("c", 2 + 181 * DAY));

        // Nor for the calls it held, until the last of them has expired. That time does not begin again with the app.
        let again = OriginSessions::open(&path, MAX_ENVELOPE_AHEAD_MS);

        assert!(again
            .prompt_leaves("b", "call", MAX_ENVELOPE_AHEAD_MS)
            .is_err());
        again
            .prompt_leaves("b", "call", 1 + MAX_ENVELOPE_AHEAD_MS)
            .unwrap();

        // One dated by a clock that was ahead counts from the first look at it, over a start of the app too.
        let ahead = dir.path().join("ahead.json");

        std::fs::write(&ahead, "{").unwrap();
        drop(OriginSessions::open(&ahead, 1000 * DAY));
        drop(OriginSessions::open(&ahead, DAY));

        let later = DAY + MAX_ENVELOPE_AHEAD_MS;

        assert!(OriginSessions::open(&ahead, later - 1)
            .prompt_leaves("b", "call", later - 1)
            .is_err());
        OriginSessions::open(&ahead, later)
            .prompt_leaves("b", "call", later)
            .unwrap();

        // A folder in its place cannot be read, and is not written over.
        let folder = dir.path().join("folder.json");

        std::fs::create_dir(&folder).unwrap();

        let unread = OriginSessions::open(&folder, 1);

        assert!(unread.was_prompted("a", 1));
        assert!(unread.prompt_leaves("a", "call", 1).is_err());
        assert!(folder.is_dir());
    }

    #[test]
    fn a_record_that_could_not_be_read_is_read_at_the_next_use_and_keeps_what_was_noted_meanwhile()
    {
        let dir = TestDir::new("origin-sessions-later");
        let path = dir.path().join("sessions.json");
        let kept = dir.path().join("kept.json");

        OriginSessions::open(&kept, 1)
            .prompt_leaves("a", "call", 1)
            .unwrap();
        std::fs::create_dir(&path).unwrap();

        let sessions = OriginSessions::open(&path, 2);

        assert!(sessions.was_prompted("b", 2));
        assert!(sessions.opened(
            &Opened {
                by_origin: true,
                ..fresh("c")
            },
            2
        ));
        assert!(sessions.prompt_leaves("c", "call", 2).is_err());

        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&kept, &path).unwrap();

        assert!(sessions.was_prompted("a", 3));
        assert!(!sessions.was_prompted("b", 3));
        // Noted before the file could be read, and on disk only now.
        sessions.prompt_leaves("c", "call", 3).unwrap();

        let again = OriginSessions::open(&path, 4);

        assert!(again.was_prompted("a", 4));
        assert!(again.was_prompted("c", 4));
        assert!(again.opened(&fresh("c"), 4));
        assert!(!again.was_prompted("b", 4));
    }

    #[test]
    fn a_prompt_that_could_not_be_noted_is_an_error_each_time_until_it_is() {
        let dir = TestDir::new("origin-sessions-unwritten");
        let folder = dir.path().join("gone");
        let sessions = OriginSessions::open(&folder.join("sessions.json"), 1);

        // A file where the folder belongs.
        std::fs::write(&folder, "").unwrap();
        assert!(sessions.prompt_leaves("a", "call", 1).is_err());
        assert!(sessions.prompt_leaves("a", "call", 1).is_err());
        assert!(!sessions.had_call("call", 1));
        std::fs::remove_file(&folder).unwrap();
        sessions.prompt_leaves("a", "call", 1).unwrap();
    }

    #[test]
    fn past_the_most_kept_the_ones_unused_the_longest_go() {
        let dir = TestDir::new("origin-sessions-many");
        let sessions = OriginSessions::open(&dir.path().join("sessions.json"), 1);

        {
            let mut book = sessions.book.lock().unwrap();

            for at in 0..MAX_SESSIONS as u64 {
                book.record_mut().put(
                    &format!("s{at}"),
                    Entry {
                        at,
                        prompted: true,
                        started: false,
                    },
                );
            }
        }

        sessions
            .prompt_leaves("new", "call", MAX_SESSIONS as u64)
            .unwrap();
        assert!(sessions.was_prompted("new", 1));
        assert!(sessions.was_prompted("s1", 1));
        assert!(!sessions.was_prompted("s0", 1));
        assert_eq!(
            sessions.book.lock().unwrap().record().sessions.len(),
            MAX_SESSIONS
        );
    }
}
