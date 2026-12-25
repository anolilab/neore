//! The folder of Neore's own agent's saved sessions: one append-only file of JSON lines per session, on the machine the
//! agent runs on (the computer, or the server for a server session).
//!
//! This half holds only the files: where they are, how a line is added, how a file is read back and repaired, and the
//! three ways a record leaves (one session, all of them, and the retention cap). What a line *means* is the agent's
//! (`agent/acp/saved.rs`). It is not behind the `agent` feature, because the desktop deletes records on an unpair and a
//! server host deletes them on a removal, and neither build links the agent.
//!
//! * One file per session, `neore-<32 lowercase hex>.jsonl`. A name that does not have exactly that shape is never opened,
//!   deleted or swept, so a client-supplied id cannot name another path and a case-insensitive disk (Windows, macOS) cannot
//!   hold two files for one id.
//! * A line is written whole in one `write` to a file opened for append and ends in `\n`, so a crash leaves at most one torn
//!   last line, which [`Folder::load`] drops and removes before anything is added behind it.
//! * Where: `~/.neore/agent/sessions` (mode 0700, files 0600), and on Windows `%LOCALAPPDATA%\Neore\agent\sessions`
//!   (the user's own local application data, which a roaming profile does not copy).
//! * A record is removed 30 days after the last write at the latest ([`RETENTION`]); a removal of a file that another process
//!   holds open is retried, and on Windows a file open for append can be deleted (Rust opens with all share modes).
//! * **Which folder.** The agent saves in the folder named by [`FOLDER_VARIABLE`] in its own environment, else the person's
//!   own ([`Folder::default_location`]). Both starters (the computer's core and a server's host) put the folder THEY would
//!   delete from into that variable when they start the agent (`agent_policy::prepare`), so a `HOME` the person sets for the
//!   agent's tools moves neither. [`delete`] is the one delete the host (`forget_sessions`) and the desktop's addon share: it
//!   reads the same variable from its own process, so a save and a delete cannot name two folders. Its answers are fixed
//!   phrases, never a path.

use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde_json::Value;

use crate::config_dir::{self, Platform};
use crate::launch::{is_launch_id, private_dir, unique_hex};

/// A record is kept this long after the last write to its file (decision 11.1 of the plan).
pub const RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// The longest line, in bytes. The writer cuts what it can before this; a line past it is refused.
pub const MAX_LINE: usize = 2 * 1024 * 1024;
/// The most one file holds, in bytes: past it nothing more is saved for that session.
pub const MAX_FILE: u64 = 32 * 1024 * 1024;
/// What is kept free at the end of a file for the one line that says its saving stopped ([`Folder::append_last`]).
pub const STOP_ROOM: u64 = 16 * 1024;
/// The version of the file format, in every header.
pub const FORMAT: u64 = 1;

/// The variable that names the folder of saved sessions the agent saves in (see the module's "Which folder").
pub const FOLDER_VARIABLE: &str = "NEORE_AGENT_SESSIONS_DIR";
/// The most ids one delete names.
pub const MAX_IDS: usize = 1000;
/// What a delete answers when it fails: fixed phrases, since an operating-system message would carry a path.
pub const NOT_AN_ID: &str = "not a saved session id";
pub const NOT_DELETED: &str = "saved sessions could not be deleted";
pub const TOO_MANY: &str = "too many saved sessions named";

const PREFIX: &str = "neore-";
const SUFFIX: &str = ".jsonl";
/// A removal that fails (an antivirus scan or an indexer holds the file) is tried this many times, a moment apart.
const REMOVE_TRIES: u32 = 5;
const REMOVE_PAUSE: Duration = Duration::from_millis(60);

/// Whether `id` is exactly the shape of an id this agent makes: `neore-` and 32 lowercase hexadecimal digits (a launch
/// id's shape, `launch::is_launch_id`).
pub fn is_session_id(id: &str) -> bool {
    id.strip_prefix(PREFIX).is_some_and(is_launch_id)
}

/// A new session id. It names a file, it is not a secret; the file is made with `create_new` besides.
pub fn new_session_id() -> String {
    format!("{PREFIX}{}", unique_hex(16))
}

/// The folder of the agent's own files on this machine: `~/.neore/agent`, and on Windows the user's local application
/// data, `%LOCALAPPDATA%\Neore\agent` (which a roaming profile does not copy). `None` when the machine names none.
///
/// The one definition of that folder: a standalone start resolves it once (`launch_policy::Dirs::data_dir`) and judges its
/// roots against it, and the saved sessions and the scratch folder are made in it. `platform` and `get` are as for
/// [`crate::config_dir::home`], so a test can name either platform's answer.
pub fn agent_data_dir(
    platform: Platform,
    get: impl Fn(&str) -> Option<OsString>,
) -> Option<PathBuf> {
    if platform == Platform::Windows {
        let local = config_dir::absolute(&get, "LOCALAPPDATA")
            .filter(|path| path.parent().is_some())
            .or_else(|| {
                config_dir::home(platform, &get).map(|home| home.join("AppData").join("Local"))
            })?;

        return Some(local.join("Neore").join("agent"));
    }

    config_dir::home(platform, get).map(|home| home.join(".neore").join("agent"))
}

