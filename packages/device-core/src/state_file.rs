//! Reading and replacing a state file (`device.json`, the calls seen before): a read that fails is not a damaged file, and a save reaches the file whole
//! or not at all.

use std::collections::HashMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::Serialize;

/// How long a state file that could not be read is given before the next try. A backup, a virus scanner or a waking disk holds one for a moment.
const READ_PAUSES: &[Duration] = if cfg!(test) {
    &[Duration::ZERO; 2]
} else {
    &[
        Duration::from_millis(50),
        Duration::from_millis(150),
        Duration::from_millis(400),
    ]
};

/// The bytes of a state file, or `None` when there is none. An error says nothing about what the file holds: it is not a damaged
/// file, and must not be answered by writing a new one.
pub fn read_state(path: &Path) -> io::Result<Option<Vec<u8>>> {
    read_trying(|| fs::read(path))
}

fn read_trying(mut read: impl FnMut() -> io::Result<Vec<u8>>) -> io::Result<Option<Vec<u8>>> {
    let mut pauses = READ_PAUSES.iter();

    loop {
        match read() {
            Ok(bytes) => return Ok(Some(bytes)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => match pauses.next() {
                Some(pause) => std::thread::sleep(*pause),
                None => return Err(error),
            },
        }
    }
}

/// What was found where a state file belongs.
pub enum State<T> {
    Absent,
    /// It said nothing and was set aside as `<file>.damaged`, in the place of an earlier one: now, or in an earlier run that wrote no new one.
    Damaged,
    Read(T),
}

impl<T> State<T> {
    pub fn value(self) -> Option<T> {
        match self {
            State::Read(value) => Some(value),
            State::Absent | State::Damaged => None,
        }
    }
}

/// Why a file is still there with what it says. Nothing may be saved over it.
#[derive(Debug)]
pub enum Kept {
    Unread(io::Error),
    /// It is damaged, for this reason, and could not become `<file>.damaged`.
    NotSetAside(String, io::Error),
}

impl std::fmt::Display for Kept {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Kept::Unread(error) => error.fmt(f),
            Kept::NotSetAside(reason, error) => {
                write!(f, "{reason}, and it could not be set aside: {error}")
            }
        }
    }
}

fn aside_of(path: &Path) -> PathBuf {
    let mut aside = path.as_os_str().to_owned();

    aside.push(".damaged");

    PathBuf::from(aside)
}

/// Reads a state file; `parse` says why one is damaged.
pub fn read<T>(
    path: &Path,
    parse: impl FnOnce(&[u8]) -> Result<T, String>,
) -> Result<State<T>, Kept> {
    let aside = aside_of(path);
    let Some(bytes) = read_state(path).map_err(Kept::Unread)? else {
        return Ok(if aside.exists() {
            State::Damaged
        } else {
            State::Absent
        });
    };

    match parse(&bytes) {
        Ok(value) => Ok(State::Read(value)),
        Err(reason) => {
            if let Err(error) = fs::rename(path, &aside) {
                return Err(Kept::NotSetAside(reason, error));
            }

            eprintln!(
                "[device-core] a state file was damaged ({reason}); moved to {}",
                aside.display()
            );

            Ok(State::Damaged)
        }
    }
}

/// A record in memory and in its state file, of a kind of which a lost one must not pass for an empty one: whoever keeps it writes into a new one that an earlier
/// one was lost.
pub struct Ledger<T> {
    path: PathBuf,
    record: T,
    /// The file is there and could not be read yet: nothing is written over it.
    is_unread: bool,
}

impl<T: Default + DeserializeOwned + Serialize> Ledger<T> {
    /// Holds nothing until [`Self::read`].
    pub fn new(path: &Path) -> Self {
        Ledger {
            path: path.to_owned(),
            record: T::default(),
            is_unread: true,
        }
    }

