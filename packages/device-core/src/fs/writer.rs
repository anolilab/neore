//! The one writer of a person's folder for file checkpoints: a restore puts files back, removes files and recreates
//! links through here and nowhere else (there is no TypeScript writer).
//!
//! Every path is RELATIVE to a root the core resolved from an approval. The root is walked from `/` one component at a
//! time with `O_NOFOLLOW` (`confined::open_dir`), and so is every folder below it: a link at ANY component, in the root's
//! own ancestors or in the middle of the path, is refused, never followed. The last component is replaced by a rename of a
//! temp file made in the same folder, so a link there is replaced, not written through. The text of the path is judged
//! first: `..`, an empty segment, a backslash, `:` or NUL, a `.git` segment and every name on the credential list
//! (`secret_names`) are refused before the disk is touched.
//!
//! A write may name what it expects to find at the last component (`Expect`): the identity read when the restore was
//! planned. It is compared right before the replace, and a file that changed since is left alone (`Changed`).
//!
//! Unix only; elsewhere every call is refused.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::folder_view::check_relative;
use crate::secret_names::is_secret_name;

/// A link target longer than this is refused (the longest a file system takes).
#[cfg(unix)]
const MAX_LINK_TARGET: usize = 4096;

/// Why a write was refused. Each has a fixed phrase and none carries a path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteError {
    /// The leaf is not what the caller expected: it changed since the plan.
    Changed,
    /// Something else failed (a full disk, a permission, a folder where a file is).
    Io,
    /// A link, or a file where a folder must be, below the root; or the root itself is not one this can open.
    Outside,
    /// The text of the path is not a plain relative path.
    Path,
    /// A `.git` segment or a name on the credential list.
    Secret,
    /// Not supported on this platform.
    Unsupported,
}

impl WriteError {
    /// The fixed phrase a caller may pass on.
    pub fn phrase(self) -> &'static str {
        match self {
            WriteError::Changed => "changed",
            WriteError::Io => "io",
            WriteError::Outside => "outside_folder",
            WriteError::Path => "path",
            WriteError::Secret => "secret",
            WriteError::Unsupported => "unsupported_platform",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StampKind {
    Dir,
    File,
    Link,
    Other,
}

/// What a name is on disk, read without following it. The numbers are decimal text: JavaScript cannot hold a `u64`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stamp {
    pub dev: String,
    pub ino: String,
    pub kind: StampKind,
    pub mtime_ns: String,
    pub size: u64,
}

/// What the last component must be when a write replaces it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Expect {
    Any,
    /// Nothing is there.
    Absent,
    Is(Stamp),
}

/// The relative path judged on its text: the one judgement of what a restore may write, which the signed plan's list uses too. A path to
/// write is never empty.
pub(crate) fn judged(rel: &str) -> Result<Vec<&str>, WriteError> {
    let segments = check_relative(rel).map_err(|_| WriteError::Path)?;

    if segments.is_empty() {
        return Err(WriteError::Path);
    }

    if segments.iter().any(|segment| is_secret_name(segment)) {
        return Err(WriteError::Secret);
    }

    Ok(segments)
}

#[cfg(unix)]
mod unix {
    use super::{judged, Expect, Stamp, StampKind, WriteError, MAX_LINK_TARGET};
    use crate::fs::confined::{open_dir, openat, traverse, SEARCH};
    use std::ffi::{CString, OsStr};
    use std::fs::File;
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn c_name(name: &str) -> Result<CString, WriteError> {
        CString::new(name).map_err(|_| WriteError::Path)
    }

