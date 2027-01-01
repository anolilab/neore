//! Replacing the text of an existing file so that no crash, full disk or failed write leaves it empty or half written, and so
//! that a change someone else saved since it was read is not overwritten.
//!
//! The new text is written to a file beside the old one (the staged file), flushed, and the two change names: after a crash the
//! name holds the old text or the new one, whole. Only then is the file that came out looked at. One that is not the file that
//! was judged is someone's save, and goes back ([`settle`]). The new file takes over what belongs to the old one: its owner,
//! permission bits, access list and extended attributes.
//!
//! A few files cannot be replaced that way without losing something: one with another name (a hard link, which must go on
//! naming the same file), one that may not be renamed (its folder is closed to this user, its access list denies it, it is a
//! mount of its own), one whose owner or attributes cannot be carried over, and on Windows one another program holds open.
//! Those are written in place, over the old text and cut only once the new text is there, so that a write that fails leaves the
//! old text; a crash in the middle of such a write can still mix the two.
//!
//! Every open goes through the confined walk of this module's parent, and a link is never followed.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use sha2::{Digest, Sha256};

use super::{confined, file_has_other_names, Open, WriteRules, MAX_FILE_BYTES};

/// What a file held when it was looked at: enough to tell that it changed since. Its size and its first
/// [`MAX_FILE_BYTES`] (all a read here ever shows), and for a longer file the time it was last written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fingerprint([u8; 32]);

impl Fingerprint {
    /// Of a text that is the whole file (at most [`MAX_FILE_BYTES`]).
    pub fn of(text: &[u8]) -> Self {
        Self::from_parts(text.len() as u64, text, None)
    }

    /// `head` is the file's first bytes, up to [`MAX_FILE_BYTES`].
    pub(super) fn from_parts(
        size: u64,
        head: &[u8],
        modified: Option<std::time::SystemTime>,
    ) -> Self {
        let mut hasher = Sha256::new();

        hasher.update(size.to_le_bytes());
        hasher.update(head);

        if size > MAX_FILE_BYTES {
            let nanos = modified
                .and_then(|at| at.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |since| since.as_nanos());

            hasher.update(nanos.to_le_bytes());
        }

        Fingerprint(hasher.finalize().into())
    }

    /// Of an open file, read from its start.
    fn of_file(file: &mut File) -> io::Result<Self> {
        let meta = file.metadata()?;
        let mut head = Vec::new();

        file.seek(SeekFrom::Start(0))?;
        Read::by_ref(file)
            .take(MAX_FILE_BYTES)
            .read_to_end(&mut head)?;

        Ok(Self::from_parts(meta.len(), &head, meta.modified().ok()))
    }
}

/// What a write expects to find at its path.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Expected {
    /// Whatever is there: it could not be read, or the caller has nothing to hold it to.
    #[default]
    Any,
    /// Nothing: a file made since is not replaced.
    Missing,
    Holds(Fingerprint),
}

/// The words a write is refused with when the file is not the one it was made from.
pub const CHANGED: &str =
    "the file has changed since it was read, so nothing was written; read it again and repeat the change on what it holds now";

/// The file is not what the caller expected. `kept` names a file beside it that holds a save which could not go back.
#[derive(Debug)]
struct Changed {
    kept: Option<String>,
}

impl std::fmt::Display for Changed {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.kept {
            None => formatter.write_str(CHANGED),
            Some(name) => write!(
                formatter,
                "the file was saved by someone else during the write, and a version of it is now in {name} beside it; ask the \
                 person to compare the two before anything else is written"
            ),
        }
    }
}

impl std::error::Error for Changed {}

fn changed() -> io::Error {
    io::Error::other(Changed { kept: None })
}

fn kept_in(name: String) -> io::Error {
    io::Error::other(Changed { kept: Some(name) })
}

/// Whether an error of [`replace`] says that the file was not what the caller expected: someone else's text was not written over.
pub(super) fn is_changed(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<Changed>())
}

/// Whether [`is_changed`] and a save could not go back: the name may hold the new text then.
pub(super) fn is_kept(error: &io::Error) -> bool {
    error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<Changed>())
        .is_some_and(|changed| changed.kept.is_some())
}

/// One write at a time from the first exchange to the last look. Two that ran at once would each take the other's text for someone's
/// save, and what they put back in turn could be the older one.
struct Alone {
    _process: std::sync::MutexGuard<'static, ()>,
    /// The same between processes: Neore's own agent and a server's host are processes of their own.
    _folder: Option<File>,
}

fn alone(roots: &[PathBuf], path: &Path) -> Alone {
    static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

    Alone {
        // It guards no value, so a panic that held it left nothing half done in it.
        _process: WRITING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner),
        _folder: swap::lock_folder(roots, path),
    }
}