    /// Reads the file unless it was read. `lost` makes the record that follows a damaged one: it is written at once, so it begins one time and not at each start
    /// of the app. `join` puts what was noted before the file could be read into what it holds.
    pub fn read(&mut self, lost: impl FnOnce() -> T, join: impl FnOnce(&mut T, T)) {
        if !self.is_unread {
            return;
        }

        let found = read(&self.path, |bytes| {
            serde_json::from_slice::<T>(bytes).map_err(|_| "not the record it should be".into())
        });
        let (mut record, is_lost) = match found {
            Ok(State::Read(record)) => {
                // One that a damaged file could not be taken away after goes now.
                let _ = self.drop_aside();

                (record, false)
            }
            Ok(State::Absent) => (T::default(), false),
            Ok(State::Damaged) => (lost(), true),
            Err(error) => {
                eprintln!("[device-core] a record could not be read: {error}");

                return;
            }
        };

        join(&mut record, std::mem::take(&mut self.record));
        self.record = record;
        self.is_unread = false;

        if is_lost {
            if let Err(error) = self.save().and_then(|()| self.drop_aside()) {
                eprintln!(
                    "[device-core] a record that follows a damaged one was not saved: {error}"
                );
            }
        }
    }

    pub fn is_unread(&self) -> bool {
        self.is_unread
    }

    /// What is held: while the file is unread, only what was noted since.
    pub fn record(&self) -> &T {
        &self.record
    }

    /// The same, to change before [`Self::save`].
    pub fn record_mut(&mut self) -> &mut T {
        &mut self.record
    }

    /// Writes what is held.
    pub fn save(&mut self) -> Result<(), String> {
        if self.is_unread {
            return Err("the record could not be read, so nothing is written over it".into());
        }

        self.write(&self.record)
    }

    /// Writes `record` and holds it once it is on disk: what cannot be written is not held either.
    pub fn replace(&mut self, record: T) -> Result<(), String> {
        if self.is_unread {
            return Err("the record could not be read, so nothing is written over it".into());
        }

        self.write(&record)?;
        self.record = record;

        Ok(())
    }

    /// Holds nothing any more, and neither does the disk unless this is an error. Over a file that could not be read as well.
    pub fn clear(&mut self) -> Result<(), String> {
        self.record = T::default();
        self.is_unread = false;

        self.write(&self.record)?;
        self.drop_aside()
    }

    /// The damaged file goes once a record that says so is there.
    fn drop_aside(&self) -> Result<(), String> {
        match fs::remove_file(aside_of(&self.path)) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error.to_string()),
            _ => Ok(()),
        }
    }

    fn write(&self, record: &T) -> Result<(), String> {
        let text = serde_json::to_string(record).map_err(|error| error.to_string())?;

        write_owner_only(&self.path, || Ok(text), || {}, Wait::Here, REAL_FILES).map(|_| ())
    }
}

/// The temporary files of saves that never ended (the app stopped while one was held). Nothing is saving yet when the settings are opened.
pub fn remove_temporaries(path: &Path) {
    let (Some(parent), Some(name)) = (
        path.parent(),
        path.file_name().and_then(|name| name.to_str()),
    ) else {
        return;
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };

    for entry in entries.flatten() {
        let found = entry.file_name();
        let found = found.to_string_lossy();

        if found != name && found.starts_with(name) && found.ends_with(".tmp") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Puts the folder entry of `path` on disk, so a rename that replaced it survives a power loss. Unix only: elsewhere a
/// folder cannot be opened to sync.
pub fn sync_folder_of(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|error| error.to_string())?;
    }

    Ok(())
}

/// What a save does while another program holds the file it replaces.
pub enum Wait {
    /// It waits on this thread, and is on disk when it returns.
    Here,
    /// It returns, and the file is replaced from another thread: the settings are saved on the app's main thread, which must not stand still.
    /// `landed` runs once the new file is in place (at once, when nothing held it) and `lost` when it never was, with why. A save that a
    /// newer one overtook runs neither: the newer one is the one that counts.
    Behind {
        landed: Box<dyn FnOnce() + Send>,
        lost: Box<dyn FnOnce(String) + Send>,
    },
}

/// The file operations a save makes, so a held file can be tested on every system.
#[derive(Clone, Copy)]
pub struct Files {
    pub rename: fn(&Path, &Path) -> io::Result<()>,
    pub held: fn(&io::Error) -> bool,
    pub pause: Duration,
}

pub const REAL_FILES: Files = Files {
    rename: |from, to| {
        fs::rename(from, to).map_err(|error| {
            // Windows says "access denied" of a folder in the file's place and of a read-only file too. Nobody holds those, and waiting is in vain.
            match fs::metadata(to) {
                Ok(target) if target.is_dir() => io::Error::from(io::ErrorKind::IsADirectory),
                Ok(target) if target.permissions().readonly() => {
                    io::Error::from(io::ErrorKind::PermissionDenied)
                }
                _ => error,
            }
        })
    },
    held: is_held,
    pause: RENAME_PAUSE,
};