    /// The root, then each folder of `segments` below it, none followed if it is a link. A missing folder is made when
    /// `create`; a missing one otherwise ends the walk with `Ok(None)`.
    fn parent(root: &Path, segments: &[&str], create: bool) -> Result<Option<OwnedFd>, WriteError> {
        let roots = [root.to_path_buf()];
        let mut dir = open_dir(&roots, root, false).map_err(|_| WriteError::Outside)?;

        for segment in segments {
            let name = OsStr::new(segment);

            dir = match traverse(dir.as_raw_fd(), name, SEARCH) {
                Ok(next) => next,
                Err(error) if error.raw_os_error() == Some(libc::ENOENT) => {
                    if !create {
                        return Ok(None);
                    }

                    let cname = c_name(segment)?;
                    // SAFETY: `cname` is NUL-terminated and lives through the call; `dir` is an open folder.
                    let made = unsafe { libc::mkdirat(dir.as_raw_fd(), cname.as_ptr(), 0o777) };

                    if made != 0
                        && std::io::Error::last_os_error().raw_os_error() != Some(libc::EEXIST)
                    {
                        return Err(WriteError::Io);
                    }

                    // Opened again, never taken as made: a link put there since is refused like any other.
                    traverse(dir.as_raw_fd(), name, SEARCH).map_err(|_| WriteError::Outside)?
                }
                Err(_) => return Err(WriteError::Outside),
            };
        }

        Ok(Some(dir))
    }

    // `st_dev` is 32 bits wide on macOS, 64 on Linux: the cast is a no-op on one and a widening on the other.
    #[allow(clippy::unnecessary_cast)]
    fn stamp_of(stat: &libc::stat) -> Stamp {
        let kind = match stat.st_mode & libc::S_IFMT {
            libc::S_IFDIR => StampKind::Dir,
            libc::S_IFREG => StampKind::File,
            libc::S_IFLNK => StampKind::Link,
            _ => StampKind::Other,
        };
        let nanos = i128::from(stat.st_mtime) * 1_000_000_000 + i128::from(stat.st_mtime_nsec);

        Stamp {
            dev: (stat.st_dev as u64).to_string(),
            ino: (stat.st_ino as u64).to_string(),
            kind,
            mtime_ns: nanos.to_string(),
            size: stat.st_size.max(0) as u64,
        }
    }