/// [`agent_data_dir`] for this computer and its environment.
pub fn own_data_dir() -> Option<PathBuf> {
    agent_data_dir(Platform::current(), |name| std::env::var_os(name))
}

/// What reading a file back found.
#[derive(Debug)]
pub struct Log {
    /// The whole lines that parse, in order. A line in the middle that does not parse is left out.
    pub records: Vec<Value>,
}

/// How an append ended.
#[derive(Debug, PartialEq, Eq)]
pub enum Appended {
    Written,
    /// The file is at its size limit: nothing was written.
    Full,
    /// The file is gone (the person deleted the session): nothing was written and nothing is made again.
    Gone,
    /// The line is longer than [`MAX_LINE`]: nothing was written.
    TooLong,
}

/// The folder of saved sessions.
#[derive(Clone, Debug)]
pub struct Folder {
    path: PathBuf,
}

impl Folder {
    /// The folder of this user on this machine, `None` when the machine names no home folder.
    pub fn default_location() -> Option<Folder> {
        own_data_dir().map(|dir| Folder {
            path: dir.join("sessions"),
        })
    }

    /// A folder at `path` (a test, or a starter that names one).
    pub fn at(path: impl Into<PathBuf>) -> Folder {
        Folder { path: path.into() }
    }

    /// The one choice of where saved sessions are, for the agent that writes them and for every delete: `dir` (the value of
    /// [`FOLDER_VARIABLE`]) when given, else the person's own folder, else none. A folder that is not an absolute path is an
    /// error, never a relative place.
    pub fn choose(dir: Option<&str>) -> Result<Option<Folder>, String> {
        match dir {
            Some(dir) if Path::new(dir).is_absolute() => Ok(Some(Folder::at(dir))),
            Some(_) => Err(format!("{FOLDER_VARIABLE}: expected an absolute path")),
            None => Ok(Folder::default_location()),
        }
    }

    /// [`Folder::choose`] with the variable of this process: what every delete uses, and what a starter hands the agent.
    pub(crate) fn of_this_process() -> Result<Option<Folder>, String> {
        // A blank value is no value, as the agent reads its settings (`Vars::get`), so both choose the same place.
        let value = std::env::var(FOLDER_VARIABLE)
            .ok()
            .filter(|value| !value.trim().is_empty());

        Folder::choose(value.as_deref())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn file(&self, id: &str) -> io::Result<PathBuf> {
        if !is_session_id(id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "not a session id",
            ));
        }

