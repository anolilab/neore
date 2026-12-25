//! Replacing the text of an existing file so that no crash, full disk or failed write leaves it empty or half written, and so
//! that a change someone else saved since it was read is not overwritten.
//!
//! The new text is written to a file beside the old one, flushed, and put in its place in one step of the file system: after
//! a crash the name holds the old text or the new one, whole. The new file takes over what belongs to the old one (its
//! permission bits, owner, access list and extended attributes).
//!
//! A few files cannot be replaced that way without losing something: one with another name (a hard link, which must go on
//! naming the same file), one whose folder this user may not write, one whose owner or attributes cannot be carried over,
//! and on Windows one another program holds open. Those are written in place, over the old text and cut only once the new
//! text is there, so that a write that fails leaves the old text; a crash in the middle of such a write can still mix the
//! two.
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

#[derive(Debug)]
struct Changed;

impl std::fmt::Display for Changed {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(CHANGED)
    }
}

impl std::error::Error for Changed {}

fn changed() -> io::Error {
    io::Error::other(Changed)
}

/// Whether an error of [`replace`] says that the file was not what the caller expected: it was not touched.
pub(super) fn is_changed(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<Changed>())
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

    // Before the text is read: a save during the reading then counts as one after it.
    let judged = target.metadata()?;

    if !judged.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "is not a plain file",
        ));
    }

    let linked = file_has_other_names(&target)?;

    // Before anything is written: a refusal leaves the file as it was.
    if linked && rules.refuse_hard_links {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "the file has more than one hard link",
        ));
    }

    match expected {
        Expected::Any => {}
        Expected::Missing => return Err(changed()),
        Expected::Holds(wanted) => {
            if Fingerprint::of_file(&mut target).ok().as_ref() != Some(wanted) {
                return Err(changed());
            }
        }
    }

    if !linked {
        match swap::swap(roots, path, (target, &judged), content, expected)? {
            None => return Ok(()),
            Some(kept) => target = kept,
        }
    }

    write_in_place(&mut target, content)
}