    fn leaf(dir: &OwnedFd, name: &CString) -> Result<Option<Stamp>, WriteError> {
        // SAFETY: an all-zero `stat` is a valid out-parameter for `fstatat`.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: `dir` is open, `name` is NUL-terminated, `stat` is a valid out-parameter.
        let found = unsafe {
            libc::fstatat(
                dir.as_raw_fd(),
                name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };

        if found == 0 {
            return Ok(Some(stamp_of(&stat)));
        }

        match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::ENOENT) => Ok(None),
            _ => Err(WriteError::Io),
        }
    }

    fn temp_name() -> CString {
        let count = COUNTER.fetch_add(1, Ordering::SeqCst);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.subsec_nanos());

        CString::new(format!(
            ".neore-restore-{}-{count}-{nanos}",
            std::process::id()
        ))
        .expect("a temp name holds no NUL")
    }

    fn unlink(dir: &OwnedFd, name: &CString, flags: libc::c_int) -> std::io::Result<()> {
        // SAFETY: `dir` is open and `name` is NUL-terminated.
        if unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), flags) } == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }

    fn rename(dir: &OwnedFd, from: &CString, to: &CString) -> Result<(), WriteError> {
        // SAFETY: both names are NUL-terminated and `dir` is open.
        let done =
            unsafe { libc::renameat(dir.as_raw_fd(), from.as_ptr(), dir.as_raw_fd(), to.as_ptr()) };

        if done == 0 {
            Ok(())
        } else {
            Err(WriteError::Io)
        }
    }

    /// Moves `name` out of the way under `aside`. `Changed` when there was nothing to move: the file it was to replace is gone.
    fn move_aside(dir: &OwnedFd, name: &CString, aside: &CString) -> Result<(), WriteError> {
        // SAFETY: both names are NUL-terminated and `dir` is open.
        let done = unsafe {
            libc::renameat(
                dir.as_raw_fd(),
                name.as_ptr(),
                dir.as_raw_fd(),
                aside.as_ptr(),
            )
        };

        if done == 0 {
            return Ok(());
        }

        match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::ENOENT) => Err(WriteError::Changed),
            _ => Err(WriteError::Io),
        }
    }

    #[cfg(test)]
    type Hooks = std::collections::HashMap<&'static str, Box<dyn Fn()>>;

    #[cfg(test)]
    thread_local! {
        /// Test seams for what no test can time: a save that lands at one named step of an install.
        pub(super) static HOOKS: std::cell::RefCell<Hooks> = std::cell::RefCell::new(Hooks::new());
    }

    #[cfg(test)]
    fn hook(step: &str) {
        HOOKS.with(|hooks| {
            if let Some(run) = hooks.borrow().get(step) {
                run();
            }
        });
    }

    #[cfg(not(test))]
    fn hook(_step: &str) {}

    /// Makes `temp` the file called `name`, unless something is called that already: `Changed` then, and nothing was replaced. A hard link
    /// is the one step that refuses to replace on every unix, so a save that lands between the last look and this is never overwritten.
    fn link_new(dir: &OwnedFd, temp: &CString, name: &CString) -> Result<(), WriteError> {
        hook("before_link");

        // SAFETY: both names are NUL-terminated and `dir` is open.
        let made = unsafe {
            libc::linkat(
                dir.as_raw_fd(),
                temp.as_ptr(),
                dir.as_raw_fd(),
                name.as_ptr(),
                0,
            )
        };

        if made == 0 {
            return Ok(());
        }

        match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::EEXIST) => Err(WriteError::Changed),
            // A file system without hard links: the name is looked at once more and the file is renamed in, with the short window that leaves.
            Some(code)
                if matches!(code, libc::EPERM | libc::EMLINK)
                    || code == libc::ENOTSUP
                    || code == libc::EOPNOTSUPP =>
            {
                if leaf(dir, name)?.is_some() {
                    Err(WriteError::Changed)
                } else {
                    rename(dir, temp, name)
                }
            }
            _ => Err(WriteError::Io),
        }
    }

    /// Puts a file moved aside back under its name. When another file took the name meanwhile it stays where the person put it, and the
    /// moved one is kept under its temporary name rather than lost.
    fn put_back(dir: &OwnedFd, aside: &CString, name: &CString) -> WriteError {
        match link_new(dir, aside, name) {
            Ok(()) => {
                let _ = unlink(dir, aside, 0);
            }
            Err(WriteError::Changed) => {}
            Err(_) => {
                let _ = rename(dir, aside, name);
            }
        }

        WriteError::Changed
    }

    /// Makes `temp` the file called `name` while the file there is the one that was captured. The old file is moved aside first, so the
    /// identity that is checked is the identity of the file that is replaced, and anything saved after that lands under a free name and is
    /// kept: a check followed by a rename would let a save in between be overwritten.
    fn install(
        dir: &OwnedFd,
        name: &CString,
        temp: &CString,
        expect: &Expect,
    ) -> Result<(), WriteError> {
        match expect {
            Expect::Any => rename(dir, temp, name),
            Expect::Absent => {
                link_new(dir, temp, name)?;
                let _ = unlink(dir, temp, 0);

                Ok(())
            }
            Expect::Is(wanted) => {
                let aside = temp_name();

                move_aside(dir, name, &aside)?;
                hook("after_aside");

                if leaf(dir, &aside)?.as_ref() != Some(wanted) {
                    return Err(put_back(dir, &aside, name));
                }

                match link_new(dir, temp, name) {
                    Ok(()) => {
                        let _ = unlink(dir, temp, 0);
                        let _ = unlink(dir, &aside, 0);

                        Ok(())
                    }
                    // Another file took the name since the old one went aside: it stays, and the old one, which was the captured one, goes.
                    Err(WriteError::Changed) => {
                        let _ = unlink(dir, &aside, 0);

                        Err(WriteError::Changed)
                    }
                    Err(error) => {
                        put_back(dir, &aside, name);

                        Err(error)
                    }
                }
            }
        }
    }

    pub fn stat(root: &Path, rel: &str) -> Result<Option<Stamp>, WriteError> {
        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;

        match parent(root, folders, false)? {
            None => Ok(None),
            Some(dir) => leaf(&dir, &c_name(last)?),
        }
    }

    /// The permission bits of the regular file at `name`, when there is one.
    fn leaf_mode(dir: &OwnedFd, name: &CString) -> Option<libc::mode_t> {
        // SAFETY: an all-zero `stat` is a valid out-parameter for `fstatat`.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: `dir` is open, `name` is NUL-terminated, `stat` is a valid out-parameter.
        let found = unsafe {
            libc::fstatat(
                dir.as_raw_fd(),
                name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };

        (found == 0 && stat.st_mode & libc::S_IFMT == libc::S_IFREG).then_some(stat.st_mode & 0o777)
    }

    /// The bits the written file gets, or `None` to leave a new file as the umask makes it.
    fn target_mode(existing: Option<libc::mode_t>, executable: bool) -> Option<libc::mode_t> {
        match (existing, executable) {
            // Each read bit gains the execute bit beside it.
            (Some(bits), true) => Some(bits | ((bits & 0o444) >> 2)),
            (Some(bits), false) => Some(bits & !0o111),
            (None, true) => Some(0o755),
            (None, false) => None,
        }
    }

    fn set_mode(file: &File, mode: Option<libc::mode_t>) -> std::io::Result<()> {
        let Some(mode) = mode else {
            return Ok(());
        };

        // SAFETY: `file` is open.
        if unsafe { libc::fchmod(file.as_raw_fd(), mode) } == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }

    pub fn write_file(
        root: &Path,
        rel: &str,
        bytes: &[u8],
        executable: bool,
        expect: &Expect,
    ) -> Result<(), WriteError> {
        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;
        let dir = parent(root, folders, true)?.ok_or(WriteError::Io)?;
        let name = c_name(last)?;
        let temp = temp_name();
        // What the file will be: a file that is replaced keeps its permission bits and changes only its execute bits (a private file
        // stays private); a new one is made under the process's umask, and an executable one is `0755`.
        let mode = target_mode(leaf_mode(&dir, &name), executable);
        let fd = openat(
            dir.as_raw_fd(),
            OsStr::from_bytes(temp.to_bytes()),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        )
        .map_err(|_| WriteError::Io)?;
        // SAFETY: `fd` is an owned, open descriptor that `File` takes over.
        let mut file = unsafe { File::from_raw_fd(std::os::fd::IntoRawFd::into_raw_fd(fd)) };

        // Before the first byte: the temp file never holds the content under looser bits than the file it replaces.
        let written = set_mode(&file, mode)
            .and_then(|()| file.write_all(bytes))
            .and_then(|()| file.sync_all());

        drop(file);

        let finish = written
            .map_err(|_| WriteError::Io)
            .and_then(|()| install(&dir, &name, &temp, expect));

        if finish.is_err() {
            let _ = unlink(&dir, &temp, 0);
        }

        finish
    }

    pub fn write_link(
        root: &Path,
        rel: &str,
        target: &str,
        expect: &Expect,
    ) -> Result<(), WriteError> {
        if target.is_empty() || target.len() > MAX_LINK_TARGET || target.contains('\0') {
            return Err(WriteError::Path);
        }

        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;
        let dir = parent(root, folders, true)?.ok_or(WriteError::Io)?;
        let name = c_name(last)?;
        let temp = temp_name();
        let target = c_name(target)?;
        // SAFETY: both names are NUL-terminated and `dir` is open.
        let made = unsafe { libc::symlinkat(target.as_ptr(), dir.as_raw_fd(), temp.as_ptr()) };

        if made != 0 {
            return Err(WriteError::Io);
        }

        let finish = install(&dir, &name, &temp, expect);

        if finish.is_err() {
            let _ = unlink(&dir, &temp, 0);
        }

        finish
    }

    /// Removes a file or a link (the link itself, never what it points to). A folder is refused.
    pub fn remove(root: &Path, rel: &str, expect: &Expect) -> Result<(), WriteError> {
        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;
        let Some(dir) = parent(root, folders, false)? else {
            return if matches!(expect, Expect::Any | Expect::Absent) {
                Ok(())
            } else {
                Err(WriteError::Changed)
            };
        };
        let name = c_name(last)?;

        let found = leaf(&dir, &name)?;

        if found
            .as_ref()
            .is_some_and(|stamp| stamp.kind == StampKind::Dir)
        {
            return Err(WriteError::Io);
        }

        match expect {
            Expect::Any => match found {
                None => Ok(()),
                Some(_) => unlink(&dir, &name, 0).map_err(|_| WriteError::Io),
            },
            Expect::Absent => found.map_or(Ok(()), |_| Err(WriteError::Changed)),
            Expect::Is(wanted) => {
                // Moved aside, and only then looked at: what is deleted is the file that was checked, never one saved in between.
                let aside = temp_name();

                move_aside(&dir, &name, &aside)?;
                hook("after_aside");

                if leaf(&dir, &aside)?.as_ref() != Some(wanted) {
                    return Err(put_back(&dir, &aside, &name));
                }

                unlink(&dir, &aside, 0).map_err(|_| WriteError::Io)
            }
        }
    }

    /// Removes a folder if it is empty; one that holds anything stays, and is not an error.
    pub fn remove_empty_dir(root: &Path, rel: &str) -> Result<(), WriteError> {
        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;
        let Some(dir) = parent(root, folders, false)? else {
            return Ok(());
        };

        match unlink(&dir, &c_name(last)?, libc::AT_REMOVEDIR) {
            Ok(()) => Ok(()),
            Err(error) => match error.raw_os_error() {
                Some(libc::ENOTEMPTY | libc::EEXIST | libc::ENOENT | libc::ENOTDIR) => Ok(()),
                _ => Err(WriteError::Io),
            },
        }
    }
}

