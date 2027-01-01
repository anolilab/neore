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
//! A replace or a removal takes two steps: the old file goes aside under a temp name, then its name is used again or stays free. An app
//! that stops in between leaves the name missing; [`put_back_cut_off`] undoes that first step.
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
    /// The old file is still aside: neither the new one nor it could take the name. What had been made ready is kept beside it.
    Aside,
    /// The old file was found aside, and the permissions of the folder do not allow to put it back. Unlike `Denied` it is no answer about the
    /// path: the file is still to be put back, so the caller stops.
    AsideDenied,
    /// The permissions of the folder or the file do not allow it. It says something about this path alone, and waiting does not help.
    Denied,
    /// Something else failed (a full disk, a permission, a folder where a file is).
    Io,
    /// A link, or a file where a folder must be, below the root; or the root itself is not one this can open.
    Outside,
    /// The text of the path is not a plain relative path.
    Path,
    /// A `.git` segment or a name on the credential list.
    Secret,
    /// A file is over the size a copy takes.
    TooLarge,
    /// Not supported on this platform.
    Unsupported,
}

impl WriteError {
    /// The fixed phrase a caller may pass on.
    pub fn phrase(self) -> &'static str {
        match self {
            // A fault that can pass, like any other: the caller stops, and `put_back_cut_off` has all it needs.
            WriteError::Aside => "io",
            WriteError::AsideDenied => "aside_denied",
            WriteError::Changed => "changed",
            WriteError::Denied => "denied",
            WriteError::Io => "io",
            WriteError::Outside => "outside_folder",
            WriteError::Path => "path",
            WriteError::Secret => "secret",
            WriteError::TooLarge => "too_large",
            WriteError::Unsupported => "unsupported_platform",
        }
    }
}

/// The most bytes of one file a copy between two roots takes.
pub const COPY_MAX_BYTES: u64 = 100 * 1024 * 1024;

/// What a name is, read without following it: kind, permission bits, size, whether the file has another name, and the SHA-256 (lower-case
/// hex) of a file's bytes or of a link's target text. A folder or anything else has no digest.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Observed {
    pub hard_linked: bool,
    pub kind: StampKind,
    pub mode: u32,
    pub sha256: String,
    pub size: u64,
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