        Ok(self.path.join(format!("{id}{SUFFIX}")))
    }

    /// Makes the file of a new session with its first line. It fails when the file exists.
    pub fn create(&self, id: &str, header: &Value) -> io::Result<()> {
        let file = self.file(id)?;
        let mut line = serde_json::to_string(header).map_err(io::Error::other)?;

        line.push('\n');
        // Also a folder that exists with wider rights is set to 0700.
        private_dir(&self.path)?;

        let mut options = OpenOptions::new();

        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);

        options.open(file)?.write_all(line.as_bytes())
    }

    /// Adds one line to the end of an existing file, leaving [`STOP_ROOM`] free for [`Folder::append_last`]. The file is
    /// opened for each line and never made here, so a session that was deleted while it ran stays deleted.
    pub fn append(&self, id: &str, record: &Value) -> io::Result<Appended> {
        self.append_within(id, record, MAX_FILE - STOP_ROOM)
    }

    /// The line that says a session's saving stopped: it may use the room [`Folder::append`] leaves.
    pub fn append_last(&self, id: &str, record: &Value) -> io::Result<Appended> {
        self.append_within(id, record, MAX_FILE)
    }

    fn append_within(&self, id: &str, record: &Value, limit: u64) -> io::Result<Appended> {
        let file = self.file(id)?;
        let mut line = serde_json::to_string(record).map_err(io::Error::other)?;

        line.push('\n');

        if line.len() > MAX_LINE {
            return Ok(Appended::TooLong);
        }

        let mut handle = match OpenOptions::new().append(true).open(&file) {
            Ok(handle) => handle,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Appended::Gone),
            Err(error) => return Err(error),
        };

        if handle.metadata()?.len() + line.len() as u64 > limit {
            return Ok(Appended::Full);
        }

        // The whole line in one write.
        handle.write_all(line.as_bytes())?;

        Ok(Appended::Written)
    }

    /// Reads a session back. `Ok(None)` is a session that is not here. A line cut off at the end is removed from the file
    /// before this returns, so the next line added does not join it.
    pub fn load(&self, id: &str) -> io::Result<Option<Log>> {
        let file = self.file(id)?;
        let mut bytes = Vec::new();

        match File::open(&file) {
            Ok(mut handle) => {
                // One byte more than the most a file holds tells a file that is longer from one that is not.
                (&mut handle).take(MAX_FILE + 1).read_to_end(&mut bytes)?;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        }

        if bytes.len() as u64 > MAX_FILE {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "the saved session is larger than a record can be",
            ));
        }

        // What follows the last newline is a line that was not finished.
        let whole = bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |at| at + 1);
        let tail = &bytes[whole..];
        let mut records: Vec<Value> = bytes[..whole]
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.iter().all(u8::is_ascii_whitespace))
            .filter_map(|line| serde_json::from_slice(line).ok())
            .collect();

        if !tail.iter().all(u8::is_ascii_whitespace) {
            match serde_json::from_slice::<Value>(tail) {
                // Written whole, and only its newline is missing.
                Ok(record) => {
                    records.push(record);
                    OpenOptions::new()
                        .append(true)
                        .open(&file)?
                        .write_all(b"\n")?;
                }
                Err(_) => {
                    OpenOptions::new()
                        .write(true)
                        .open(&file)?
                        .set_len(whole as u64)?;
                }
            }
        }

        Ok(Some(Log { records }))
    }

    /// The tool result the line of session `id` marked `handle` holds (`"t":"result"`, `"h":handle`): its text, as it was
    /// written (scrubbed and cut), and whether it was an error. Read only: unlike [`Folder::load`] it never repairs a line
    /// that is still being written (the agent's own writer may be in the middle of one), so it can run beside the writer. A
    /// file that is not a regular file of the shape this agent makes is not read, and a file the person deleted is `Ok(None)`.
    pub fn result_of(&self, id: &str, handle: u32) -> io::Result<Option<(String, bool)>> {
        let file = self.file(id)?;

        match fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_file() => {}
            Ok(_) => return Ok(None),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        }

        let mut bytes = Vec::new();

        File::open(&file)?
            .take(MAX_FILE + 1)
            .read_to_end(&mut bytes)?;

        // What follows the last newline is a line not finished yet (or cut off): never read.
        let whole = bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |at| at + 1);
        let marker = br#""t":"result""#;

        for line in bytes[..whole].split(|byte| *byte == b'\n') {
            if !line.windows(marker.len()).any(|window| window == marker) {
                continue;
            }

            let Ok(record) = serde_json::from_slice::<Value>(line) else {
                continue;
            };

            if record.get("t").and_then(Value::as_str) == Some("result")
                && record.get("h").and_then(Value::as_u64) == Some(u64::from(handle))
            {
                let content = record.get("content").and_then(Value::as_str);

                return Ok(content.map(|content| {
                    (
                        content.to_owned(),
                        record.get("error").and_then(Value::as_bool) == Some(true),
                    )
                }));
            }
        }

        Ok(None)
    }

    /// Removes the saved session `id`. `Ok(false)` is one that was not here.
    pub fn remove(&self, id: &str) -> io::Result<bool> {
        remove_file(&self.file(id)?)
    }

    /// Removes every saved session: only files of the shape this agent makes, in this folder, never a link. Returns how many
    /// went. A file that cannot be removed does not stop the others: the first error is returned after the rest were tried.
    pub fn remove_all(&self) -> io::Result<usize> {
        self.remove_where(|_| true)
    }

    /// Removes the sessions whose file was last written at least `retention` before `now`. Returns how many went.
    pub fn sweep(&self, now: SystemTime, retention: Duration) -> usize {
        self.remove_where(|modified| {
            now.duration_since(modified)
                .is_ok_and(|age| age >= retention)
        })
        .unwrap_or(0)
    }

    /// The ids of the saved sessions here.
    pub fn ids(&self) -> Vec<String> {
        self.entries()
            .unwrap_or_default()
            .into_iter()
            .map(|(id, _, _)| id)
            .collect()
    }

    /// The saved sessions of this folder: id, path and the time of the last write. Only regular files with a name of the shape;
    /// a link is not followed and not listed. A folder that is not there holds none; one that cannot be read is an error, so a
    /// delete of "everything" never reports success for a folder it could not look into.
    fn entries(&self) -> io::Result<Vec<(String, PathBuf, SystemTime)>> {
        let entries = match fs::read_dir(&self.path) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };

        Ok(entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let id = name.strip_suffix(SUFFIX)?;
                // `symlink_metadata`: a link is not a file of ours, whatever it points at.
                let meta = fs::symlink_metadata(entry.path()).ok()?;

                (is_session_id(id) && meta.is_file()).then(|| {
                    (
                        id.to_owned(),
                        entry.path(),
                        meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                    )
                })
            })
            .collect())
    }

    fn remove_where(&self, wanted: impl Fn(SystemTime) -> bool) -> io::Result<usize> {
        let (mut removed, mut first_error) = (0, None);

        for (_, path, modified) in self.entries()? {
            if !wanted(modified) {
                continue;
            }

            match remove_file(&path) {
                Ok(true) => removed += 1,
                Ok(false) => {}
                Err(error) => {
                    first_error.get_or_insert(error);
                }
            }
        }

        first_error.map_or(Ok(removed), Err)
    }
}

