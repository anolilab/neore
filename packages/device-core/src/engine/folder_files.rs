//! The files view of an open coding-agent thread, for this computer's own window.
//!
//! The page never names a folder or a path to open: it hands over a ticket the backend signed (ids and times, `files`
//! domain) and a RELATIVE path, and the core decides everything else. A request is served only when ALL of these hold,
//! each judged here and none taken from the caller:
//!
//! - the ticket verifies under this computer's pairing and has not expired;
//! - the session it names is open now (`acp_sessions`, which the core fills from the signed start and the desktop's
//!   report), under this pairing, for the very folder and worktree the ticket names;
//! - the folder is still approved for the session's agent, and its files switch (set only in the local window, off by
//!   default, off again by every pairing and unpair) is on.
//!
//! The root comes from the approval (`consent_for_id`, which also covers a registered worktree), never from the request.
//! After a read, the session, the switch and the pairing are looked at again: a session that ended while the file was
//! read gives nothing. Nothing is posted, queued or logged with a path or a byte; the answer goes back to the caller only.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::{now_ms, usable_pairing, DeviceState};
use crate::acp_worktree::{consent_for_id, files_on};
use crate::envelope::{verify_files_ticket, Signed};
use crate::folder_view::{self, FileRead, ViewKind};

pub const NOT_OPEN: &str = "that session is not open on this computer";
pub const SWITCHED_OFF: &str = "the files view is switched off for this folder";
pub const NOT_APPROVED: &str = "that folder is not approved on this computer";
pub const RATE_LIMITED: &str = "too many requests; try again in a moment";
pub const CHANGED: &str = "the session or the switch changed while the file was read";

/// Reads and listings at once.
const MAX_AT_ONCE: usize = 4;
/// Requests of any kind in [`WINDOW`].
const MAX_PER_WINDOW: usize = 30;
const WINDOW: Duration = Duration::from_secs(10);

/// What the core lets one computer's window do at a time. Provisional numbers, kept in the core so a page that is
/// hostile or only busy cannot read a whole disk through it.
#[derive(Default)]
pub(crate) struct FilesLimiter {
    reading: AtomicUsize,
    recent: Mutex<VecDeque<Instant>>,
    searching: AtomicBool,
}