/// What `rel` is under `root` (a canonical path), without following it; `None` when nothing is there.
pub fn stat(root: &Path, rel: &str) -> Result<Option<Stamp>, WriteError> {
    #[cfg(unix)]
    return unix::stat(root, rel);
    #[cfg(not(unix))]
    {
        let _ = (root, rel);
        Err(WriteError::Unsupported)
    }
}

/// Writes `bytes` to `rel` under `root`: made beside it and renamed over it, so a link there is replaced and never
/// written through. Folders on the way are made. A file that is replaced keeps its permission bits and changes only its
/// execute bits (`executable` turns them on, else off); a new file gets the umask's bits, or `0755` when `executable`.
pub fn write_file(
    root: &Path,
    rel: &str,
    bytes: &[u8],
    executable: bool,
    expect: &Expect,
) -> Result<(), WriteError> {
    #[cfg(unix)]
    return unix::write_file(root, rel, bytes, executable, expect);
    #[cfg(not(unix))]
    {
        let _ = (root, rel, bytes, executable, expect);
        Err(WriteError::Unsupported)
    }
}

/// Makes `rel` a link to `target` (kept as text, never resolved or followed), replacing what is there.
pub fn write_link(root: &Path, rel: &str, target: &str, expect: &Expect) -> Result<(), WriteError> {
    #[cfg(unix)]
    return unix::write_link(root, rel, target, expect);
    #[cfg(not(unix))]
    {
        let _ = (root, rel, target, expect);
        Err(WriteError::Unsupported)
    }
}

/// Removes the file or link at `rel`. A name that is already gone is done.
pub fn remove(root: &Path, rel: &str, expect: &Expect) -> Result<(), WriteError> {
    #[cfg(unix)]
    return unix::remove(root, rel, expect);
    #[cfg(not(unix))]
    {
        let _ = (root, rel, expect);
        Err(WriteError::Unsupported)
    }
}

/// Removes the folder at `rel` when it is empty.
pub fn remove_empty_dir(root: &Path, rel: &str) -> Result<(), WriteError> {
    #[cfg(unix)]
    return unix::remove_empty_dir(root, rel);
    #[cfg(not(unix))]
    {
        let _ = (root, rel);
        Err(WriteError::Unsupported)
    }
}

#[cfg(all(test, unix))]
mod tests;