/// What a delete takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Which<'a> {
    /// The sessions with these ids (every one must be of the shape this agent makes, or nothing is deleted).
    Ids(&'a [String]),
    /// Every saved session in the folder.
    All,
}

/// Deletes saved sessions from the folder this process chooses (the module's "Which folder") and returns how many went.
/// Through [`Folder::remove`] / [`Folder::remove_all`], so a file something holds is retried. The errors are the fixed
/// phrases above.
pub fn delete(which: Which<'_>) -> Result<usize, String> {
    let folder = Folder::of_this_process()?;

    delete_in(folder.as_ref(), which)
}

/// [`delete`] in a folder that is already chosen; `None` is a machine with no place for saved sessions, where nothing is saved.
fn delete_in(folder: Option<&Folder>, which: Which<'_>) -> Result<usize, String> {
    let Some(folder) = folder else {
        return Ok(0);
    };

    match which {
        Which::Ids(ids) if ids.len() > MAX_IDS => Err(TOO_MANY.into()),
        Which::Ids(ids) if !ids.iter().all(|id| is_session_id(id)) => Err(NOT_AN_ID.into()),
        Which::Ids(ids) => {
            let (mut removed, mut failed) = (0, false);

            // Every id is tried: one that cannot go does not keep the others.
            for id in ids {
                match folder.remove(id) {
                    Ok(went) => removed += usize::from(went),
                    Err(_) => failed = true,
                }
            }

            if failed {
                Err(NOT_DELETED.into())
            } else {
                Ok(removed)
            }
        }
        Which::All => folder.remove_all().map_err(|_| NOT_DELETED.into()),
    }
}