/// What is at `path` now, for a later write to be held to.
pub fn expectation(roots: &[PathBuf], path: &Path) -> Expected {
    match confined::open_file(roots, path, Open::Read) {
        Ok(mut file) => match file.metadata() {
            Ok(meta) if meta.is_file() => {
                Fingerprint::of_file(&mut file).map_or(Expected::Any, Expected::Holds)
            }
            _ => Expected::Any,
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => Expected::Missing,
        Err(_) => Expected::Any,
    }
}

/// A file as it was at one moment: which one it is, and the text when it can be read.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Look {
    identity: swap::Identity,
    text: Option<Fingerprint>,
}

impl Look {
    /// The identity is taken first: a save while the text is read then counts as one after the look.
    fn at(file: &mut File) -> io::Result<Self> {
        let identity = swap::identity(file)?;

        Ok(Look {
            identity,
            text: Fingerprint::of_file(file).ok(),
        })
    }
}

/// Refuses a file that may not be replaced or is not the expected one. Otherwise says how it looks and whether it has other names.
fn judge(file: &mut File, rules: &WriteRules, expected: &Expected) -> io::Result<(Look, bool)> {
    if !file.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "is not a plain file",
        ));
    }

    let linked = file_has_other_names(file)?;

    if linked && rules.refuse_hard_links {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "the file has more than one hard link",
        ));
    }

    let look = Look::at(file)?;

    match expected {
        Expected::Missing => Err(changed()),
        Expected::Holds(wanted) if look.text.as_ref() != Some(wanted) => Err(changed()),
        Expected::Any | Expected::Holds(_) => Ok((look, linked)),
    }
}

/// Makes `content` the whole text of `path`: a file that is there is replaced, one that is not is made.
pub(super) fn replace(
    roots: &[PathBuf],
    path: &Path,
    content: &[u8],
    rules: &WriteRules,
    expected: &Expected,
) -> io::Result<()> {
    let mut target = match confined::open_file(roots, path, Open::Change) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return match expected {
                Expected::Holds(_) => Err(changed()),
                _ => create(roots, path, content).map_err(|error| {
                    if error.kind() == io::ErrorKind::AlreadyExists {
                        changed()
                    } else {
                        error
                    }
                }),
            };
        }
        Err(error) => return Err(error),
    };
    let (judged, linked) = judge(&mut target, rules, expected)?;

    if !linked && swap::swap(roots, path, target, content, judged)? {
        return Ok(());
    }

    let _alone = alone(roots, path);
    // Opened and judged again: staging took a while, and the name may be another file's by now.
    let mut target =
        confined::open_file(roots, path, Open::Change).map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => changed(),
            _ => error,
        })?;

    judge(&mut target, rules, expected)?;
    write_in_place(&mut target, content)
}

/// Makes a new file. One that could not be written whole is removed again.
pub(super) fn create(roots: &[PathBuf], path: &Path, content: &[u8]) -> io::Result<()> {
    let mut file = confined::open_file(roots, path, Open::Create)?;

    put(&mut file, content).inspect_err(|_| {
        let _ = confined::remove_file(roots, path);
    })
}

/// The file's own name and the staged one beside it.
trait Names {
    /// The two names change files. An error means that both still name what they did, unless it is one of [`kept_in`].
    fn exchange(&self) -> io::Result<()>;
    /// How the file under the staged name looks.
    fn staged(&self) -> Option<Look>;
    /// Removes the file under the staged name.
    fn discard(&self);
    /// The staged name, to tell the person.
    fn staged_name(&self) -> String;
}

/// How often two names change files again for saves that keep coming in.
const MAX_TURNS: usize = 16;

/// Looks at what came out when `ours` took the place of `judged`. Another file is a save made in between: it goes back under its
/// name, and what comes out then is looked at in the same way, since a save can also come in before that. A file is removed only
/// when it is the very one this last left under the name, so the newest save always stays there.
fn settle(names: &impl Names, judged: Look, ours: Look) -> io::Result<()> {
    let mut placed = Some(ours);
    let mut expected = Some(judged);

    for turn in 1..=MAX_TURNS {
        let out = names.staged();

        if out.is_some() && out == expected {
            names.discard();

            return if turn == 1 { Ok(()) } else { Err(changed()) };
        }

        before_exchange(turn);
        names.exchange().map_err(|error| {
            if is_changed(&error) {
                error
            } else {
                kept_in(names.staged_name())
            }
        })?;
        expected = placed;
        placed = out;
    }

    Err(kept_in(names.staged_name()))
}