/// Makes a new file. One that could not be written whole is removed again.
pub(super) fn create(roots: &[PathBuf], path: &Path, content: &[u8]) -> io::Result<()> {
    let mut file = confined::open_file(roots, path, Open::Create)?;

    put(&mut file, content).inspect_err(|_| {
        let _ = confined::remove_file(roots, path);
    })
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

    let written = put(file, content);

    if written.is_err() && readable {
        file.seek(SeekFrom::Start(0))?;
        file.write_all(&covered)?;
        file.set_len(size)?;
    }

    written?;
    file.set_len(content.len() as u64)?;
    file.sync_all()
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
    /// Test seams for what no test can time: a disk that is full after so many bytes, and a save by someone else between the
    /// last look at a file and its replacement.
    static FAIL_AT: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    static BEFORE_SWAP: std::cell::RefCell<Option<Box<dyn Fn()>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn before_swap() {
    BEFORE_SWAP.with(|hook| {
        if let Some(run) = hook.borrow().as_ref() {
            run();
        }
    });
}

#[cfg(not(test))]
fn before_swap() {}

/// A name for the new text beside the file. No two writes share one, of this process or another.
fn staged_name() -> String {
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

/// Whether making the new file failed because of who may write the folder: the file itself may still be written.
fn folder_is_closed(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem
    )
}

#[cfg(unix)]
mod swap {
    use super::super::confined::{open_dir, openat};
    use super::{before_swap, changed, folder_is_closed, put, staged_name, Expected};
    use std::ffi::{CString, OsStr};
    use std::fs::File;
    use std::io;
    use std::os::fd::{AsRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::{Path, PathBuf};

    /// Puts `content` in the place of `target`, the open file at `path`. `Some(target)` when it has to be written in place.
    ///
    /// The two files change places in one step, and only then is the one that came out looked at: it must be the very file
    /// that was judged, unchanged since. One saved in between goes back under its name.
    pub(super) fn swap(
        roots: &[PathBuf],
        path: &Path,
        (target, judged): (File, &std::fs::Metadata),
        content: &[u8],
        _expected: &Expected,
    ) -> io::Result<Option<File>> {
        let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
            return Ok(Some(target));
        };
        let dir = open_dir(roots, parent, false)?;
        let name = c_name(name.as_bytes())?;
        let staged = c_name(staged_name().as_bytes())?;
        let mut new = match openat(
            dir.as_raw_fd(),
            OsStr::from_bytes(staged.as_bytes()),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        ) {
            Ok(fd) => File::from(fd),
            Err(error) if folder_is_closed(&error) => return Ok(Some(target)),
            Err(error) => return Err(error),
        };

        // Before the first byte: the new text is never readable by more people than the old one was.
        if keep_attributes(&target, &new).is_err() {
            unlink(&dir, &staged);

            return Ok(Some(target));
        }

        if let Err(error) = put(&mut new, content).and_then(|()| new.sync_all()) {
            unlink(&dir, &staged);

            return Err(error);
        }

        before_swap();

        let swapped = match exchange(&dir, &staged, &name) {
            Ok(()) => true,
            // A file system that cannot swap two names: looked at once more, then renamed over, with the short window that leaves.
            Err(error) if cannot_exchange(&error) => {
                if !is_still(&dir, &name, judged) {
                    unlink(&dir, &staged);

                    return Err(changed());
                }

                if let Err(error) = rename(&dir, &staged, &name) {
                    unlink(&dir, &staged);

                    return Err(error);
                }

                false
            }
            Err(error) => {
                unlink(&dir, &staged);

                // The name is gone: someone removed or moved the file.
                return Err(if error.raw_os_error() == Some(libc::ENOENT) {
                    changed()
                } else {
                    error
                });
            }
        };

        if swapped {
            // The old file has the staged name now.
            let same = is_still(&dir, &staged, judged);

            if !same {
                exchange(&dir, &staged, &name)?;
            }

            unlink(&dir, &staged);

            if !same {
                return Err(changed());
            }
        }

        Ok(None)
    }

    fn c_name(name: &[u8]) -> io::Result<CString> {
        CString::new(name).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
    }

    /// Whether `name` is the file that was judged, with nothing written to it since. Its change time is not compared: a
    /// rename moves it.
    fn is_still(dir: &OwnedFd, name: &CString, judged: &std::fs::Metadata) -> bool {
        // `O_PATH`-like opens differ per system; a plain read never follows the last component and never blocks.
        openat(
            dir.as_raw_fd(),
            OsStr::from_bytes(name.as_bytes()),
            libc::O_RDONLY | libc::O_NONBLOCK,
        )
        .or_else(|error| {
            // A file that may be written and not read.
            if error.kind() == io::ErrorKind::PermissionDenied {
                openat(
                    dir.as_raw_fd(),
                    OsStr::from_bytes(name.as_bytes()),
                    libc::O_WRONLY | libc::O_NONBLOCK,
                )
            } else {
                Err(error)
            }
        })
        .and_then(|fd| File::from(fd).metadata())
        .is_ok_and(|now| {
            (
                now.dev(),
                now.ino(),
                now.size(),
                now.mtime(),
                now.mtime_nsec(),
            ) == (
                judged.dev(),
                judged.ino(),
                judged.size(),
                judged.mtime(),
                judged.mtime_nsec(),
            )
        })
    }

    fn unlink(dir: &OwnedFd, name: &CString) {
        // SAFETY: `dir` is open and `name` is NUL-terminated.
        let _ = unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) };
    }

    fn done(result: libc::c_int) -> io::Result<()> {
        if result == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    fn rename(dir: &OwnedFd, from: &CString, to: &CString) -> io::Result<()> {
        // SAFETY: both names are NUL-terminated and `dir` is open.
        done(unsafe {
            libc::renameat(dir.as_raw_fd(), from.as_ptr(), dir.as_raw_fd(), to.as_ptr())
        })
    }

    /// The two names change files, in one step.
    fn exchange(dir: &OwnedFd, one: &CString, other: &CString) -> io::Result<()> {
        #[cfg(target_vendor = "apple")]
        {
            // SAFETY: both names are NUL-terminated and `dir` is open.
            done(unsafe {
                libc::renameatx_np(
                    dir.as_raw_fd(),
                    one.as_ptr(),
                    dir.as_raw_fd(),
                    other.as_ptr(),
                    libc::RENAME_SWAP,
                )
            })
        }
        #[cfg(any(target_os = "linux", target_os = "android"))]
        {
            // By number: not every C library this is built against has the function.
            // SAFETY: both names are NUL-terminated and `dir` is open.
            let result = unsafe {
                libc::syscall(
                    libc::SYS_renameat2,
                    dir.as_raw_fd(),
                    one.as_ptr(),
                    dir.as_raw_fd(),
                    other.as_ptr(),
                    libc::RENAME_EXCHANGE,
                )
            };

            done(if result == 0 { 0 } else { -1 })
        }
        #[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
        {
            let _ = (dir, one, other);

            Err(io::Error::from_raw_os_error(libc::ENOTSUP))
        }
    }

    fn cannot_exchange(error: &io::Error) -> bool {
        // `ENOTSUP` and `EOPNOTSUPP` are one number on Linux and two on macOS.
        error.raw_os_error().is_some_and(|code| {
            [
                libc::EINVAL,
                libc::ENOSYS,
                libc::ENOTSUP,
                libc::EOPNOTSUPP,
                libc::EPERM,
            ]
            .contains(&code)
        })
    }

    /// Gives `new` the owner, permission bits, access list and extended attributes of `old`. An error means that something
    /// would be lost: the file is then written in place.
    fn keep_attributes(old: &File, new: &File) -> io::Result<()> {
        let (from, to) = (old.metadata()?, new.metadata()?);

        if (from.uid(), from.gid()) != (to.uid(), to.gid()) {
            // SAFETY: `new` is open.
            done(unsafe { libc::fchown(new.as_raw_fd(), from.uid(), from.gid()) })?;
        }

        copy_extended(old, new)?;
        // Last: a change of owner clears some of the bits.
        // SAFETY: `new` is open.
        done(unsafe { libc::fchmod(new.as_raw_fd(), (from.mode() & 0o7777) as libc::mode_t) })
    }

    #[cfg(target_vendor = "apple")]
    fn copy_extended(old: &File, new: &File) -> io::Result<()> {
        // SAFETY: both files are open, and no state is passed.
        done(unsafe {
            libc::fcopyfile(
                old.as_raw_fd(),
                new.as_raw_fd(),
                std::ptr::null_mut(),
                libc::COPYFILE_ACL | libc::COPYFILE_XATTR,
            )
        })
    }

    /// The attributes a person or a program sets (`user.*`) and the access list. A security module's own (`security.*`) are
    /// its to give a new file.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn copy_extended(old: &File, new: &File) -> io::Result<()> {
        let mut names = vec![0u8; 64 * 1024];
        // SAFETY: the file is open and the buffer's length is passed with it.
        let length =
            unsafe { libc::flistxattr(old.as_raw_fd(), names.as_mut_ptr().cast(), names.len()) };

        if length < 0 {
            let error = io::Error::last_os_error();

            // A file system without attributes has none to lose.
            return if error.raw_os_error() == Some(libc::ENOTSUP) {
                Ok(())
            } else {
                Err(error)
            };
        }

        for name in names[..length as usize]
            .split_inclusive(|byte| *byte == 0)
            .filter(|name| !name.starts_with(b"security."))
        {
            let mut value = vec![0u8; 64 * 1024];
            // SAFETY: `name` ends with its NUL, the file is open and the buffer's length is passed with it.
            let size = unsafe {
                libc::fgetxattr(
                    old.as_raw_fd(),
                    name.as_ptr().cast(),
                    value.as_mut_ptr().cast(),
                    value.len(),
                )
            };

            if size < 0 {
                return Err(io::Error::last_os_error());
            }

            // SAFETY: as above; `size` bytes of `value` were filled.
            done(unsafe {
                libc::fsetxattr(
                    new.as_raw_fd(),
                    name.as_ptr().cast(),
                    value.as_ptr().cast(),
                    size as usize,
                    0,
                )
            })?;
        }

        Ok(())
    }

    #[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
    fn copy_extended(_old: &File, _new: &File) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(windows)]