const RENAME_PAUSE: Duration = Duration::from_millis(50);
/// Two seconds of them.
pub const RENAME_TRIES: u32 = 40;

/// The number of the latest save of each file. Held for a whole save, and by a waiting one for each try: a save that was
/// overtaken gives up, so an older state never lands over a newer one.
static SAVES: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<u64>>>>> = LazyLock::new(Mutex::default);

/// The lock and counter of one file's saves. Each file has its own, so the keychain work of `device.json` never holds up the saves of another file.
fn saves_of(path: &Path) -> Arc<Mutex<u64>> {
    Arc::clone(SAVES.lock().unwrap().entry(path.to_owned()).or_default())
}

/// Whether another program holds the file (a virus scanner, a backup): Windows refuses to replace one that is open, and says "access denied", "sharing
/// violation" or "lock violation". Elsewhere an open file is replaced, and these numbers mean other things.
fn is_held(error: &io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

/// Tries `rename` until it works, fails for another reason than a held file, or its time is up. `Ok(false)`: a newer save took its place.
fn rename_trying(
    mut rename: impl FnMut() -> Option<io::Result<()>>,
    held: impl Fn(&io::Error) -> bool,
    pause: Duration,
) -> io::Result<bool> {
    let mut tries = 0;

    loop {
        match rename() {
            None => return Ok(false),
            Some(Ok(())) => return Ok(true),
            Some(Err(error)) if held(&error) && tries < RENAME_TRIES => tries += 1,
            Some(Err(error)) => return Err(error),
        }

        std::thread::sleep(pause);
    }
}

/// The number of the temporary file of the next save: each save has its own, so one that fails cannot touch the file a waiting one will rename.
static TEMPORARIES: AtomicU64 = AtomicU64::new(0);

/// Writes `text()` beside `path` and puts it in its place. The lock of the file's saves is held from before `text` runs until the first try
/// to replace the file is over; `undo` runs under it when the save fails then. A save counts for a waiting one only once its own file is in place or
/// waits to be: one that failed leaves the waiting save to go on.
pub fn write_owner_only(
    path: &Path,
    text: impl FnOnce() -> Result<String, String>,
    undo: impl FnOnce(),
    wait: Wait,
    files: Files,
) -> Result<Option<std::thread::JoinHandle<()>>, String> {
    let (landed, lost) = match wait {
        Wait::Here => (None, None),
        Wait::Behind { landed, lost } => (Some(landed), Some(lost)),
    };
    let lock = saves_of(path);
    let mut saves = lock.lock().unwrap();
    let temporary = path.with_extension(format!(
        "json.{}.tmp",
        TEMPORARIES.fetch_add(1, Ordering::Relaxed)
    ));
    let written = text().and_then(|text| write_temporary(path, &temporary, &text));

    if let Err(error) = written {
        undo();
        let _ = fs::remove_file(&temporary);

        return Err(error);
    }

    match (files.rename)(&temporary, path) {
        Err(error) if (files.held)(&error) => {}
        Err(error) => {
            undo();
            let _ = fs::remove_file(&temporary);

            return Err(error.to_string());
        }
        Ok(()) => {
            *saves += 1;

            if let Some(landed) = landed {
                landed();
            }

            return Ok(None);
        }
    }

    *saves += 1;

    let number = *saves;

    drop(saves);

    let path = path.to_owned();
    let mut finish = {
        let (lock, path, temporary) = (Arc::clone(&lock), path.clone(), temporary.clone());
        let mut landed = landed;

        move || {
            rename_trying(
                || {
                    let saves = lock.lock().unwrap();

                    if *saves != number {
                        return None;
                    }

                    let renamed = (files.rename)(&temporary, &path);

                    // In the same hold of the lock as the rename: no newer save comes between the file landing and the keychain following it.
                    if renamed.is_ok() {
                        if let Some(landed) = landed.take() {
                            landed();
                        }
                    }

                    Some(renamed)
                },
                files.held,
                files.pause,
            )
        }
    };

    match lost {
        None => finish()
            .map(|_| None)
            .map_err(|error| error.to_string())
            .inspect_err(|_| {
                let _ = fs::remove_file(&temporary);
            }),
        Some(lost) => Ok(Some(std::thread::spawn(move || {
            let outcome = finish();

            if matches!(outcome, Ok(true)) {
                return;
            }

            let _ = fs::remove_file(&temporary);

            if let Err(error) = outcome {
                eprintln!("[device-core] a settings file could not be replaced: {error}");

                // Only while no newer save has come, and the lock is kept while `lost` puts the secrets back: the keychain then belongs to the newer one.
                let saves = lock.lock().unwrap();

                if *saves == number {
                    lost(error.to_string());
                }
            }
        }))),
    }
}

fn write_temporary(path: &Path, temporary: &Path, text: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let mut options = fs::OpenOptions::new();

    options.write(true).create(true).truncate(true);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;

        options.mode(0o600);
    }

    let mut file = options.open(temporary).map_err(|error| error.to_string())?;

    // The mode above applies only when the file is created: a leftover temporary file keeps its own.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|error| error.to_string())?;
    }

    file.write_all(text.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|error| error.to_string())
}