/// Removes one file, trying again when something else holds it for a moment. `Ok(false)` when it was not there.
fn remove_file(path: &Path) -> io::Result<bool> {
    let mut tries = 0;

    loop {
        match fs::remove_file(path) {
            Ok(()) => return Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => {
                tries += 1;

                if tries >= REMOVE_TRIES {
                    return Err(error);
                }

                std::thread::sleep(REMOVE_PAUSE);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::test_dir::TestDir;

    fn folder() -> (TestDir, Folder) {
        // A name of its own: tests run in parallel and a folder is removed when its `TestDir` is dropped.
        let dir = TestDir::new(&format!("agent-sessions-{}", new_session_id()));
        let folder = Folder::at(dir.path().join("sessions"));

        (dir, folder)
    }

    #[test]
    fn an_id_has_exactly_one_shape_and_every_other_spelling_is_refused() {
        assert!(is_session_id(&new_session_id()));
        assert_ne!(new_session_id(), new_session_id());

        for bad in [
            "",
            "neore-1-abc",
            "neore-",
            "NEORE-0123456789abcdef0123456789abcdef",
            "neore-0123456789ABCDEF0123456789abcdef",
            "neore-0123456789abcdef0123456789abcde",
            "neore-0123456789abcdef0123456789abcdef0",
            "neore-../../../etc/passwd0123456789abcdef",
            "neore-0123456789abcdef0123456789abcdeg",
            "neore-0123456789abcdef0123456789abcdef.jsonl",
        ] {
            assert!(!is_session_id(bad), "{bad}");
        }

        let (_dir, folder) = folder();

        assert!(folder.load("../x").is_err());
        assert!(folder.remove("neore-../../x").is_err());
    }

    #[test]
    fn lines_are_added_in_order_and_read_back() {
        let (_dir, folder) = folder();
        let id = new_session_id();

        folder.create(&id, &json!({ "t": "header" })).unwrap();
        assert_eq!(
            folder.append(&id, &json!({ "n": 1 })).unwrap(),
            Appended::Written
        );
        assert_eq!(
            folder.append(&id, &json!({ "n": 2 })).unwrap(),
            Appended::Written
        );

        let log = folder.load(&id).unwrap().unwrap();

        assert_eq!(
            log.records,
            vec![
                json!({ "t": "header" }),
                json!({ "n": 1 }),
                json!({ "n": 2 })
            ]
        );
        // A second creation of the same id is refused.
        assert!(folder.create(&id, &json!({})).is_err());
        assert!(folder.load(&new_session_id()).unwrap().is_none());
    }

    #[test]
    fn a_torn_last_line_is_dropped_and_what_is_added_next_does_not_join_it() {
        let (_dir, folder) = folder();
        let id = new_session_id();

        folder.create(&id, &json!({ "t": "header" })).unwrap();
        folder.append(&id, &json!({ "n": 1 })).unwrap();

        let path = folder.path().join(format!("{id}.jsonl"));

        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(br#"{"n":2,"text":"cut off in the mid"#)
            .unwrap();

        let log = folder.load(&id).unwrap().unwrap();

        assert_eq!(log.records.len(), 2);

        folder.append(&id, &json!({ "n": 3 })).unwrap();

        let log = folder.load(&id).unwrap().unwrap();

        assert_eq!(
            log.records,
            vec![
                json!({ "t": "header" }),
                json!({ "n": 1 }),
                json!({ "n": 3 })
            ]
        );
    }

    #[test]
    fn a_whole_last_line_that_lost_only_its_newline_is_kept() {
        let (_dir, folder) = folder();
        let id = new_session_id();

        folder.create(&id, &json!({ "t": "header" })).unwrap();
        OpenOptions::new()
            .append(true)
            .open(folder.path().join(format!("{id}.jsonl")))
            .unwrap()
            .write_all(br#"{"n":1}"#)
            .unwrap();

        let log = folder.load(&id).unwrap().unwrap();

        assert_eq!(log.records.len(), 2);

        folder.append(&id, &json!({ "n": 2 })).unwrap();
        assert_eq!(folder.load(&id).unwrap().unwrap().records.len(), 3);
    }

    #[test]
    fn crlf_endings_and_a_garbage_line_in_the_middle_do_not_stop_the_read() {
        let (_dir, folder) = folder();
        let id = new_session_id();

        folder.create(&id, &json!({ "t": "header" })).unwrap();
        OpenOptions::new()
            .append(true)
            .open(folder.path().join(format!("{id}.jsonl")))
            .unwrap()
            .write_all(b"{\"n\":1}\r\nnot json at all\r\n\r\n{\"n\":2}\r\n")
            .unwrap();

        let log = folder.load(&id).unwrap().unwrap();

        assert_eq!(
            log.records,
            vec![
                json!({ "t": "header" }),
                json!({ "n": 1 }),
                json!({ "n": 2 })
            ]
        );
    }

    #[test]
    fn a_line_past_the_limit_and_a_file_past_its_size_are_not_written() {
        let (_dir, folder) = folder();
        let id = new_session_id();

        folder.create(&id, &json!({ "t": "header" })).unwrap();
        assert_eq!(
            folder
                .append(&id, &json!({ "text": "x".repeat(MAX_LINE) }))
                .unwrap(),
            Appended::TooLong
        );
        assert_eq!(folder.load(&id).unwrap().unwrap().records.len(), 1);

        // A file made large by writing it directly stops the next line.
        let path = folder.path().join(format!("{id}.jsonl"));

        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(MAX_FILE)
            .unwrap();
        assert_eq!(
            folder.append(&id, &json!({ "n": 1 })).unwrap(),
            Appended::Full
        );
    }

    #[test]
    fn a_deleted_session_is_not_made_again_by_a_later_line() {
        let (_dir, folder) = folder();
        let id = new_session_id();

        folder.create(&id, &json!({ "t": "header" })).unwrap();
        assert!(folder.remove(&id).unwrap());
        assert!(!folder.remove(&id).unwrap());
        assert_eq!(
            folder.append(&id, &json!({ "n": 1 })).unwrap(),
            Appended::Gone
        );
        assert!(folder.load(&id).unwrap().is_none());
    }

    #[test]
    fn a_removal_takes_only_the_one_session_or_only_files_of_the_shape() {
        let (_dir, folder) = folder();
        let (one, two) = (new_session_id(), new_session_id());

        folder.create(&one, &json!({})).unwrap();
        folder.create(&two, &json!({})).unwrap();

        // Files and a folder of other names are left alone by every removal.
        let other = folder.path().join("notes.txt");
        let nested = folder.path().join(format!("{}.jsonl", new_session_id()));

        fs::write(&other, "keep").unwrap();
        fs::create_dir(&nested).unwrap();

        // A `.jsonl` file that is not one of ours (another name, an id in capitals) is left alone too.
        let strangers = [
            folder.path().join("neore-1-abc.jsonl"),
            folder
                .path()
                .join(format!("NEORE-{}.jsonl", "A".repeat(32))),
            folder.path().join("notes.jsonl"),
        ];

        for stranger in &strangers {
            fs::write(stranger, "keep").unwrap();
        }

        assert!(folder.remove(&one).unwrap());
        assert_eq!(folder.ids(), vec![two.clone()]);
        assert_eq!(folder.remove_all().unwrap(), 1);
        assert!(folder.ids().is_empty());
        assert!(other.exists() && nested.is_dir());
        assert!(strangers.iter().all(|stranger| stranger.exists()));
    }

    fn ids_of(ids: &[&String]) -> Vec<String> {
        ids.iter().map(|id| (*id).clone()).collect()
    }

    #[test]
    fn a_delete_takes_exactly_the_named_sessions_and_a_delete_of_all_only_this_folder() {
        let (dir, folder) = folder();
        let (one, two, three) = (new_session_id(), new_session_id(), new_session_id());

        for id in [&one, &two, &three] {
            folder.create(id, &json!({})).unwrap();
        }

        // Another agent's folder beside this one holds a file with the very name of a session: it is not this folder's.
        let sibling = dir.path().join("other-agent");

        fs::create_dir(&sibling).unwrap();
        fs::write(sibling.join(format!("{two}.jsonl")), "keep").unwrap();
        // And one in the folder above, which a delete that stepped out of this folder would take.
        let above = dir.path().join(format!("{one}.jsonl"));

        fs::write(&above, "keep").unwrap();

        let named = ids_of(&[&two]);

        assert_eq!(delete_in(Some(&folder), Which::Ids(&named)), Ok(1));

        let mut left = folder.ids();

        left.sort();

        let mut wanted = vec![one.clone(), three.clone()];

        wanted.sort();

        assert_eq!(left, wanted);
        // A second delete of it finds nothing, and says so as a count; an id that is not here is no error.
        assert_eq!(delete_in(Some(&folder), Which::Ids(&named)), Ok(0));
        assert_eq!(
            delete_in(Some(&folder), Which::Ids(&ids_of(&[&one, &two]))),
            Ok(1)
        );
        assert_eq!(folder.ids(), vec![three.clone()]);
        assert_eq!(delete_in(Some(&folder), Which::All), Ok(1));
        assert!(folder.ids().is_empty());
        assert!(sibling.join(format!("{two}.jsonl")).exists() && above.exists());
    }

    #[test]
    fn a_delete_refuses_anything_but_ids_and_deletes_nothing_when_one_is_not() {
        let (dir, folder) = folder();
        let id = new_session_id();

        folder.create(&id, &json!({})).unwrap();

        let outside = dir.path().join("precious.jsonl");

        fs::write(&outside, "keep").unwrap();

        for bad in [
            "",
            "../precious",
            "../precious.jsonl",
            &outside.to_string_lossy(),
            "neore-0123456789ABCDEF0123456789abcdef",
        ] {
            // One good id beside the bad one: the good one stays too.
            assert_eq!(
                delete_in(Some(&folder), Which::Ids(&[id.clone(), bad.to_owned()])),
                Err(NOT_AN_ID.to_owned()),
                "{bad}"
            );
        }

        assert!(outside.exists() && folder.ids() == vec![id]);
        assert_eq!(
            delete_in(
                Some(&folder),
                Which::Ids(&vec![new_session_id(); MAX_IDS + 1])
            ),
            Err(TOO_MANY.to_owned())
        );
        // A machine with no place for saved sessions has nothing to delete.
        assert_eq!(delete_in(None, Which::All), Ok(0));
        assert_eq!(delete_in(None, Which::Ids(&["neore-x".to_owned()])), Ok(0));
    }

    #[cfg(unix)]
    #[test]
    fn a_delete_that_fails_says_so_in_a_fixed_phrase_that_holds_no_path() {
        use std::os::unix::fs::PermissionsExt;

        let (dir, folder) = folder();
        let id = new_session_id();

        folder.create(&id, &json!({})).unwrap();

        // A folder nothing may be removed from: the file stays, and so does everything the answer says about it.
        fs::set_permissions(folder.path(), fs::Permissions::from_mode(0o500)).unwrap();

        let (named, all) = (
            delete_in(Some(&folder), Which::Ids(std::slice::from_ref(&id))),
            delete_in(Some(&folder), Which::All),
        );

        fs::set_permissions(folder.path(), fs::Permissions::from_mode(0o700)).unwrap();

        // A process that may remove anyway (root) has nothing to refuse, and this check is not about it.
        if folder.ids().is_empty() {
            return;
        }

        let root = dir.path().to_string_lossy().into_owned();

        assert_eq!(
            (named.clone(), all.clone()),
            (Err(NOT_DELETED.to_owned()), Err(NOT_DELETED.to_owned()))
        );
        assert!(!format!("{named:?}{all:?}").contains(&root));
        assert_eq!(folder.ids(), vec![id]);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_read_is_an_error_and_not_nothing_to_delete() {
        use std::os::unix::fs::PermissionsExt;

        let (_dir, folder) = folder();

        folder.create(&new_session_id(), &json!({})).unwrap();
        // Not even listable: a folder a `sudo` run left behind with the owner's name on it.
        fs::set_permissions(folder.path(), fs::Permissions::from_mode(0o000)).unwrap();

        let all = delete_in(Some(&folder), Which::All);
        let readable = fs::read_dir(folder.path()).is_ok();

        fs::set_permissions(folder.path(), fs::Permissions::from_mode(0o700)).unwrap();

        // A process that may list it anyway (root) has nothing to refuse.
        if readable {
            return;
        }

        assert_eq!(all, Err(NOT_DELETED.to_owned()));
        assert_eq!(folder.ids().len(), 1);
        // A folder that is simply not there holds nothing, and that is not an error.
        assert_eq!(
            delete_in(Some(&Folder::at(folder.path().join("missing"))), Which::All),
            Ok(0)
        );
    }

    #[test]
    fn the_folder_is_chosen_one_way_for_the_agent_and_for_a_delete() {
        assert_eq!(
            Folder::choose(Some(&std::env::temp_dir().to_string_lossy()))
                .unwrap()
                .unwrap()
                .path(),
            std::env::temp_dir()
        );
        assert_eq!(
            Folder::choose(Some("relative/sessions")).unwrap_err(),
            "NEORE_AGENT_SESSIONS_DIR: expected an absolute path"
        );
        assert_eq!(
            Folder::choose(None)
                .unwrap()
                .map(|folder| folder.path().to_owned()),
            Folder::default_location().map(|folder| folder.path().to_owned())
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_link_with_the_name_of_a_session_is_never_followed_or_removed_through() {
        let (dir, folder) = folder();
        let id = new_session_id();
        let target = dir.path().join("precious.txt");

        fs::write(&target, "keep").unwrap();
        folder.create(&new_session_id(), &json!({})).unwrap();
        std::os::unix::fs::symlink(&target, folder.path().join(format!("{id}.jsonl"))).unwrap();

        // The link is listed by no removal, and the file behind it is untouched.
        assert_eq!(folder.remove_all().unwrap(), 1);
        assert_eq!(
            folder.sweep(SystemTime::now() + RETENTION * 2, RETENTION),
            0
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), "keep");
    }

    #[test]
    fn retention_removes_a_file_exactly_when_it_is_thirty_days_since_its_last_write() {
        let (_dir, folder) = folder();
        let id = new_session_id();

        folder.create(&id, &json!({})).unwrap();

        let written = fs::metadata(folder.path().join(format!("{id}.jsonl")))
            .unwrap()
            .modified()
            .unwrap();

        // One second short of the cap keeps it; the cap itself removes it.
        assert_eq!(
            folder.sweep(written + RETENTION - Duration::from_secs(1), RETENTION),
            0
        );
        assert_eq!(folder.ids().len(), 1);
        assert_eq!(folder.sweep(written + RETENTION, RETENTION), 1);
        assert!(folder.ids().is_empty());
        // A folder that is not there is nothing to sweep.
        assert_eq!(
            Folder::at("/no/such/folder/anywhere").sweep(SystemTime::now(), RETENTION),
            0
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_folder_and_its_files_are_private_also_when_the_folder_was_there_with_wider_rights() {
        use std::os::unix::fs::PermissionsExt;

        let (_dir, folder) = folder();
        let id = new_session_id();
        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;

        fs::create_dir_all(folder.path()).unwrap();
        fs::set_permissions(folder.path(), fs::Permissions::from_mode(0o755)).unwrap();
        folder.create(&id, &json!({})).unwrap();

        assert_eq!(mode(folder.path()), 0o700);
        assert_eq!(mode(&folder.path().join(format!("{id}.jsonl"))), 0o600);
    }

    #[test]
    fn the_last_line_may_use_the_room_the_others_leave_and_a_file_longer_than_a_record_can_be_is_not_loaded(
    ) {
        let (_dir, folder) = folder();
        let id = new_session_id();
        let path = folder.path().join(format!("{id}.jsonl"));

        folder.create(&id, &json!({ "t": "header" })).unwrap();
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"{\"n\":1}\n")
            .unwrap();
        // A file with only STOP_ROOM left: an ordinary line does not fit, the line that says saving stopped does.
        let pad =
            vec![
                b' ';
                (MAX_FILE - STOP_ROOM) as usize - fs::metadata(&path).unwrap().len() as usize - 1
            ];

        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(&pad)
            .unwrap();
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"\n")
            .unwrap();

        assert_eq!(
            folder.append(&id, &json!({ "n": 2 })).unwrap(),
            Appended::Full
        );
        assert_eq!(
            folder.append_last(&id, &json!({ "t": "stopped" })).unwrap(),
            Appended::Written
        );
        assert_eq!(
            folder.load(&id).unwrap().unwrap().records.last().unwrap()["t"],
            "stopped"
        );

        // Longer than the writer lets any file be: not read.
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(MAX_FILE + 1)
            .unwrap();
        assert_eq!(
            folder.load(&id).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn the_agents_files_are_in_one_folder_and_the_sessions_in_a_folder_of_it() {
        let data = own_data_dir();

        assert_eq!(
            Folder::default_location().map(|folder| folder.path().to_owned()),
            data.map(|dir| dir.join("sessions"))
        );
    }

    /// Absolute on the machine the test runs on, so the answer can be compared with a path joined here.
    const ROOT: &str = if cfg!(windows) { "C:\\users" } else { "/users" };

    fn vars(pairs: Vec<(&'static str, PathBuf)>) -> impl Fn(&str) -> Option<OsString> {
        move |name| {
            pairs
                .iter()
                .find(|(known, _)| *known == name)
                .map(|(_, value)| value.clone().into_os_string())
        }
    }

    #[test]
    fn the_agents_folder_is_under_the_home_on_unix_and_in_the_local_app_data_on_windows() {
        let home = Path::new(ROOT).join("a");
        let local = Path::new(ROOT).join("elsewhere");
        let pairs = || {
            vars(vec![
                ("HOME", home.clone()),
                ("USERPROFILE", home.clone()),
                ("LOCALAPPDATA", local.clone()),
            ])
        };

        for platform in [Platform::Mac, Platform::Other] {
            assert_eq!(
                agent_data_dir(platform, pairs()),
                Some(home.join(".neore").join("agent")),
                "{platform:?}"
            );
        }

        assert_eq!(
            agent_data_dir(Platform::Windows, pairs()),
            Some(local.join("Neore").join("agent"))
        );
    }

    #[test]
    fn a_relative_or_missing_variable_is_not_used_for_the_agents_folder() {
        let home = Path::new(ROOT).join("a");

        // A relative `LOCALAPPDATA` is ignored, like every other relative variable: the folder falls back to the profile's own.
        assert_eq!(
            agent_data_dir(
                Platform::Windows,
                vars(vec![
                    ("USERPROFILE", home.clone()),
                    ("LOCALAPPDATA", PathBuf::from("relative")),
                ])
            ),
            Some(
                home.join("AppData")
                    .join("Local")
                    .join("Neore")
                    .join("agent")
            )
        );
        assert_eq!(agent_data_dir(Platform::Windows, vars(vec![])), None);
        assert_eq!(agent_data_dir(Platform::Other, vars(vec![])), None);
    }

    #[test]
    fn a_result_is_read_back_by_its_handle_without_touching_the_file() {
        let (_dir, folder) = folder();
        let id = new_session_id();
        let result = |handle: Option<u32>, text: &str, error: bool| {
            let mut line = json!({ "t": "result", "id": "c", "content": text, "error": error });

            if let Some(handle) = handle {
                line["h"] = json!(handle);
            }

            line
        };

        folder.create(&id, &json!({ "t": "header" })).unwrap();
        folder.append(&id, &result(Some(1), "one", false)).unwrap();
        folder.append(&id, &result(None, "two", false)).unwrap();
        folder.append(&id, &result(Some(3), "three", true)).unwrap();
        // A line another kind carries the same key, and a line still being written: neither is a result.
        folder
            .append(
                &id,
                &json!({ "t": "prompt", "text": "x", "h": 9, "content": "no" }),
            )
            .unwrap();

        let path = folder.path().join(format!("{id}.jsonl"));

        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(br#"{"t":"result","id":"c","content":"half","error":false,"h":4"#)
            .unwrap();

        let before = std::fs::read(&path).unwrap();

        assert_eq!(
            folder.result_of(&id, 1).unwrap(),
            Some(("one".into(), false))
        );
        assert_eq!(
            folder.result_of(&id, 3).unwrap(),
            Some(("three".into(), true))
        );
        assert_eq!(folder.result_of(&id, 2).unwrap(), None);
        assert_eq!(folder.result_of(&id, 9).unwrap(), None);
        assert_eq!(
            folder.result_of(&id, 4).unwrap(),
            None,
            "an unfinished line is not read"
        );
        assert_eq!(std::fs::read(&path).unwrap(), before, "and not repaired");

        // A session that is not here, a removed one and an id of another shape.
        assert_eq!(folder.result_of(&new_session_id(), 1).unwrap(), None);
        assert!(folder.result_of("../x", 1).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_not_read_as_a_session() {
        let (dir, folder) = folder();
        let id = new_session_id();

        std::fs::create_dir_all(folder.path()).unwrap();
        std::fs::write(
            dir.path().join("elsewhere"),
            r#"{"t":"result","id":"c","content":"x","h":1}"#.to_owned() + "\n",
        )
        .unwrap();
        std::os::unix::fs::symlink(
            dir.path().join("elsewhere"),
            folder.path().join(format!("{id}.jsonl")),
        )
        .unwrap();

        assert_eq!(folder.result_of(&id, 1).unwrap(), None);
    }
}
