//! The coding-agent sessions that are open in this app right now.
//!
//! The core never runs an agent: the desktop does. It still has to answer "is this session open?" for a reader that
//! names a session (a ticket), and that answer must not be something a caller says. So a session is known here in two
//! steps. A verified `acp_start` for this computer is remembered as an *expected* session, with the agent key, folder
//! id and worktree id the core itself read from the signed call (`acp_prepare`). Only when the desktop reports that
//! the agent really started (`opened`) does it become *open*; `closed` ends it. A session that is not in the open
//! list is not open: the registry fails closed, a full list refuses and never drops an open session.
//!
//! The list is memory only: an agent dies with this process, so nothing survives a restart. A pairing or an unpair
//! empties it, since a session belongs to the account that started it.
//!
//! Each open session has a `serial`. A reader that works while a session may end asks [`OpenSessions::still_open`]
//! with the serial it was given before it hands anything out: a session closed meanwhile, or closed and started
//! again under the same id, no longer matches.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

/// Open sessions kept. A full list refuses another `opened`; it never forgets one that is open.
pub const MAX_OPEN_SESSIONS: usize = 256;
/// Sessions a verified start announced and the desktop has not reported yet. The oldest is dropped when it is full.
pub const MAX_EXPECTED_SESSIONS: usize = 64;

/// What the core read from the signed start, never from the desktop's report.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionIdentity {
    pub agent_key: String,
    pub device_id: String,
    pub folder_id: String,
    pub worktree_id: Option<String>,
}

/// An open session and the serial that tells it from an earlier or later one of the same id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenSession {
    pub identity: SessionIdentity,
    pub serial: u64,
}

#[derive(Default)]
struct Inner {
    expected: VecDeque<(String, SessionIdentity)>,
    /// Moves with every [`OpenSessions::clear`].
    generation: u64,
    next_serial: u64,
    open: HashMap<String, OpenSession>,
}

#[derive(Default)]
pub struct OpenSessions {
    inner: Mutex<Inner>,
}

impl OpenSessions {
    /// Read before a call is verified and handed to [`Self::expect`]: a pairing that lands in between moves it.
    pub fn generation(&self) -> u64 {
        self.inner.lock().unwrap().generation
    }

    /// A verified start announced this session. Does nothing for a session that is already open (a redelivered
    /// call must not change what an open session is bound to), or when `generation` is not the current one: the
    /// call was verified under a pairing that has gone.
    pub fn expect(&self, generation: u64, session_id: &str, identity: SessionIdentity) {
        let mut inner = self.inner.lock().unwrap();

        if inner.generation != generation || inner.open.contains_key(session_id) {
            return;
        }

        inner.expected.retain(|(id, _)| id != session_id);

        if inner.expected.len() >= MAX_EXPECTED_SESSIONS {
            inner.expected.pop_front();
        }

        inner.expected.push_back((session_id.to_owned(), identity));
    }

    /// The desktop says the agent of this session started. `true` only for a session a verified start announced.
    pub fn opened(&self, session_id: &str) -> bool {
        let mut inner = self.inner.lock().unwrap();

        if inner.open.contains_key(session_id) {
            return true;
        }

        let Some(position) = inner.expected.iter().position(|(id, _)| id == session_id) else {
            return false;
        };

        if inner.open.len() >= MAX_OPEN_SESSIONS {
            return false;
        }

        let Some((_, identity)) = inner.expected.remove(position) else {
            return false;
        };

        inner.next_serial += 1;

        let serial = inner.next_serial;

        inner
            .open
            .insert(session_id.to_owned(), OpenSession { identity, serial });

        true
    }

    /// The session ended, or its start failed. Forgets it in both lists.
    pub fn closed(&self, session_id: &str) {
        let mut inner = self.inner.lock().unwrap();

        inner.open.remove(session_id);
        inner.expected.retain(|(id, _)| id != session_id);
    }

    /// Forgets every session: a pairing or an unpair.
    pub fn clear(&self) {
        let mut inner = self.inner.lock().unwrap();

        inner.generation += 1;
        inner.open.clear();
        inner.expected.clear();
    }

    /// The open session of this id, or `None`.
    pub fn get(&self, session_id: &str) -> Option<OpenSession> {
        self.inner.lock().unwrap().open.get(session_id).cloned()
    }

    /// What a verified start that has not opened yet announced under this id.
    pub fn expected(&self, session_id: &str) -> Option<SessionIdentity> {
        let inner = self.inner.lock().unwrap();

        inner
            .expected
            .iter()
            .find(|(id, _)| id == session_id)
            .map(|(_, identity)| identity.clone())
    }