/// Files that another program holds, as Windows has them.
#[cfg(test)]
pub mod test_files {
    use super::*;

    pub fn storage_full(_: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::StorageFull))
    }

    pub fn always_busy(_: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::ResourceBusy))
    }

    pub fn files(rename: fn(&Path, &Path) -> io::Result<()>) -> Files {
        Files {
            rename,
            held: is_busy,
            pause: Duration::ZERO,
        }
    }

    pub fn is_busy(error: &io::Error) -> bool {
        error.kind() == io::ErrorKind::ResourceBusy
    }
}

#[cfg(test)]
mod tests {
    use super::test_files::{always_busy, files, is_busy, storage_full};
    use super::*;
    use crate::test_dir::TestDir;

    fn temp_file(name: &str) -> (TestDir, PathBuf) {
        let dir = TestDir::at(&format!("state-file-{name}"));
        let path = dir.join("device.json");

        (dir, path)
    }

    /// While a save that gave up puts its secrets back, no other save of the file may start: it would write its own secret and the put-back would then undo it.
    #[test]
    fn a_save_that_gives_up_keeps_the_lock_while_it_puts_the_secrets_back() {
        let (_dir, path) = temp_file("give-up-lock");
        let (answered, hear) = std::sync::mpsc::channel();
        let (started, newer) = std::sync::mpsc::channel();
        let other = path.clone();
        let lost = move |_: String| {
            // A newer save of the same file, started while the put-back is under way, must wait for it.
            let (saved, saved_hear) = std::sync::mpsc::channel();

            started
                .send(std::thread::spawn(move || {
                    let _ = saved.send(write_owner_only(
                        &other,
                        || Ok("{}".to_owned()),
                        || {},
                        Wait::Here,
                        REAL_FILES,
                    ));
                }))
                .unwrap();
            answered
                .send(saved_hear.recv_timeout(Duration::from_millis(300)).is_err())
                .unwrap();
        };
        let waiting = write_owner_only(
            &path,
            || Ok("first".to_owned()),
            || {},
            Wait::Behind {
                landed: Box::new(|| {}),
                lost: Box::new(lost),
            },
            Files {
                rename: always_busy,
                held: is_busy,
                pause: Duration::ZERO,
            },
        )
        .unwrap()
        .expect("a held save finishes on another thread");

        waiting.join().unwrap();
        newer.recv().unwrap().join().unwrap();

        assert!(
            hear.recv().unwrap(),
            "a newer save ran while the secrets were being put back"
        );
    }

    static HOLD_FIRST: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

    fn held_while_asked(from: &Path, to: &Path) -> io::Result<()> {
        if HOLD_FIRST.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(io::Error::from(io::ErrorKind::ResourceBusy));
        }