/// What a copy's source looked like to the plan that listed it: the file's size, its modification time in nanoseconds, its inode and its
/// permission bits. The numbers that do not fit a JavaScript number are decimal text, as in [`Stamp`].
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceLook {
    pub ino: String,
    pub mode: u32,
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
    use super::{
        judged, Expect, Observed, SourceLook, Stamp, StampKind, WriteError, COPY_MAX_BYTES,
        MAX_LINK_TARGET,
    };
    use crate::fs::confined::{names_in, open_dir, openat, traverse, SEARCH};
    use sha2::{Digest, Sha256};
    use std::ffi::{CStr, CString, OsStr};
    use std::fs::File;
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// What a failed step says: that this path may not be changed, or a fault that can pass (a full disk, too many open files).
    fn fault(error: &std::io::Error) -> WriteError {
        match error.raw_os_error() {
            Some(libc::EACCES | libc::EPERM) => WriteError::Denied,
            _ => WriteError::Io,
        }
    }

    /// What a folder on the way that cannot be opened says: it is a link, a file or closed to us (`Outside`), or a fault that can pass.
    pub(super) fn way_fault(error: &std::io::Error) -> WriteError {
        match error.raw_os_error() {
            Some(libc::ELOOP | libc::ENOTDIR | libc::EACCES | libc::EPERM) => WriteError::Outside,
            _ => WriteError::Io,
        }
    }

    /// Whether a failed sync of a folder means its names may be lost. Any other error is a file system that cannot sync a folder.
    pub(super) fn is_lost(error: &std::io::Error) -> bool {
        matches!(
            error.raw_os_error(),
            Some(libc::EIO | libc::ENOSPC | libc::EDQUOT)
        )
    }

    fn c_name(name: &str) -> Result<CString, WriteError> {
        CString::new(name).map_err(|_| WriteError::Path)
    }

    /// The root, then each folder of `segments` below it, none followed if it is a link. A missing folder is made when
    /// `create`; a missing one otherwise ends the walk with `Ok(None)`.
    fn parent(root: &Path, segments: &[&str], create: bool) -> Result<Option<OwnedFd>, WriteError> {
        parent_with(root, segments, create, &[], false)
    }

    /// Makes the names in an open folder last through a power cut, so that what is noted down after a change is never ahead of it. A file
    /// system that cannot do it for a folder is left as it is, and so is a folder that may be written but not read, which cannot be synced.
    fn sync_names(dir: &OwnedFd) -> Result<(), WriteError> {
        hook("sync_names");

        let dir = match openat(
            dir.as_raw_fd(),
            OsStr::new("."),
            libc::O_RDONLY | libc::O_DIRECTORY,
        ) {
            Ok(dir) => dir,
            Err(error) if fault(&error) == WriteError::Denied => return Ok(()),
            Err(_) => return Err(WriteError::Io),
        };

        match File::from(dir).sync_all() {
            Err(error) if is_lost(&error) => Err(WriteError::Io),
            _ => Ok(()),
        }
    }

    /// As [`parent`]; a folder this call makes below the root gets `modes[index]` (its source's bits) when there is one, the owner's
    /// bits always on so that what goes into it can be written. One that exists is left as it is. With `sync`, a new one lasts through a power cut.
    fn parent_with(
        root: &Path,
        segments: &[&str],
        create: bool,
        modes: &[u32],
        sync: bool,
    ) -> Result<Option<OwnedFd>, WriteError> {
        let roots = [root.to_path_buf()];
        let mut dir = open_dir(&roots, root, false).map_err(|_| WriteError::Outside)?;

        for (index, segment) in segments.iter().enumerate() {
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
                    let ours = made == 0;

                    if !ours {
                        let error = std::io::Error::last_os_error();

                        if error.raw_os_error() != Some(libc::EEXIST) {
                            return Err(fault(&error));
                        }
                    }

                    // Opened again, never taken as made: a link put there since is refused like any other.
                    let next = traverse(dir.as_raw_fd(), name, SEARCH)
                        .map_err(|error| way_fault(&error))?;

                    if ours && sync {
                        sync_names(&dir)?;
                    }

                    if let Some(bits) = modes.get(index).filter(|_| ours) {
                        // `next` may be a search-only handle (`O_PATH` on Linux), which `fchmod` refuses: `.` below it is the very folder it holds,
                        // so the bits are set through the handle and the name is never opened again.
                        // SAFETY: `next` is an open folder this call just made, and `.` is NUL-terminated.
                        let set = unsafe {
                            libc::fchmodat(
                                next.as_raw_fd(),
                                c".".as_ptr(),
                                ((bits | 0o700) & 0o777) as libc::mode_t,
                                0,
                            )
                        };

                        if set != 0 {
                            return Err(WriteError::Io);
                        }
                    }

                    next
                }
                Err(error) => return Err(way_fault(&error)),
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

    // `st_ino` is 32 bits wide on some systems; `st_mode` is 16 bits wide on macOS, 32 on Linux: the casts only widen on one of them.
    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    fn look_of(stat: &libc::stat) -> SourceLook {
        let nanos = i128::from(stat.st_mtime) * 1_000_000_000 + i128::from(stat.st_mtime_nsec);

        SourceLook {
            ino: (stat.st_ino as u64).to_string(),
            mode: u32::from(stat.st_mode & 0o777),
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

        let error = std::io::Error::last_os_error();

        if error.raw_os_error() == Some(libc::ENOENT) {
            Ok(None)
        } else {
            Err(fault(&error))
        }
    }

    const TEMP_PREFIX: &str = ".neore-restore-";

    /// A name of the exact shape of [`temp_name`], taken apart. Within a process a higher count was given out later.
    struct TempName {
        process: u32,
        count: u64,
        /// The same for what a replacement makes ready and what it moves aside, so that the two are known to belong together.
        nanos: u32,
    }

    impl TempName {
        fn read(name: &CStr) -> Option<TempName> {
            let mut parts = name.to_str().ok()?.strip_prefix(TEMP_PREFIX)?.split('-');
            let mut number = || {
                parts
                    .next()
                    .filter(|part| part.bytes().all(|byte| byte.is_ascii_digit()))
            };
            let (process, count, nanos) = (number()?, number()?, number()?);

            if parts.next().is_some() {
                return None;
            }

            Some(TempName {
                process: process.parse().ok()?,
                count: count.parse().ok()?,
                nanos: nanos.parse().ok()?,
            })
        }

        /// An earlier version took a new time for each of the two names; there the counts follow one another.
        fn is_ready_for(&self, aside: &TempName) -> bool {
            self.process == aside.process
                && self.count < aside.count
                && (self.nanos == aside.nanos || self.count + 1 == aside.count)
        }
    }

    fn temp_name() -> CString {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.subsec_nanos());

        temp_name_with(nanos)
    }

    fn temp_name_with(nanos: u32) -> CString {
        let count = COUNTER.fetch_add(1, Ordering::SeqCst);

        CString::new(format!(
            "{TEMP_PREFIX}{}-{count}-{nanos}",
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
            Some(code) => Err(fault(&std::io::Error::from_raw_os_error(code))),
            None => Err(WriteError::Io),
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

    /// Renames `from` to `to` in one step that refuses to replace (`EEXIST`). Not every system and file system has it.
    fn rename_new(dir: &OwnedFd, from: &CString, to: &CString) -> std::io::Result<()> {
        #[cfg(target_vendor = "apple")]
        // SAFETY: both names are NUL-terminated and `dir` is open.
        let done = unsafe {
            libc::renameatx_np(
                dir.as_raw_fd(),
                from.as_ptr(),
                dir.as_raw_fd(),
                to.as_ptr(),
                libc::RENAME_EXCL,
            )
        } == 0;
        #[cfg(any(target_os = "linux", target_os = "android"))]
        // By number: not every C library this is built against has the function.
        // SAFETY: both names are NUL-terminated and `dir` is open.
        let done = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                dir.as_raw_fd(),
                from.as_ptr(),
                dir.as_raw_fd(),
                to.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        } == 0;
        #[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
        let done = {
            let _ = (dir, from, to);

            return Err(std::io::Error::from_raw_os_error(libc::ENOTSUP));
        };

        if done {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }

    /// Whether this folder's file system has the rename of [`rename_new`].
    #[cfg(test)]
    pub(super) fn has_rename_new(root: &Path) -> bool {
        let dir = parent(root, &[], false).unwrap().unwrap();
        let (from, to) = (temp_name(), temp_name());

        File::create(root.join(from.to_str().unwrap())).unwrap();

        let has = rename_new(&dir, &from, &to).is_ok();
        let _ = unlink(&dir, if has { &to } else { &from }, 0);

        has
    }

    /// Makes `temp` the file called `name`, unless something is called that already: `Changed` then, and nothing was replaced, so a save
    /// that lands between the last look and this is never overwritten. One rename where the file system has it, so an app that stops here
    /// never leaves one file under two names; else a hard link, and `temp` is still there afterwards.
    fn link_new(dir: &OwnedFd, temp: &CString, name: &CString) -> Result<(), WriteError> {
        hook("before_link");

        match rename_new(dir, temp, name) {
            Ok(()) => return Ok(()),
            Err(error) if error.raw_os_error() == Some(libc::EEXIST) => {
                return Err(WriteError::Changed)
            }
            // Whatever keeps this rename from working, the link says for itself whether it can be done.
            Err(_) => {}
        }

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

        let error = std::io::Error::last_os_error();

        match error.raw_os_error() {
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
            _ => Err(fault(&error)),
        }
    }

    /// Puts a file moved aside back under its name. When another file took the name meanwhile it stays where the person put it, and the
    /// moved one is kept under its temporary name rather than lost. `Aside` when the name is still free: the file could not go back.
    fn put_back(dir: &OwnedFd, aside: &CString, name: &CString) -> Result<(), WriteError> {
        match link_new(dir, aside, name) {
            Ok(()) => {
                let _ = unlink(dir, aside, 0);

                Ok(())
            }
            Err(WriteError::Changed) => Ok(()),
            Err(_) => rename(dir, aside, name).map_err(|_| {
                hook("stranded");

                WriteError::Aside
            }),
        }
    }

    /// Looks again at a file that was moved aside. One that is not the captured one, or cannot be looked at, goes back under its name.
    fn check_aside(
        dir: &OwnedFd,
        aside: &CString,
        name: &CString,
        wanted: &Stamp,
    ) -> Result<(), WriteError> {
        let refusal = match leaf(dir, aside) {
            Ok(Some(stamp)) if stamp == *wanted => return Ok(()),
            Ok(_) => WriteError::Changed,
            Err(error) => error,
        };

        put_back(dir, aside, name)?;

        Err(refusal)
    }

    /// Makes `temp` the file called `name` while the file there is the one that was captured. The old file is moved aside first, so the
    /// identity that is checked is the identity of the file that is replaced, and anything saved after that lands under a free name and is
    /// kept: a check followed by a rename would let a save in between be overwritten. A file that is another one already is not moved at
    /// all: an app that stops while it is aside could not tell it again ([`put_back_cut_off`]). Whatever this answers, no file of the name is
    /// aside afterwards, but for `Aside`.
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
                hook("after_link");
                let _ = unlink(dir, temp, 0);

                Ok(())
            }
            Expect::Is(wanted) => {
                if leaf(dir, name)?.as_ref() != Some(wanted) {
                    return Err(WriteError::Changed);
                }

                hook("before_aside");

                let aside = TempName::read(temp)
                    .map_or_else(temp_name, |ready| temp_name_with(ready.nanos));

                move_aside(dir, name, &aside)?;
                hook("after_aside");
                check_aside(dir, &aside, name, wanted)?;

                match link_new(dir, temp, name) {
                    Ok(()) => {
                        hook("after_link");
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
                        put_back(dir, &aside, name)?;

                        Err(error)
                    }
                }
            }
        }
    }

    /// The end of a write: what was made ready goes when it was not put in place. It stays while the old file is aside, because it is the proof
    /// that the write was cut off ([`put_back_cut_off`]).
    fn settle(
        dir: &OwnedFd,
        temp: &CString,
        finish: Result<(), WriteError>,
        sync: bool,
    ) -> Result<(), WriteError> {
        match finish {
            Ok(()) if sync => sync_names(dir),
            Err(error) if error != WriteError::Aside => {
                let _ = unlink(dir, temp, 0);

                Err(error)
            }
            finish => finish,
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

    /// The bits a written file gets: the rule of a restore, or exactly these (a copy keeps the source's).
    pub enum ModeRule {
        Executable(bool),
        Exact(u32),
    }

    /// How a copy differs from a restore's write: the bits of the folders it makes, and no flush per file (a restore relies on its flush; a
    /// copy is read back by the caller and undone as a whole).
    pub struct CopyHow<'a> {
        pub folder_modes: &'a [u32],
        pub sync: bool,
    }

    pub fn write_file(
        root: &Path,
        rel: &str,
        bytes: &[u8],
        executable: bool,
        expect: &Expect,
    ) -> Result<(), WriteError> {
        write_with(
            root,
            rel,
            bytes,
            ModeRule::Executable(executable),
            &CopyHow {
                folder_modes: &[],
                sync: true,
            },
            expect,
        )
    }

    pub fn write_with(
        root: &Path,
        rel: &str,
        bytes: &[u8],
        rule: ModeRule,
        how: &CopyHow,
        expect: &Expect,
    ) -> Result<(), WriteError> {
        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;
        let dir =
            parent_with(root, folders, true, how.folder_modes, how.sync)?.ok_or(WriteError::Io)?;
        let name = c_name(last)?;
        let temp = temp_name();
        // What the file will be: a file that is replaced keeps its permission bits and changes only its execute bits (a private file
        // stays private); a new one is made under the process's umask, and an executable one is `0755`. An exact rule sets the bits.
        let mode = match rule {
            ModeRule::Executable(executable) => target_mode(leaf_mode(&dir, &name), executable),
            ModeRule::Exact(bits) => Some((bits & 0o777) as libc::mode_t),
        };
        let fd = openat(
            dir.as_raw_fd(),
            OsStr::from_bytes(temp.to_bytes()),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
        )
        .map_err(|error| fault(&error))?;
        // SAFETY: `fd` is an owned, open descriptor that `File` takes over.
        let mut file = unsafe { File::from_raw_fd(std::os::fd::IntoRawFd::into_raw_fd(fd)) };

        // Before the first byte: the temp file never holds the content under looser bits than the file it replaces.
        let written = set_mode(&file, mode)
            .and_then(|()| file.write_all(bytes))
            .and_then(|()| if how.sync { file.sync_all() } else { Ok(()) });

        drop(file);

        let finish = written
            .map_err(|_| WriteError::Io)
            .and_then(|()| install(&dir, &name, &temp, expect));

        settle(&dir, &temp, finish, how.sync)
    }

    pub fn write_link(
        root: &Path,
        rel: &str,
        target: &str,
        expect: &Expect,
    ) -> Result<(), WriteError> {
        write_link_with(root, rel, target, expect, &[], true)
    }

    pub fn write_link_with(
        root: &Path,
        rel: &str,
        target: &str,
        expect: &Expect,
        folder_modes: &[u32],
        sync: bool,
    ) -> Result<(), WriteError> {
        if target.is_empty() || target.len() > MAX_LINK_TARGET || target.contains('\0') {
            return Err(WriteError::Path);
        }

        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;
        let dir = parent_with(root, folders, true, folder_modes, sync)?.ok_or(WriteError::Io)?;
        let name = c_name(last)?;
        let temp = temp_name();
        let target = c_name(target)?;
        // SAFETY: both names are NUL-terminated and `dir` is open.
        let made = unsafe { libc::symlinkat(target.as_ptr(), dir.as_raw_fd(), temp.as_ptr()) };

        if made != 0 {
            return Err(fault(&std::io::Error::last_os_error()));
        }

        settle(&dir, &temp, install(&dir, &name, &temp, expect), sync)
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

        // Another thing than the one that was captured is a change, a folder too: only without an expectation is it a fault.
        if *expect == Expect::Any
            && found
                .as_ref()
                .is_some_and(|stamp| stamp.kind == StampKind::Dir)
        {
            return Err(WriteError::Io);
        }

        match expect {
            Expect::Any => match found {
                None => Ok(()),
                // Not synced: only the undoing of a move into a worktree removes without an expectation, file by file, and it notes nothing down.
                Some(_) => unlink(&dir, &name, 0).map_err(|_| WriteError::Io),
            },
            Expect::Absent => found.map_or(Ok(()), |_| Err(WriteError::Changed)),
            Expect::Is(wanted) => {
                if found.as_ref() != Some(wanted) {
                    return Err(WriteError::Changed);
                }

                hook("before_aside");

                // Moved aside, and looked at again: what is deleted is the file that was checked, never one saved in between.
                let aside = temp_name();

                move_aside(&dir, &name, &aside)?;
                hook("after_aside");
                check_aside(&dir, &aside, &name, wanted)?;
                unlink(&dir, &aside, 0).map_err(|_| WriteError::Aside)?;
                sync_names(&dir)
            }
        }
    }

    /// The number of the device an open folder is on, as a [`Stamp`] writes it.
    // `st_dev` is 32 bits wide on macOS, 64 on Linux.
    #[allow(clippy::unnecessary_cast)]
    fn device_of(dir: &OwnedFd) -> Result<String, WriteError> {
        // SAFETY: an all-zero `stat` is a valid out-parameter for `fstat`.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };

        // SAFETY: `dir` is open and `stat` is a valid out-parameter.
        if unsafe { libc::fstat(dir.as_raw_fd(), &mut stat) } != 0 {
            return Err(WriteError::Io);
        }

        Ok((stat.st_dev as u64).to_string())
    }

    pub fn put_back_cut_off(
        root: &Path,
        rel: &str,
        wanted: &Stamp,
        is_replaced: bool,
    ) -> Result<bool, WriteError> {
        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;
        let Some(dir) = parent(root, folders, false)? else {
            return Ok(false);
        };
        let name = c_name(last)?;

        if leaf(&dir, &name)?.is_some() || !matches!(wanted.kind, StampKind::File | StampKind::Link)
        {
            return Ok(false);
        }

        let mut names = Vec::new();

        names_in(&dir, |entry| {
            if let Some(parts) = TempName::read(entry) {
                names.push((parts, entry.to_owned()));
            }

            true
        })
        .map_err(|error| fault(&error))?;

        // The number of a device can be another one after a restart or a new mount: what counts is that the file is on its folder's.
        let device = device_of(&dir)?;
        let mut asides = Vec::new();
        let mut others = Vec::new();

        for (parts, temp) in names {
            match leaf(&dir, &temp)? {
                Some(stamp)
                    if stamp.ino == wanted.ino
                        && stamp.kind == wanted.kind
                        && (stamp.dev == device || stamp.dev == wanted.dev) =>
                {
                    asides.push((parts, temp, stamp));
                }
                Some(_) => others.push(parts),
                None => {}
            }
        }

        if asides.is_empty() {
            return Ok(false);
        }

        // What a replacement makes ready is there until it is put in place. Without it the new file was, and is gone since: not a cut-off step.
        let is_cut_off =
            |aside: &TempName| !is_replaced || others.iter().any(|other| other.is_ready_for(aside));

        if !asides.iter().any(|(parts, _, _)| is_cut_off(parts)) {
            return Err(WriteError::Changed);
        }

        // Names of one file, whichever goes back. One that is no longer as it was captured holds newer text: it goes back as well, and is told.
        let is_changed = asides
            .iter()
            .any(|(_, _, stamp)| stamp.size != wanted.size || stamp.mtime_ns != wanted.mtime_ns);

        // Only what the write had made ready says that a changed file is the one that was replaced. For a removal there is nothing but the
        // number, and that can be given out again once a file is deleted.
        if is_changed && !is_replaced {
            return Err(WriteError::Changed);
        }

        match link_new(&dir, &asides[0].1, &name) {
            Ok(()) => {
                // The file keeps one name: with two it reads as hard-linked, which a capture skips.
                for (_, aside, _) in &asides {
                    let _ = unlink(&dir, aside, 0);
                }

                sync_names(&dir)?;

                if is_changed {
                    Err(WriteError::Changed)
                } else {
                    Ok(true)
                }
            }
            // A file took the name meanwhile: it stays, and so does the one aside.
            Err(WriteError::Changed) => Ok(false),
            Err(WriteError::Denied) => Err(WriteError::AsideDenied),
            Err(error) => Err(error),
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

    /// What the name is and, for a file or a link, its bytes (a link's target text): read through the opened parent without following the
    /// leaf, and judged on the OPEN handle (a regular file, its own link count), not on the look before it.
    // `st_mode` is 16 bits wide on macOS, 32 on Linux: the conversion is a widening on one and a no-op on the other.
    #[allow(clippy::useless_conversion)]
    fn read_leaf(
        dir: &OwnedFd,
        name: &CString,
    ) -> Result<Option<(Observed, Vec<u8>, SourceLook)>, WriteError> {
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

        if found != 0 {
            return match std::io::Error::last_os_error().raw_os_error() {
                Some(libc::ENOENT) => Ok(None),
                _ => Err(WriteError::Io),
            };
        }

        let digest = |bytes: &[u8]| -> String {
            Sha256::digest(bytes)
                .iter()
                .fold(String::with_capacity(64), |mut text, byte| {
                    text.push_str(&format!("{byte:02x}"));
                    text
                })
        };

        match stat.st_mode & libc::S_IFMT {
            libc::S_IFREG => {
                let fd = openat(
                    dir.as_raw_fd(),
                    OsStr::from_bytes(name.to_bytes()),
                    libc::O_RDONLY | libc::O_NONBLOCK,
                )
                .map_err(|error| match error.raw_os_error() {
                    Some(libc::ENOENT | libc::ELOOP) => WriteError::Changed,
                    _ => WriteError::Io,
                })?;
                // SAFETY: `fd` is an owned, open descriptor that `File` takes over.
                let mut file =
                    unsafe { File::from_raw_fd(std::os::fd::IntoRawFd::into_raw_fd(fd)) };
                // SAFETY: an all-zero `stat` is a valid out-parameter for `fstat`.
                let mut opened: libc::stat = unsafe { std::mem::zeroed() };

                // SAFETY: `file` is open and `opened` is a valid out-parameter.
                if unsafe { libc::fstat(file.as_raw_fd(), &mut opened) } != 0 {
                    return Err(WriteError::Io);
                }

                if opened.st_mode & libc::S_IFMT != libc::S_IFREG {
                    return Err(WriteError::Changed);
                }

                if opened.st_size.max(0) as u64 > COPY_MAX_BYTES {
                    return Err(WriteError::TooLarge);
                }

                let mut bytes = Vec::new();

                std::io::Read::take(&mut file, COPY_MAX_BYTES + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| WriteError::Io)?;

                if bytes.len() as u64 > COPY_MAX_BYTES {
                    return Err(WriteError::TooLarge);
                }

                Ok(Some((
                    Observed {
                        hard_linked: opened.st_nlink > 1,
                        kind: StampKind::File,
                        mode: u32::from(opened.st_mode & 0o777),
                        sha256: digest(&bytes),
                        size: bytes.len() as u64,
                    },
                    bytes,
                    look_of(&opened),
                )))
            }
            libc::S_IFLNK => {
                let mut buffer = vec![0_u8; MAX_LINK_TARGET + 1];
                // SAFETY: `dir` is open, `name` is NUL-terminated and `buffer` holds the length given.
                let length = unsafe {
                    libc::readlinkat(
                        dir.as_raw_fd(),
                        name.as_ptr(),
                        buffer.as_mut_ptr().cast(),
                        buffer.len(),
                    )
                };

                if length < 0 || length as usize > MAX_LINK_TARGET {
                    return Err(WriteError::Io);
                }

                buffer.truncate(length as usize);

                // The target was read by name: the look before it is this link's only while the same link is still there.
                // SAFETY: an all-zero `stat` is a valid out-parameter for `fstatat`.
                let mut after: libc::stat = unsafe { std::mem::zeroed() };
                // SAFETY: `dir` is open, `name` is NUL-terminated, `after` is a valid out-parameter.
                let found = unsafe {
                    libc::fstatat(
                        dir.as_raw_fd(),
                        name.as_ptr(),
                        &mut after,
                        libc::AT_SYMLINK_NOFOLLOW,
                    )
                };

                if found != 0
                    || look_of(&after) != look_of(&stat)
                    || (after.st_ctime, after.st_ctime_nsec) != (stat.st_ctime, stat.st_ctime_nsec)
                {
                    return Err(WriteError::Changed);
                }

                Ok(Some((
                    Observed {
                        hard_linked: false,
                        kind: StampKind::Link,
                        mode: 0o777,
                        sha256: digest(&buffer),
                        size: buffer.len() as u64,
                    },
                    buffer,
                    look_of(&stat),
                )))
            }
            other => Ok(Some((
                Observed {
                    hard_linked: false,
                    kind: if other == libc::S_IFDIR {
                        StampKind::Dir
                    } else {
                        StampKind::Other
                    },
                    mode: u32::from(stat.st_mode & 0o777),
                    sha256: String::new(),
                    size: 0,
                },
                Vec::new(),
                look_of(&stat),
            ))),
        }
    }

    pub fn observe(root: &Path, rel: &str) -> Result<Option<Observed>, WriteError> {
        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;

        match parent(root, folders, false)? {
            None => Ok(None),
            Some(dir) => Ok(read_leaf(&dir, &c_name(last)?)?.map(|(seen, _, _)| seen)),
        }
    }

    /// Copies the file or link at `rel` under `from` to the same name under `to`, in one call: the source is opened without following a link
    /// at any component, and what is written is what that handle gave, with its permission bits; the destination is written like any restore
    /// (each component opened `O_NOFOLLOW`, the file made beside the name and renamed over it). What was read is returned.
    pub fn copy(
        from: &Path,
        to: &Path,
        rel: &str,
        expect: Option<&SourceLook>,
    ) -> Result<Observed, WriteError> {
        let segments = judged(rel)?;
        let (last, folders) = segments.split_last().ok_or(WriteError::Path)?;
        // The source's folders one by one: each is opened without following a link, and its bits are what the copy's folders get.
        let mut folder_modes = Vec::with_capacity(folders.len());
        let mut dir = parent(from, &[], false)?.ok_or(WriteError::Changed)?;

        for end in 1..=folders.len() {
            dir = parent(from, &folders[..end], false)?.ok_or(WriteError::Changed)?;
            folder_modes.push(folder_bits(&dir)?);
        }

        let (seen, bytes, look) = read_leaf(&dir, &c_name(last)?)?.ok_or(WriteError::Changed)?;

        // The file the plan listed, and no other: judged on the handle that was opened, before a byte is written.
        if expect.is_some_and(|wanted| *wanted != look) {
            return Err(WriteError::Changed);
        }

        match seen.kind {
            StampKind::File if !seen.hard_linked => {
                let how = CopyHow {
                    folder_modes: &folder_modes,
                    sync: false,
                };

                write_with(
                    to,
                    rel,
                    &bytes,
                    ModeRule::Exact(seen.mode),
                    &how,
                    &Expect::Any,
                )?;
            }
            StampKind::Link => {
                let target = String::from_utf8(bytes).map_err(|_| WriteError::Path)?;

                write_link_with(to, rel, &target, &Expect::Any, &folder_modes, false)?;
            }
            _ => return Err(WriteError::Changed),
        }

        Ok(seen)
    }

    /// The permission bits of an open folder.
    // `st_mode` is 16 bits wide on macOS, 32 on Linux: the conversion is a widening on one and a no-op on the other.
    #[allow(clippy::useless_conversion)]
    fn folder_bits(dir: &OwnedFd) -> Result<u32, WriteError> {
        // SAFETY: an all-zero `stat` is a valid out-parameter for `fstat`.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };

        // SAFETY: `dir` is open and `stat` is a valid out-parameter.
        if unsafe { libc::fstat(dir.as_raw_fd(), &mut stat) } != 0 {
            return Err(WriteError::Io);
        }

        Ok(u32::from(stat.st_mode & 0o777))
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

/// What `rel` is under `root`, with the digest of its bytes (a link's target text): never followed, one name per file is reported not refused.
pub fn observe(root: &Path, rel: &str) -> Result<Option<Observed>, WriteError> {
    #[cfg(unix)]
    return unix::observe(root, rel);
    #[cfg(not(unix))]
    {
        let _ = (root, rel);
        Err(WriteError::Unsupported)
    }
}

/// Copies one file or link, byte for byte and with its permission bits, from the same relative path under `from` to `to`; no link is followed
/// at any component of either (a hard-linked source is refused as `changed`), and, when `expect` is given, only while the source that was opened
/// looks as the plan saw it (`changed` otherwise, before anything is written). Returns what was read from the source.
pub fn copy(
    from: &Path,
    to: &Path,
    rel: &str,
    expect: Option<&SourceLook>,
) -> Result<Observed, WriteError> {
    #[cfg(unix)]
    return unix::copy(from, to, rel, expect);
    #[cfg(not(unix))]
    {
        let _ = (from, to, rel, expect);
        Err(WriteError::Unsupported)
    }
}

/// Undoes the first step of a [`write_file`], [`write_link`] or [`remove`] the app stopped in: the file or link that went aside goes back
/// under its name. Only while nothing has the name, and only a file beside it under a name of this writer's shape that is, by its identity on
/// its folder's device, the captured one. A link is moved itself, never followed. Returns whether it was put back.
///
/// `Changed` when the caller must leave the file as it is now. For a replacement (`is_replaced`) that was written to since it went aside, it is
/// back, with that newer text. Nothing is touched when the new file had been put in place and is gone since, or when a file that was to be
/// removed is not as it was captured. Any other leftover stays as it is. Every other error says nothing about the file: it may still be there.
pub fn put_back_cut_off(
    root: &Path,
    rel: &str,
    wanted: &Stamp,
    is_replaced: bool,
) -> Result<bool, WriteError> {
    #[cfg(unix)]
    return unix::put_back_cut_off(root, rel, wanted, is_replaced);
    #[cfg(not(unix))]
    {
        let _ = (root, rel, wanted, is_replaced);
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