    /// Whether the session is still the one `serial` named.
    pub fn still_open(&self, session_id: &str, serial: u64) -> bool {
        self.inner
            .lock()
            .unwrap()
            .open
            .get(session_id)
            .is_some_and(|open| open.serial == serial)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(folder: &str) -> SessionIdentity {
        SessionIdentity {
            agent_key: "agent".into(),
            device_id: "dev".into(),
            folder_id: folder.into(),
            worktree_id: None,
        }
    }

    #[test]
    fn a_session_is_open_only_after_a_verified_start_and_the_desktops_report() {
        let sessions = OpenSessions::default();

        // The desktop cannot open what no verified start announced.
        assert!(!sessions.opened("s1"));
        assert!(sessions.get("s1").is_none());

        sessions.expect(sessions.generation(), "s1", identity("f1"));

        // Announced is not open.
        assert!(sessions.get("s1").is_none());
        assert!(sessions.opened("s1"));

        let open = sessions.get("s1").unwrap();

        assert_eq!(open.identity, identity("f1"));
        assert!(sessions.still_open("s1", open.serial));
    }

    #[test]
    fn closing_ends_a_session_and_a_failed_start_is_forgotten() {
        let sessions = OpenSessions::default();

        sessions.expect(sessions.generation(), "s1", identity("f1"));
        assert!(sessions.opened("s1"));
        sessions.closed("s1");
        assert!(sessions.get("s1").is_none());

        // A start that failed before it opened: closing drops the announcement, so a late `opened` finds nothing.
        sessions.expect(sessions.generation(), "s2", identity("f1"));
        sessions.closed("s2");
        assert!(!sessions.opened("s2"));
    }

    #[test]
    fn a_session_closed_while_a_read_is_in_flight_no_longer_matches() {
        let sessions = OpenSessions::default();

        sessions.expect(sessions.generation(), "s1", identity("f1"));
        assert!(sessions.opened("s1"));

        let serial = sessions.get("s1").unwrap().serial;

        // The reader holds `serial`, the session ends, and even a new session under the same id is not the one it started with.
        sessions.closed("s1");
        assert!(!sessions.still_open("s1", serial));

        sessions.expect(sessions.generation(), "s1", identity("f1"));
        assert!(sessions.opened("s1"));
        assert!(!sessions.still_open("s1", serial));
        assert!(sessions.still_open("s1", sessions.get("s1").unwrap().serial));
    }

    #[test]
    fn a_pairing_change_empties_both_lists() {
        let sessions = OpenSessions::default();

        sessions.expect(sessions.generation(), "open", identity("f1"));
        assert!(sessions.opened("open"));
        sessions.expect(sessions.generation(), "waiting", identity("f2"));
        sessions.clear();

        assert!(sessions.get("open").is_none());
        assert!(!sessions.opened("waiting"));
    }

    #[test]
    fn a_redelivered_start_does_not_rebind_an_open_session() {
        let sessions = OpenSessions::default();

        sessions.expect(sessions.generation(), "s1", identity("f1"));
        assert!(sessions.opened("s1"));
        sessions.expect(sessions.generation(), "s1", identity("other-folder"));

        assert_eq!(sessions.get("s1").unwrap().identity, identity("f1"));

        // Reporting it open again changes nothing, including the serial.
        let serial = sessions.get("s1").unwrap().serial;

        assert!(sessions.opened("s1"));
        assert!(sessions.still_open("s1", serial));
    }

    #[test]
    fn the_latest_announcement_of_an_unopened_session_is_the_one_that_opens() {
        let sessions = OpenSessions::default();

        sessions.expect(sessions.generation(), "s1", identity("f1"));
        sessions.expect(sessions.generation(), "s1", identity("f2"));
        assert!(sessions.opened("s1"));

        assert_eq!(sessions.get("s1").unwrap().identity, identity("f2"));
    }

    #[test]
    fn a_start_verified_before_a_pairing_change_is_not_recorded_after_it() {
        let sessions = OpenSessions::default();
        let verified_under = sessions.generation();

        sessions.clear();
        sessions.expect(verified_under, "s1", identity("f1"));

        assert!(!sessions.opened("s1"));

        sessions.expect(sessions.generation(), "s1", identity("f1"));
        assert!(sessions.opened("s1"));
    }

    #[test]
    fn the_lists_are_bounded_and_a_full_list_never_forgets_an_open_session() {
        let sessions = OpenSessions::default();

        for number in 0..MAX_EXPECTED_SESSIONS + 5 {
            sessions.expect(sessions.generation(), &format!("e{number}"), identity("f1"));
        }

        // The oldest announcements were dropped to make room; the newest are kept.
        assert!(!sessions.opened("e0"));
        assert!(sessions.opened(&format!("e{}", MAX_EXPECTED_SESSIONS + 4)));

        sessions.clear();

        for number in 0..MAX_OPEN_SESSIONS {
            let id = format!("s{number}");

            sessions.expect(sessions.generation(), &id, identity("f1"));
            assert!(sessions.opened(&id));
        }

        sessions.expect(sessions.generation(), "one-too-many", identity("f1"));

        assert!(!sessions.opened("one-too-many"));
        assert!(sessions.get("one-too-many").is_none());
        assert!(sessions.get("s0").is_some());
    }
}