struct Permit<'a> {
    limiter: &'a FilesLimiter,
    search: bool,
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        if self.search {
            self.limiter.searching.store(false, Ordering::SeqCst);
        } else {
            self.limiter.reading.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

impl FilesLimiter {
    fn acquire(&self, search: bool) -> Result<Permit<'_>, &'static str> {
        {
            let mut recent = self.recent.lock().unwrap();
            let now = Instant::now();

            while recent
                .front()
                .is_some_and(|at| now.duration_since(*at) > WINDOW)
            {
                recent.pop_front();
            }

            if recent.len() >= MAX_PER_WINDOW {
                return Err(RATE_LIMITED);
            }

            recent.push_back(now);
        }

        let taken = if search {
            !self.searching.swap(true, Ordering::SeqCst)
        } else if self.reading.fetch_add(1, Ordering::SeqCst) < MAX_AT_ONCE {
            true
        } else {
            self.reading.fetch_sub(1, Ordering::SeqCst);
            false
        };

        // Lazily: a permit that was never taken must not give a place back when it is dropped.
        taken
            .then(|| Permit {
                limiter: self,
                search,
            })
            .ok_or(RATE_LIMITED)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FilesOp {
    List,
    Read,
    /// The whole file, for a copy the person saves.
    Save,
    Search,
}

/// What the page asks: an operation and a relative path or a name query. Never a folder.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FilesRequest {
    #[serde(default)]
    pub after: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    pub op: FilesOp,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub rel: String,
}

/// The folder a ticket is for, as the person approved it, for the question the window asks before the first read.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesCheck {
    pub folder_id: String,
    pub folder_label: String,
}

/// An answer: a description (JSON) and, for a read of text, an image or a PDF, the bytes (empty for an empty file).
#[derive(Debug)]
pub struct FilesAnswer {
    pub bytes: Option<Vec<u8>>,
    pub meta: String,
}

/// A ticket that passed every check, with what the recheck after the work compares against.
pub(crate) struct Authorized {
    folder_id: String,
    folder_label: String,
    pairing_epoch: u64,
    root: String,
    serial: u64,
    session_id: String,
}

impl DeviceState {
    /// The folders whose files switch the person turned on (ids only, in order), for the signed manifest.
    pub(crate) fn files_folders(&self) -> Vec<String> {
        self.settings()
            .folder_features
            .iter()
            .filter(|(_, features)| features.files)
            .map(|(folder_id, _)| folder_id.clone())
            .collect()
    }

    pub(crate) fn authorize_files(&self, ticket: &Signed) -> Result<Authorized, String> {
        let pairing_epoch = self.pairing_epoch.load(Ordering::SeqCst);
        let settings = self.settings();
        let pairing = usable_pairing(&settings)?;
        let ticket = verify_files_ticket(&pairing.secret, &pairing.device_id, ticket, now_ms())?;
        let open = self.acp_sessions.get(&ticket.session_id).ok_or(NOT_OPEN)?;

        // The ticket is for this session's own folder and worktree under this pairing, nothing wider.
        if open.identity.device_id != pairing.device_id
            || open.identity.folder_id != ticket.folder_id
            || open.identity.worktree_id != ticket.worktree_id
        {
            return Err(NOT_OPEN.into());
        }

        if !files_on(&settings, &ticket.folder_id) {
            return Err(SWITCHED_OFF.into());
        }

        let root = consent_for_id(
            &settings,
            Some(&open.identity.agent_key),
            &ticket.folder_id,
            ticket.worktree_id.as_deref(),
        )
        .ok_or(NOT_APPROVED)?;

        Ok(Authorized {
            folder_id: ticket.folder_id,
            folder_label: root.consent.folder_label.clone(),
            pairing_epoch,
            root: root.path().to_owned(),
            serial: open.serial,
            session_id: ticket.session_id,
        })
    }

    /// Whether what authorized a request still holds: the same session, the switch on, the pairing unchanged.
    pub(crate) fn files_still_authorized(&self, authorized: &Authorized) -> bool {
        self.pairing_epoch.load(Ordering::SeqCst) == authorized.pairing_epoch
            && self
                .acp_sessions
                .still_open(&authorized.session_id, authorized.serial)
            && files_on(&self.settings(), &authorized.folder_id)
    }

    /// What the window asks the person before the first read of a folder: which folder it is. Judges the ticket as a read
    /// would, and reads nothing.
    pub fn folder_files_check(&self, ticket: &Signed) -> Result<FilesCheck, String> {
        let authorized = self.authorize_files(ticket)?;

        Ok(FilesCheck {
            folder_id: authorized.folder_id,
            folder_label: authorized.folder_label,
        })
    }

    /// One list, read, save or search of the open session's folder. Runs on the caller's thread: the napi layer puts it on the
    /// blocking pool. A refusal of the path itself (a secret name, a link, too large) is an answer, `kind: "refused"` with its
    /// reason; an error is only a refusal to serve the caller at all.
    pub fn folder_files(
        &self,
        ticket: &Signed,
        request: &FilesRequest,
    ) -> Result<FilesAnswer, String> {
        let authorized = self.authorize_files(ticket)?;
        let _permit = self.files_limiter.acquire(request.op == FilesOp::Search)?;
        let root = Path::new(&authorized.root);
        let answer = match request.op {
            FilesOp::List => folder_view::list(
                root,
                &request.rel,
                request.after.as_deref(),
                request.limit.unwrap_or(folder_view::MAX_PAGE),
            )
            .map(|page| (json(&page), None)),
            FilesOp::Read => {
                let read = folder_view::read(root, &request.rel);
                let has_bytes =
                    matches!(read.kind, ViewKind::Text | ViewKind::Image | ViewKind::Pdf);

                Ok((json(&read), has_bytes.then_some(read.bytes)))
            }
            FilesOp::Save => {
                let whole = folder_view::read_whole(root, &request.rel);
                let has_bytes = whole.kind == ViewKind::Whole;

                Ok((json(&whole), has_bytes.then_some(whole.bytes)))
            }
            FilesOp::Search => folder_view::search_names(
                root,
                request.query.as_deref().unwrap_or_default(),
                request.limit.unwrap_or(folder_view::MAX_SEARCH_HITS),
            )
            .map(|hits| (json(&hits), None)),
        };
        let (meta, bytes) = match answer {
            Ok((meta, bytes)) => (meta?, bytes),
            Err(reason) => (json(&FileRead::refused(reason, 0))?, None),
        };

        self.still_served(&authorized, FilesAnswer { bytes, meta })
    }

    /// A session that ended, a switch turned off or a pairing that moved while the work ran gives nothing.
    fn still_served(
        &self,
        authorized: &Authorized,
        answer: FilesAnswer,
    ) -> Result<FilesAnswer, String> {
        if self.files_still_authorized(authorized) {
            Ok(answer)
        } else {
            Err(CHANGED.into())
        }
    }
}

fn json(value: &impl Serialize) -> Result<String, String> {
    serde_json::to_string(value).map_err(|error| error.to_string())
}

#[cfg(all(test, unix))]
mod tests;