        fs::rename(from, to)
    }

    /// While save one waits for a held file, a later save that fails must neither change the file save one renames nor cancel it.
    #[test]
    fn a_later_save_that_fails_leaves_a_waiting_one_to_land() {
        for (index, name) in ["the file cannot be written", "the file cannot be replaced"]
            .into_iter()
            .enumerate()
        {
            let (_dir, path) = temp_file(&format!("later-fails-{index}"));
            let (told, hear) = std::sync::mpsc::channel();
            let (lost_told, lost_hear) = std::sync::mpsc::channel::<String>();

            HOLD_FIRST.store(true, std::sync::atomic::Ordering::SeqCst);

            let waiting = write_owner_only(
                &path,
                || Ok("first".to_owned()),
                || {},
                Wait::Behind {
                    landed: Box::new(move || told.send(()).unwrap()),
                    lost: Box::new(move |error| lost_told.send(error).unwrap()),
                },
                Files {
                    rename: held_while_asked,
                    held: is_busy,
                    pause: Duration::from_millis(5),
                },
            )
            .unwrap()
            .expect("a held save finishes on another thread");

            // The second save fails: at its text (the first case) or when it replaces the file (the second).
            let second = if index == 0 {
                write_owner_only(
                    &path,
                    || Err("cannot write".to_owned()),
                    || {},
                    Wait::Here,
                    REAL_FILES,
                )
            } else {
                write_owner_only(
                    &path,
                    || Ok("second".to_owned()),
                    || {},
                    Wait::Here,
                    files(storage_full),
                )
            };

            assert!(second.is_err(), "{name}");

            HOLD_FIRST.store(false, std::sync::atomic::Ordering::SeqCst);
            waiting.join().unwrap();

            assert_eq!(fs::read_to_string(&path).unwrap(), "first", "{name}");
            assert!(hear.try_recv().is_ok(), "{name}");
            assert!(lost_hear.try_recv().is_err(), "{name}");
        }
    }

    /// Windows says the same of these as of a held file, and a save that waits for them would be reported as made.
    #[test]
    fn a_folder_or_a_read_only_file_is_not_a_held_one() {
        let (_dir, path) = temp_file("lasting");
        let folder = path.with_file_name("folder.json");

        fs::create_dir_all(folder.join("x")).unwrap();
        fs::write(&path, "old").unwrap();

        let mut permissions = fs::metadata(&path).unwrap().permissions();

        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions).unwrap();

        // The file to move is missing, so the rename is refused on every system.
        let missing = path.with_file_name("missing");
        let kind = |to: &Path| (REAL_FILES.rename)(&missing, to).unwrap_err().kind();

        assert_eq!(kind(&folder), io::ErrorKind::IsADirectory);
        assert_eq!(kind(&path), io::ErrorKind::PermissionDenied);

        #[cfg(windows)]
        assert!(write_owner_only(
            &path,
            || Ok("new".to_owned()),
            || {},
            Wait::Behind {
                landed: Box::new(|| {}),
                lost: Box::new(|_| {}),
            },
            REAL_FILES,
        )
        .is_err());
    }

    #[test]
    fn a_read_that_fails_once_is_tried_again() {
        let mut answers = vec![
            Ok(b"{}".to_vec()),
            Err(io::Error::from(io::ErrorKind::PermissionDenied)),
        ];

        assert_eq!(
            read_trying(|| answers.pop().unwrap()).unwrap(),
            Some(b"{}".to_vec())
        );
    }

    #[test]
    fn a_held_file_is_replaced_once_it_is_let_go_and_never_by_an_overtaken_save() {
        let held = |error: &io::Error| error.kind() == io::ErrorKind::ResourceBusy;
        let busy = || Some(Err(io::Error::from(io::ErrorKind::ResourceBusy)));
        let trying = |rename: &mut dyn FnMut() -> Option<io::Result<()>>| {
            rename_trying(rename, held, Duration::ZERO)
        };

        let mut left = 3;
        assert!(trying(&mut || {
            left -= 1;

            if left == 0 {
                Some(Ok(()))
            } else {
                busy()
            }
        })
        .unwrap());

        let mut first = true;
        assert!(!trying(&mut || if std::mem::take(&mut first) {
            busy()
        } else {
            None
        })
        .unwrap());

        let mut tries = 0;
        assert!(trying(&mut || {
            tries += 1;
            busy()
        })
        .is_err());
        assert_eq!(tries, RENAME_TRIES + 1);

        let mut tries = 0;
        assert!(trying(&mut || {
            tries += 1;
            Some(Err(io::Error::from(io::ErrorKind::StorageFull)))
        })
        .is_err());
        assert_eq!(tries, 1);
    }
}
