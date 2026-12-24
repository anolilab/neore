//! The Tier B session: one AppContainer profile made for the agent's session, the approved folders granted to it by a walk with the
//! journal of `journal.rs`, a folder of the session's own for the commands' private temp folders, and all of it undone at the end
//! or, after a crash, at the next start.
//!
//! **One session at a time on a computer.** A grant is made by writing a descriptor, and "exact restore" writes back the text read
//! before the grant. Two live sessions on overlapping folders would each record the other's entry as the original, and the first to
//! end would take the second's access away. So the session holds an exclusive lock file for its whole life
//! (`<data folder>/confine/session.lock`, opened with no sharing: the system drops it when the process dies); a second agent finds
//! the lock taken and is refused Tier B, with a plain message, instead of being given a grant the first one's end would undo. The
//! same lock is what lets a starting agent recover the journal of a crashed session knowing no live session owns it.
//!
//! **What is granted.** The approved folders (read, write, delete: the "modify" right) by the walk, and the session's folder for
//! private temp folders; the read-only folders of the policy (toolchains under the person's home) are **not** granted in Tier B:
//! a toolchain installed there (`nvm`, `rustup`) is not readable by a tool in this tier. Files moved into an approved folder from
//! elsewhere keep their own descriptor and are not readable either (a file created there inherits the grant).

use std::fs::File;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use super::journal::{Edit, Journal, Recovered, Store, MAX_OBJECTS};
use super::reach::{self, Reach};
use super::win::{self, Disk};
use super::{ancestors, config, dacl, machine, Recovery};
use crate::sandbox::Policy;
use crate::winpath;
use crate::winsys::Sid;

/// Read, write, execute, delete: what a tool needs in an approved folder (not `WRITE_DAC`, so it cannot widen its own access).
const MODIFY: u32 = 0x0013_01BF;

struct Session {
    /// Held for the session's life; the system releases it if the process dies.
    _lock: File,
    sid: Sid,
    scratch: PathBuf,
    granted: Vec<PathBuf>,
    /// The folders above the approved ones that were dealt with (changed or not), so each is looked at once per session.
    above: Vec<PathBuf>,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

/// What the latest opening-up of the folders above an approved folder did, in words: said when a shell cannot enter its folder, so
/// the report names which folder was not opened and why, not only that the shell was refused.
static ABOVE_REPORT: Mutex<Option<String>> = Mutex::new(None);

/// [`ABOVE_REPORT`], when a session has made one.
pub(super) fn above_report() -> Option<String> {
    ABOVE_REPORT
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

fn folder() -> Result<PathBuf, String> {
    let folder = config()?.data_dir.join("confine");

    std::fs::create_dir_all(&folder)
        .map_err(|error| format!("the confinement's folder could not be made: {error}"))?;

    Ok(folder)
}

fn journal_path(folder: &Path) -> PathBuf {
    folder.join("journal.json")
}

/// Takes the lock, or says that another session has it.
fn lock(folder: &Path) -> Result<File, String> {
    /// `ERROR_SHARING_VIOLATION`.
    const SHARING_VIOLATION: i32 = 32;

    std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .share_mode(0)
        .open(folder.join("session.lock"))
        .map_err(|error| {
            if error.raw_os_error() == Some(SHARING_VIOLATION) {
                "another Neore agent on this computer is using the Windows confinement (Tier B), which only one agent can at a time".to_owned()
            } else {
                format!("the confinement's lock could not be taken: {error}")
            }
        })
}

fn recover_in(folder: &Path) -> Result<Recovered, String> {
    Journal::recover(&journal_path(folder), &Disk, &win::delete_profile)
}

/// A recovery as the agent reports it: what was done, and whether the folders carry anything nobody has taken out.
fn recovery_of(done: Result<Recovered, String>) -> Recovery {
    match done {
        Ok(report) => Recovery {
            complete: report.complete(),
            lines: report.lines,
        },
        Err(error) => Recovery {
            complete: false,
            lines: vec![error],
        },
    }
}

/// A failed recovery is a plain refusal: the folders still carry an entry that nobody has taken out.
fn complete(recovery: Recovery) -> Result<Vec<String>, String> {
    if !recovery.complete {
        return Err(format!(
            "a crashed session's changes to your folders could not all be undone, so the Windows confinement stays off until they are ({})",
            recovery.lines.join("; ")
        ));
    }

    Ok(recovery.lines)
}

/// At the agent's start, before any tool runs: undoes what a session that crashed left. Takes the lock for the time it needs; a
/// lock someone else holds means that session is alive and its journal is not ours to touch.
pub(super) fn recover_at_start() -> Recovery {
    let nothing = Recovery {
        lines: Vec::new(),
        complete: true,
    };
    let Ok(folder) = folder() else {
        return nothing;
    };

    if !journal_path(&folder).exists() {
        return nothing;
    }

    let Ok(_lock) = lock(&folder) else {
        return nothing;
    };

    recovery_of(recover_in(&folder))
}

fn profile_name() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());