mod swap {
    use super::super::confined::{self, final_path, is_placeholder};
    use super::super::Open;
    use super::{before_swap, changed, folder_is_closed, put, staged_name, Expected};
    use std::fs::File;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use windows_sys::Win32::Storage::FileSystem::{ReplaceFileW, REPLACEFILE_IGNORE_MERGE_ERRORS};

    /// Puts `content` in the place of `target`, the open file at `path`. `Some(target)` when it has to be written in place.
    ///
    /// `ReplaceFileW` keeps the old file's access list, attributes, streams and creation time. It takes names, so both are the
    /// real path of a handle that was checked to be inside a root; were the folder swapped since, the staged name, which no
    /// other folder has, would not be found and nothing would change.
    pub(super) fn swap(
        roots: &[PathBuf],
        path: &Path,
        (target, _judged): (File, &std::fs::Metadata),
        content: &[u8],
        expected: &Expected,
    ) -> io::Result<Option<File>> {
        // A cloud placeholder or a deduplicated file is its driver's to write.
        if is_placeholder(&target)? {
            return Ok(Some(target));
        }

        let real = final_path(&target)?;
        let Some(folder) = real.parent() else {
            return Ok(Some(target));
        };
        let staged = folder.join(staged_name());
        let mut new = match confined::open_file(roots, &staged, Open::Create) {
            Ok(file) => file,
            Err(error) if folder_is_closed(&error) => return Ok(Some(target)),
            Err(error) => return Err(error),
        };
        let written = put(&mut new, content).and_then(|()| new.sync_all());

        // Neither may be open while the names change hands.
        drop(new);

        if let Err(error) = written {
            let _ = confined::remove_file(roots, &staged);

            return Err(error);
        }

        drop(target);
        before_swap();

        let still = match (expected, super::expectation(roots, path)) {
            (Expected::Holds(wanted), Expected::Holds(now)) => *wanted == now,
            (Expected::Holds(_), _) => false,
            _ => true,
        };

        if !still {
            let _ = confined::remove_file(roots, &staged);

            return Err(changed());
        }

        let result = replace_file(&real, &staged);

        if result.is_ok() {
            return Ok(None);
        }

        // One way this fails leaves the old file gone and the new one under its staged name: finish the move.
        if !real.exists() && std::fs::rename(&staged, &real).is_ok() {
            return Ok(None);
        }

        let _ = confined::remove_file(roots, &staged);

        // Another program holds the file open, or its folder does not let names change: written in place, if it may be.
        confined::open_file(roots, path, Open::Change).map(Some)
    }

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain([0]).collect()
    }

    fn replace_file(target: &Path, staged: &Path) -> io::Result<()> {
        let (target, staged) = (wide(target), wide(staged));
        // SAFETY: both paths are NUL-terminated and outlive the call; the other arguments may be null.
        let replaced = unsafe {
            ReplaceFileW(
                target.as_ptr(),
                staged.as_ptr(),
                std::ptr::null(),
                REPLACEFILE_IGNORE_MERGE_ERRORS,
                std::ptr::null(),
                std::ptr::null(),
            )
        };

        if replaced == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests;