/// Writes over the old text and cuts what is left of it last. A write that fails puts back the bytes it went over: they are at
/// most as many as the new text, which is bounded, and what follows them was not touched.
fn write_in_place(file: &mut File, content: &[u8]) -> io::Result<()> {
    let size = file.metadata()?.len();
    let mut covered = Vec::new();

    file.seek(SeekFrom::Start(0))?;
    // A file that may be written and not read has nothing to put back from.
    let readable = Read::by_ref(file)
        .take(content.len() as u64)
        .read_to_end(&mut covered)
        .is_ok();

    file.seek(SeekFrom::Start(0))?;

    // Flushed before the cut: a network file system may say only then that its disk is full.
    let written = put(file, content)
        .and_then(|()| flush(file))
        .and_then(|()| file.set_len(content.len() as u64));

    if let Err(error) = written {
        let back = file
            .seek(SeekFrom::Start(0))
            .and_then(|_| file.write_all(&covered));
        // Also when that failed: what the write added at the end goes in any case.
        let cut = file.set_len(size);

        let _ = flush(file);

        return Err(if readable && back.is_ok() && cut.is_ok() {
            error
        } else {
            io::Error::new(
                error.kind(),
                format!("{error}; the old text could not be put back whole, so the file may hold a mix of both"),
            )
        });
    }

    // The new text is safe already; only the cut is still on its way.
    let _ = flush(file);

    Ok(())
}

/// Sends the file to the disk as far as its file system can: some network and FUSE ones have no call for it, which loses nothing
/// that they could have kept.
fn flush(file: &File) -> io::Result<()> {
    #[cfg(test)]
    if FAIL_FLUSH.with(std::cell::Cell::get) {
        return Err(io::Error::other("the disk refused the flush (injected)"));
    }

    match file.sync_all() {
        Err(error) if cannot_flush(&error) => {
            // macOS: `sync_all` asks for a full flush of the drive, which fewer file systems know than a plain one.
            #[cfg(unix)]
            {
                use std::os::fd::AsRawFd;

                // SAFETY: a plain syscall on an open descriptor.
                if unsafe { libc::fsync(file.as_raw_fd()) } != 0 {
                    let error = io::Error::last_os_error();

                    if !cannot_flush(&error) {
                        return Err(error);
                    }
                }
            }

            Ok(())
        }
        other => other,
    }
}

fn cannot_flush(error: &io::Error) -> bool {
    #[cfg(unix)]
    let codes = [
        libc::ENOTSUP,
        libc::EOPNOTSUPP,
        libc::EINVAL,
        libc::ENOTTY,
        libc::ENOSYS,
    ];
    // ERROR_INVALID_FUNCTION and ERROR_NOT_SUPPORTED.
    #[cfg(windows)]
    let codes = [1, 50];

    error
        .raw_os_error()
        .is_some_and(|code| codes.contains(&code))
}

fn put(file: &mut File, content: &[u8]) -> io::Result<()> {
    #[cfg(test)]
    if let Some(at) = FAIL_AT.with(std::cell::Cell::get) {
        file.write_all(&content[..at.min(content.len())])?;

        return Err(io::Error::other("the disk refused the write (injected)"));
    }

    file.write_all(content)
}

#[cfg(test)]
thread_local! {
    /// Test seams for what no test can time or ask of a disk: one that is full after so many bytes, one that fails at the flush,
    /// one whose exchange answers this error, and a save by someone else right before the exchange with this number (0 is the
    /// one that puts the new text in place).
    static FAIL_AT: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    static FAIL_FLUSH: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static FAIL_EXCHANGE: std::cell::Cell<Option<i32>> = const { std::cell::Cell::new(None) };
    static BEFORE_EXCHANGE: std::cell::RefCell<Option<Box<dyn Fn(usize)>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn before_exchange(turn: usize) {
    BEFORE_EXCHANGE.with(|hook| {
        if let Some(run) = hook.borrow().as_ref() {
            run(turn);
        }
    });
}

#[cfg(not(test))]
fn before_exchange(_turn: usize) {}

/// The error a test wants the exchange to answer.
#[cfg(test)]
fn injected_exchange_error() -> io::Result<()> {
    FAIL_EXCHANGE
        .with(std::cell::Cell::get)
        .map_or(Ok(()), |code| Err(io::Error::from_raw_os_error(code)))
}

#[cfg(not(test))]
fn injected_exchange_error() -> io::Result<()> {
    Ok(())
}

/// A name for the new text beside the file. No two writes share one, of this process or another.
pub(super) fn staged_name() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let nanos = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.subsec_nanos());

    format!(
        ".neore-write-{}-{}-{nanos}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst)
    )
}

#[cfg_attr(unix, path = "replace/unix.rs")]
#[cfg_attr(windows, path = "replace/windows.rs")]
mod swap;

#[cfg(test)]
mod tests;