    format!("neore-confine-{}-{nanos:x}", std::process::id())
}

fn start() -> Result<Session, String> {
    let folder = folder()?;
    let lock = lock(&folder)?;

    // Whatever a crashed session left is undone before anything new is granted.
    for line in complete(recovery_of(recover_in(&folder)))? {
        eprintln!("neore-host agent: confinement recovery: {line}");
    }

    let mut journal = Journal::open(&journal_path(&folder))?;
    let name = profile_name();
    let scratch = folder.join(format!("tmp-{name}"));

    // Noted before they exist: a crash between the note and the making leaves a recovery nothing to undo, never the reverse.
    journal.note_profile(&name)?;
    journal.note_scratch(&scratch)?;

    let sid = win::create_profile(&name)?;

    std::fs::create_dir_all(&scratch)
        .map_err(|error| format!("the session's temp folder could not be made: {error}"))?;

    // By its real path, the form the approved folders and the run's temp folders have, so a prefix test between them is sound.
    let scratch = std::fs::canonicalize(&scratch)
        .map_err(|error| format!("the session's temp folder could not be resolved: {error}"))?;

    // The session's own folder is new: its descriptor is the data folder's, and removing the folder is its undo.
    let identity = sid.text();

    Disk.edit(&scratch, &mut |seen| {
        dacl::with_ace(&seen.dacl, &identity, MODIFY, true)
            .map(Edit::Set)
            .ok_or_else(|| "the session's temp folder has no list of entries to add to".to_owned())
    })?;

    Ok(Session {
        _lock: lock,
        sid,
        scratch,
        granted: Vec::new(),
        above: Vec::new(),
    })
}

/// The folder that holds the home folders (`C:\Users`), where a policy-expected machine entry lives, as text; `None` where the
/// policy does not expect one (the default). Read at every call.
fn expected_machine_folder() -> Option<PathBuf> {
    win::policy_expects_home_folder_grant()
        .then(machine::users_folder)
        .flatten()
}

/// What the folders above the approved folder that holds `cwd` mean for a shell that is to enter it, **read from their descriptors
/// now**: an entry an administrator made (or took out) since the session began counts at the next command, not at the next start.
/// `None` where no session holds a folder around `cwd`.
fn verdict_for(cwd: &Path) -> Option<(PathBuf, Reach)> {
    let slot = SESSION.lock().unwrap_or_else(PoisonError::into_inner);
    let session = slot.as_ref()?;
    let root = session
        .granted
        .iter()
        .filter(|root| winpath::inside(root, cwd))
        .max_by_key(|root| root.as_os_str().len())?;
    let machine = expected_machine_folder();
    let verdict = reach::judge(
        &Disk,
        root,
        Some(&session.sid.text()),
        &session.granted,
        machine.as_deref().and_then(Path::to_str),
        // The session has granted what it can: what the descriptors show is the whole answer.
        &|_| false,
    );

    Some((root.clone(), verdict))
}

/// Why the shell cannot enter `cwd` in this tier, in words for the person, when its approved folder is out of the container's reach
/// (`reach.rs`); `None` where it can. The one place a command is refused for it before it starts, and the cause worded when a shell
/// that started could not enter its folder.
pub(super) fn entry_problem(cwd: &Path) -> Option<String> {
    let (root, verdict) = verdict_for(cwd)?;

    reach::words(&winpath::plain(&root).to_string_lossy(), verdict)
}

/// What the folders above each of `roots` mean for the container, **before any session exists and without changing anything**: a
/// folder is fine when an entry is on it already or this account may change its permissions. For the agent's start notice, so the
/// cause is said when the folders are approved and not only when the first command fails. Only a folder out of reach is worded.
pub(super) fn roots_note(roots: &[PathBuf]) -> Option<String> {
    roots.iter().find_map(|root| root_note(root, roots))
}

/// [`roots_note`] for one folder, among the `approved` ones: what the add-folder step tells the person about it.
pub(super) fn root_note(root: &Path, approved: &[PathBuf]) -> Option<String> {
    let machine = expected_machine_folder();
    let verdict = reach::judge(
        &Disk,
        root,
        None,
        approved,
        machine.as_deref().and_then(Path::to_str),
        &win::can_change_permissions,
    );

    reach::notice(&winpath::plain(root).to_string_lossy(), verdict)
}

/// Makes sure the session exists and that the policy's approved folders (and the folders above them) are granted to it. Returns
/// the profile's SID text. An error is why Tier B cannot be had for this command; the caller says what that means for the person.
pub(super) fn ensure(policy: &Policy) -> Result<String, String> {
    let mut slot = SESSION.lock().unwrap_or_else(PoisonError::into_inner);

    if slot.is_none() {
        *slot = Some(start()?);
    }

    let session = slot.as_mut().expect("just made");
    let sid = session.sid.text();

    for root in &policy.writable {
        // The run's private folder lies under the session's, which inherits the grant.
        if root.starts_with(&session.scratch) || session.granted.contains(root) {
            continue;
        }

        // The folders on the way to it, each alone and not inherited: PowerShell's provider asks for the attributes of every one of
        // them when it enters the approved folder, and an AppContainer has no access to `C:\Users`. Those inside another approved
        // folder have the walk's grant already, and each is dealt with once. Named **before** anything is granted: a folder the
        // confinement will refuse (a network path) must not be granted first and again on every command.
        let all: Vec<PathBuf> = ancestors::of(&root.to_string_lossy())?
            .into_iter()
            .map(PathBuf::from)
            .filter(|path| {
                !session.above.contains(path)
                    && !policy
                        .writable
                        .iter()
                        .any(|approved| winpath::inside(approved, path))
            })
            .collect();
        // Where a policy says an administrator gave the machine the entry for the folder that holds the home folders, and it is
        // there, that folder is not changed: a user who may not change it would only fail, and the entry already gives what the
        // session's own would. Off by default; nothing else is skipped.
        let machine_folder = expected_machine_folder();
        let (covered, fresh): (Vec<PathBuf>, Vec<PathBuf>) = all.into_iter().partition(|path| {
            machine_folder.as_deref().is_some_and(|folder| {
                winpath::same(folder, path) && machine::is_in_place(&Disk, path)
            })
        });
        let mut journal = Journal::open(&journal_path(&folder()?))?;
        let granted = journal.grant(&Disk, root, &sid, MODIFY, MAX_OBJECTS, |_| {})?;

        // Granted from here on, whatever the folders above do: the next command does not grant it again.
        session.granted.push(root.clone());

        if !granted.failed.is_empty() {
            eprintln!(
                "neore-host agent: confinement: {} of the files and folders of an approved folder could not be given to the sandbox",
                granted.failed.len()
            );
        }

        if !granted.skipped.is_empty() {
            eprintln!(
                "neore-host agent: confinement: {} files with several names or links in an approved folder are not reachable by commands",
                granted.skipped.len()
            );
        }

        let opened = journal.grant_each(&Disk, root, &fresh, &sid, ancestors::RIGHTS, |_| {})?;

        *ABOVE_REPORT.lock().unwrap_or_else(PoisonError::into_inner) = Some(format!(
            "folders above the approved folder opened up for the shell: {} of {}{}",
            opened.changed,
            fresh.len(),
            opened
                .failed
                .first()
                .cloned()
                .or_else(|| opened
                    .skipped
                    .first()
                    .map(|(path, why)| format!("{}: {why}", path.display())))
                .map(|first| format!(" (first not opened: {first})"))
                .unwrap_or_default()
        ));

        if !opened.failed.is_empty() || !opened.skipped.is_empty() {
            eprintln!(
                "neore-host agent: confinement: {} of the {} folders above an approved folder could not be opened up for the shell (first: {})",
                opened.failed.len() + opened.skipped.len(),
                fresh.len(),
                opened
                    .failed
                    .first()
                    .cloned()
                    .or_else(|| opened
                        .skipped
                        .first()
                        .map(|(path, why)| format!("{}: {why}", path.display())))
                    .unwrap_or_default()
            );
        }

        session.above.extend(covered);
        session.above.extend(fresh);
    }

    Ok(sid)
}

/// Where a run's private temp folder goes in this tier: under the session's own folder.
pub(super) fn temp_base(policy: &Policy) -> Result<PathBuf, String> {
    ensure(policy)?;

    SESSION
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
        .map(|session| session.scratch.clone())
        .ok_or_else(|| "the session ended".to_owned())
}

/// Ends the session: restores the folders, deletes the profile, removes the session's folder, releases the lock.
pub(super) fn end() {
    let session = SESSION
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take();

    let Some(session) = session else {
        return;
    };
    let Ok(folder) = folder() else {
        return;
    };

    // The lock is still ours while the journal is undone.
    let recovery = recovery_of(recover_in(&folder));

    if !recovery.complete {
        eprintln!(
            "neore-host agent: confinement: the session's changes could not all be undone and will be at the next start ({})",
            recovery.lines.join("; ")
        );
    }

    drop(session);
}
