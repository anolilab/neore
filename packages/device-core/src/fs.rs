//! Local files, confined to the folders the user allowed.
//!
//! Every path is resolved against the CANONICAL roots: symlinks are followed
//! before the check, so neither `..` nor a symlink inside a root can reach
//! outside it. A path that does not exist yet (a write) is checked through its
//! canonical parent plus a plain file name.
//!
//! Resolving happens when a call is PLANNED, before the person is asked, so the
//! path can change while the prompt is open. The operations therefore re-confine
//! at USE time: on Unix every component below the shared root is opened with
//! `O_NOFOLLOW` (see `confined`), so a symlink swapped in since planning fails
//! instead of being followed. Windows opens the target first and then checks
//! the real path of the open handle against the roots.

use std::collections::BinaryHeap;
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

use crate::media::{self, Kind};

pub mod batch;
pub mod git_store;
mod replace;
pub mod writer;

pub use replace::{expectation, Expected, Fingerprint, CHANGED};

/// Largest file `fs_read` opens and `fs_write` writes.
pub const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// Directory entries `fs_list` returns.
pub const MAX_LIST_ENTRIES: usize = 1000;
/// Entries one page of [`list_page`] returns at most.
pub const MAX_PAGE_ENTRIES: usize = 2000;
/// Entries of one folder [`list_page`] reads before it says the folder was cut.
const MAX_FOLDER_ENTRIES: usize = 1_000_000;

/// The roots that still exist, canonicalised. Missing folders are skipped.
pub fn canonical_roots(roots: &[String]) -> Vec<PathBuf> {
    roots
        .iter()
        .filter_map(|root| fs::canonicalize(root).ok())
        .filter(|root| root.is_dir())
        .collect()
}

fn within_roots(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| path.starts_with(root))
}

/// A path from the model: absolute, or relative to the first root.
fn candidate(raw: &str, roots: &[PathBuf]) -> Result<PathBuf, String> {
    let raw = raw.trim();
    let root = roots
        .first()
        .ok_or("no folders are shared with the agent")?;

    if raw.is_empty() || raw == "." {
        return Ok(root.clone());
    }

    if raw.contains('\0') {
        return Err("invalid path".into());
    }

    let path = Path::new(raw);

    Ok(if path.is_absolute() {
        path.to_path_buf()
    } else {
        root.join(path)
    })
}

/// An EXISTING path inside a root.
pub fn resolve_existing(raw: &str, roots: &[PathBuf]) -> Result<PathBuf, String> {
    let resolved =
        fs::canonicalize(candidate(raw, roots)?).map_err(|_| format!("{raw}: not found"))?;

    if !within_roots(&resolved, roots) {
        return Err(format!("{raw}: outside the shared folders"));
    }

    Ok(resolved)
}

/// A path to WRITE: its parent must exist inside a root, its name must be a
/// plain file name, and if it already exists it must itself resolve inside.
pub fn resolve_for_write(raw: &str, roots: &[PathBuf]) -> Result<PathBuf, String> {
    let path = candidate(raw, roots)?;
    let name = match path.components().next_back() {
        Some(Component::Normal(name)) => name.to_owned(),
        _ => return Err(format!("{raw}: not a file name")),
    };
    let parent = path
        .parent()
        .ok_or_else(|| format!("{raw}: no parent folder"))?;
    let parent =
        fs::canonicalize(parent).map_err(|_| format!("{raw}: the folder does not exist"))?;

    if !within_roots(&parent, roots) {
        return Err(format!("{raw}: outside the shared folders"));
    }

    let target = parent.join(name);

    if fs::symlink_metadata(&target).is_ok() {
        let real = fs::canonicalize(&target).map_err(|_| format!("{raw}: cannot resolve"))?;

        if !within_roots(&real, roots) {
            return Err(format!("{raw}: outside the shared folders"));
        }

        if real.is_dir() {
            return Err(format!("{raw}: is a folder"));
        }

        // A link inside the roots is written through: the plan (and so the prompt) carries the file it points to,
        // like `resolve_existing` does for reads. The use-time walk follows no links, so it could not open the link.
        return Ok(real);
    }

    Ok(target)
}

/// Whether a reparse tag names another place (symlink, junction): bit 29 of the tag. Other tags (cloud placeholders,
/// deduplicated files, ...) are ordinary files and folders whose content a filter driver supplies.
#[cfg(any(windows, test))]
fn is_name_surrogate(tag: u32) -> bool {
    tag & 0x2000_0000 != 0
}

/// How a file is opened by [`confined::open_file`].
#[derive(Clone, Copy)]
enum Open {
    Read,
    /// [`Open::Read`] of a file another program goes on using: on Windows it may rename or delete it meanwhile.
    #[cfg_attr(not(feature = "keychain"), allow(dead_code))]
    Shared,
    /// Fails if the name exists.
    Create,
    /// An existing file to read and write, left as it is: how [`replace`] opens what it replaces. A file that may only be
    /// written is opened for that. Never creates.
    Change,
    /// An existing file opened for writing and not changed: the way to learn that a write would be allowed. Never creates.
    Probe,
}

/// What a caller may add to a write; the default is the chat-side tools' behaviour, unchanged.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WriteRules {
    /// Paths inside the roots that are never written ([`crate::protect::Protect::refuses`], whose lists the macOS
    /// profile is built from). Judged on the canonical path.
    pub protect: Option<crate::protect::Protect>,
    /// Refuse a write to a file with more than one hard link: it could be another name for a protected file. Read from
    /// the open file on Unix (`st_nlink`) and on Windows (`nNumberOfLinks`); where it cannot be read the write is refused.
    pub refuse_hard_links: bool,
}

/// Whether the file has another name, a hard link: `None` where this operating system cannot say (not Unix). Each
/// caller decides what it makes of that: a refusing one treats `None` as a refusal.
pub(crate) fn hard_linked(metadata: &fs::Metadata) -> Option<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        Some(metadata.nlink() > 1)
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;

        None
    }
}

/// Whether the open file has another name, a hard link, read from the open handle (so a link added since the path was
/// resolved is seen): the count of names on Unix (`st_nlink`) and on Windows (`nNumberOfLinks`). An error where it cannot be
/// read; a caller that refuses a hard link treats that as one.
pub(crate) fn file_has_other_names(file: &fs::File) -> io::Result<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        Ok(file.metadata()?.nlink() > 1)
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };

        // SAFETY: an all-zero value is a valid out-parameter.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };

        // SAFETY: the handle is open and `info` is the structure the call fills in.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }

        Ok(info.nNumberOfLinks > 1)
    }
}

/// `(name, kind, size)` per entry, and whether the listing was cut.
type Listing = (Vec<(String, &'static str, u64)>, bool);

/// A page of `(name, kind, size)`, the cursor of the next page, and whether the folder was cut short.
type PageListing = (Vec<(String, &'static str, u64)>, Option<String>, bool);

/// One page of a folder in name order: its entries, whether more follow, and whether the folder was cut short.
struct Page {
    cut: bool,
    entries: Vec<(String, &'static str, u64)>,
    more: bool,
}

fn outside_roots() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "outside the shared folders",
    )
}

#[cfg(unix)]
mod confined {
    use super::{outside_roots, Listing, Open, Page};
    use std::collections::BinaryHeap;
    use std::ffi::{CString, OsStr};
    use std::fs::File;
    use std::io;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Component, Path, PathBuf};

    /// The thread's `errno`, which `readdir` leaves alone at the end of a folder and sets on an error.
    pub(crate) fn errno() -> *mut libc::c_int {
        // SAFETY: each of these returns the address of the calling thread's `errno`.
        #[cfg(any(target_os = "linux", target_os = "android", target_os = "emscripten"))]
        unsafe {
            libc::__errno_location()
        }
        #[cfg(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "freebsd",
            target_os = "dragonfly"
        ))]
        unsafe {
            libc::__error()
        }
        #[cfg(any(target_os = "netbsd", target_os = "openbsd"))]
        unsafe {
            libc::__errno()
        }
    }

    pub(super) fn openat(
        dir: libc::c_int,
        name: &OsStr,
        flags: libc::c_int,
    ) -> io::Result<OwnedFd> {
        let name = CString::new(name.as_bytes())
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        // SAFETY: `name` is a NUL-terminated string that outlives the call; the fd is owned from here on.
        let fd = unsafe {
            libc::openat(
                dir,
                name.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o666 as libc::c_uint,
            )
        };

        if fd < 0 {
            return Err(io::Error::last_os_error());
        }

        // SAFETY: `fd` was just returned by `openat` and nothing else owns it.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    /// How a component that is only passed through is opened: search permission is enough to traverse a folder, so a
    /// shared folder under a `0711` parent still works. Linux has `O_PATH`, macOS `O_SEARCH`; elsewhere a plain read.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    pub(super) const SEARCH: libc::c_int = libc::O_PATH | libc::O_DIRECTORY;
    #[cfg(target_vendor = "apple")]
    pub(super) const SEARCH: libc::c_int = libc::O_SEARCH;
    #[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
    pub(super) const SEARCH: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY;

    pub(super) fn traverse(
        dir: libc::c_int,
        name: &OsStr,
        flags: libc::c_int,
    ) -> io::Result<OwnedFd> {
        openat(dir, name, flags).or_else(|error| {
            // An older kernel that does not know the search-only flag: a plain read still follows no link.
            if flags == SEARCH && error.raw_os_error() == Some(libc::EINVAL) {
                openat(dir, name, libc::O_RDONLY | libc::O_DIRECTORY)
            } else {
                Err(error)
            }
        })
    }

    /// Opens `path` (canonical, inside one of `roots`) by walking down from `/` one component at a time, never
    /// following a symlink: `O_NOFOLLOW` only guards the last component of a path, so the root's own ancestors are
    /// walked the same way. One swapped for a link since the path was resolved fails with `ELOOP`.
    ///
    /// Every component is opened search-only except the last when `readable` (a folder to list), which needs read.
    pub fn open_dir(roots: &[PathBuf], path: &Path, readable: bool) -> io::Result<OwnedFd> {
        if !roots.iter().any(|root| path.starts_with(root)) {
            return Err(outside_roots());
        }

        let mut names = Vec::new();

        for component in path.components() {
            match component {
                Component::RootDir | Component::CurDir => {}
                Component::Normal(name) => names.push(name),
                _ => return Err(outside_roots()),
            }
        }

        let mut dir = traverse(libc::AT_FDCWD, OsStr::new("/"), SEARCH)?;

        for (index, name) in names.iter().enumerate() {
            let flags = if readable && index + 1 == names.len() {
                libc::O_RDONLY | libc::O_DIRECTORY
            } else {
                SEARCH
            };

            dir = traverse(dir.as_raw_fd(), name, flags)?;
        }

        Ok(dir)
    }

    pub fn open_file(roots: &[PathBuf], path: &Path, how: Open) -> io::Result<File> {
        let (parent, name) = path
            .parent()
            .zip(path.file_name())
            .ok_or_else(outside_roots)?;
        let dir = open_dir(roots, parent, false)?;
        let flags = match how {
            // Non-blocking so a FIFO swapped in cannot hang the open.
            Open::Read | Open::Shared => libc::O_RDONLY | libc::O_NONBLOCK,
            Open::Create => libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
            Open::Change => libc::O_RDWR | libc::O_NONBLOCK,
            Open::Probe => libc::O_WRONLY,
        };

        openat(dir.as_raw_fd(), name, flags)
            .or_else(|error| {
                if matches!(how, Open::Change) && error.kind() == io::ErrorKind::PermissionDenied {
                    openat(dir.as_raw_fd(), name, libc::O_WRONLY | libc::O_NONBLOCK)
                } else {
                    Err(error)
                }
            })
            .map(File::from)
    }

    /// Removes the regular file `path` through the confined walk to its folder: a folder swapped for a link since the path
    /// was resolved fails the walk, so a name in another folder is never removed.
    pub fn remove_file(roots: &[PathBuf], path: &Path) -> io::Result<()> {
        let (parent, name) = path
            .parent()
            .zip(path.file_name())
            .ok_or_else(outside_roots)?;
        let dir = open_dir(roots, parent, false)?;
        let name = CString::new(name.as_bytes())
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        // SAFETY: an all-zero `stat` is a valid out-parameter; `fstatat` fills it.
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };

        // SAFETY: `dir` is open and `name` is NUL-terminated.
        if unsafe {
            libc::fstatat(
                dir.as_raw_fd(),
                name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }

        if stat.st_mode & libc::S_IFMT != libc::S_IFREG {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "is no longer a plain file",
            ));
        }

        // SAFETY: as above.
        if unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) } != 0 {
            return Err(io::Error::last_os_error());
        }

        Ok(())
    }

    /// A folder opened by [`open_dir`] and read through that descriptor.
    struct Stream {
        fd: libc::c_int,
        stream: *mut libc::DIR,
    }

    impl Stream {
        fn open(roots: &[PathBuf], path: &Path) -> io::Result<Stream> {
            Stream::of(open_dir(roots, path, true)?)
        }

        fn of(dir: OwnedFd) -> io::Result<Stream> {
            let fd = dir.as_raw_fd();
            // SAFETY: `fdopendir` takes over `fd`, so the owner is forgotten and `closedir` (in `Drop`) closes it.
            let stream = unsafe { libc::fdopendir(fd) };

            if stream.is_null() {
                return Err(io::Error::last_os_error());
            }

            std::mem::forget(dir);

            Ok(Stream { fd, stream })
        }

        /// Calls `visit` with each name but `.` and `..` until it answers `false`. A read that fails partway is an
        /// error, not the end of the folder: a short listing would pass for a complete one.
        fn names(&mut self, mut visit: impl FnMut(&std::ffi::CStr) -> bool) -> io::Result<()> {
            loop {
                // SAFETY: `errno` is the calling thread's own; `stream` is a live DIR* until `closedir`, and the
                // entry is only read before the next call.
                let entry = unsafe {
                    *errno() = 0;

                    libc::readdir(self.stream)
                };

                if entry.is_null() {
                    // The end of the folder leaves `errno` alone; a failed read sets it.
                    let error = io::Error::last_os_error();

                    return match error.raw_os_error() {
                        Some(0) | None => Ok(()),
                        Some(_) => Err(error),
                    };
                }

                // SAFETY: `d_name` is a NUL-terminated string inside the entry returned above.
                let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) };

                if !matches!(name.to_bytes(), b"." | b"..") && !visit(name) {
                    return Ok(());
                }
            }
        }

        /// What an entry is and its size, without following it.
        fn kind(fd: libc::c_int, name: &std::ffi::CStr) -> (&'static str, u64) {
            // SAFETY: an all-zero `stat` is a valid out-parameter; `fstatat` fills it.
            let mut stat: libc::stat = unsafe { std::mem::zeroed() };
            // SAFETY: `fd` is still open (owned by `stream`) and `name` is NUL-terminated.
            let found =
                unsafe { libc::fstatat(fd, name.as_ptr(), &mut stat, libc::AT_SYMLINK_NOFOLLOW) }
                    == 0;

            match (found, stat.st_mode & libc::S_IFMT) {
                (false, _) => ("unknown", 0),
                (true, libc::S_IFLNK) => ("symlink", stat.st_size as u64),
                (true, libc::S_IFDIR) => ("dir", stat.st_size as u64),
                (true, libc::S_IFREG) => ("file", stat.st_size as u64),
                (true, _) => ("other", 0),
            }
        }
    }

    impl Drop for Stream {
        fn drop(&mut self) {
            // SAFETY: `stream` came from `fdopendir` and is closed exactly once.
            unsafe { libc::closedir(self.stream) };
        }
    }

    /// Calls `visit` with each name in an open folder, which may be a search-only handle: `.` below it is the very folder it holds.
    pub(super) fn names_in(
        dir: &OwnedFd,
        visit: impl FnMut(&std::ffi::CStr) -> bool,
    ) -> io::Result<()> {
        let dir = openat(
            dir.as_raw_fd(),
            OsStr::new("."),
            libc::O_RDONLY | libc::O_DIRECTORY,
        )?;

        Stream::of(dir)?.names(visit)
    }

    /// `(name, kind, size)` of up to `max` entries of a directory, read through the descriptor that
    /// `open_dir` confined. The `bool` says whether there were more.
    pub fn entries(roots: &[PathBuf], path: &Path, max: usize) -> io::Result<Listing> {
        let mut stream = Stream::open(roots, path)?;
        let fd = stream.fd;
        let mut listed = Vec::new();
        let mut truncated = false;

        stream.names(|name| {
            if listed.len() >= max {
                truncated = true;

                return false;
            }

            let (kind, size) = Stream::kind(fd, name);

            listed.push((name.to_string_lossy().into_owned(), kind, size));

            true
        })?;

        Ok((listed, truncated))
    }

    /// The `limit` smallest names greater than `after`, with their kinds, and whether more follow. Every name is
    /// read but only `limit + 1` are kept, and only those are looked at with `fstatat`, so a page costs one pass
    /// over the folder's names and memory for one page, however large the folder is. At most `scan` names are
    /// read; `cut` says the folder had more.
    pub fn page(
        roots: &[PathBuf],
        path: &Path,
        after: Option<&str>,
        limit: usize,
        scan: usize,
    ) -> io::Result<Page> {
        let mut stream = Stream::open(roots, path)?;
        // Largest on top, so the one to give up is always at hand. Compared as text, like the sorted listing.
        let mut kept: BinaryHeap<(String, Vec<u8>)> = BinaryHeap::new();
        let (mut scanned, mut cut) = (0usize, false);

        stream.names(|name| {
            if scanned >= scan {
                cut = true;

                return false;
            }

            scanned += 1;

            let text = String::from_utf8_lossy(name.to_bytes());

            if after.is_some_and(|after| text.as_ref() <= after) {
                return true;
            }

            if kept.len() <= limit {
                kept.push((text.into_owned(), name.to_bytes().to_vec()));
            } else if kept
                .peek()
                .is_some_and(|largest| text.as_ref() < largest.0.as_str())
            {
                kept.pop();
                kept.push((text.into_owned(), name.to_bytes().to_vec()));
            }

            true
        })?;

        let fd = stream.fd;
        let mut names = kept.into_sorted_vec();
        let more = names.len() > limit;

        names.truncate(limit);

        let entries = names
            .into_iter()
            .map(|(text, raw)| {
                let (kind, size) = std::ffi::CString::new(raw)
                    .map_or(("unknown", 0), |raw| Stream::kind(fd, &raw));

                (text, kind, size)
            })
            .collect();

        Ok(Page { cut, entries, more })
    }
}

/// Windows has no `openat`, so the check is bound to the HANDLE instead: the target is opened first (reparse points
/// opened as themselves, never followed, and without sharing delete/rename so the folders above it cannot be moved
/// while it is open), then `GetFinalPathNameByHandleW` names what was really opened and it must lie inside a root.
/// A parent swapped for a link after planning therefore resolves outside and is refused. A write that creates a new
/// file can still create it at a swapped-in place before the check; the file is then removed again.
#[cfg(windows)]
mod confined {
    use super::{outside_roots, within_roots, Listing, Open, Page};
    use std::collections::BinaryHeap;
    use std::ffi::OsString;
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use std::path::{Path, PathBuf};

    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        FileAttributeTagInfo, FileDispositionInfo, FileIdBothDirectoryInfo,
        FileIdBothDirectoryRestartInfo, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
        ReOpenFile, SetFileInformationByHandle, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_DISPOSITION_INFO,
        FILE_ID_BOTH_DIR_INFO,
    };

    const DELETE: u32 = 0x0001_0000;
    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const FILE_SHARE_READ: u32 = 0x1;
    const FILE_SHARE_WRITE: u32 = 0x2;
    const FILE_SHARE_DELETE: u32 = 0x4;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

    /// The real path of an open handle (`\\?\C:\...`, the same form `canonicalize` gives the roots).
    pub(crate) fn final_path(file: &File) -> io::Result<PathBuf> {
        let mut buffer = vec![0u16; 1024];

        loop {
            // SAFETY: the handle is open for the duration of the call and the buffer length is passed with it.
            let length = unsafe {
                GetFinalPathNameByHandleW(
                    file.as_raw_handle(),
                    buffer.as_mut_ptr(),
                    buffer.len() as u32,
                    0,
                )
            } as usize;

            if length == 0 {
                return Err(io::Error::last_os_error());
            }

            if length < buffer.len() {
                return Ok(PathBuf::from(OsString::from_wide(&buffer[..length])));
            }

            buffer.resize(length + 1, 0);
        }
    }

    /// The real path of `file` if it is inside a root and not itself a link.
    fn confirm(file: &File, roots: &[PathBuf]) -> io::Result<PathBuf> {
        let real = final_path(file)?;

        if !within_roots(&real, roots) || reparse_tag(file)?.is_some_and(super::is_name_surrogate) {
            return Err(outside_roots());
        }

        Ok(real)
    }

    /// The reparse tag of an open handle, if it has one.
    fn reparse_tag(file: &File) -> io::Result<Option<u32>> {
        let mut info = FILE_ATTRIBUTE_TAG_INFO {
            FileAttributes: 0,
            ReparseTag: 0,
        };

        // SAFETY: the handle is open and `info` is a `FILE_ATTRIBUTE_TAG_INFO` of the size passed.
        let read = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileAttributeTagInfo,
                std::ptr::from_mut(&mut info).cast(),
                std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
            )
        };

        if read == 0 {
            return Err(io::Error::last_os_error());
        }

        Ok((info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0).then_some(info.ReparseTag))
    }

    /// Reopens the file object `file` is open on, this time letting a filter driver process its reparse point.
    fn reopen(file: &File, access: u32, flags: u32) -> io::Result<File> {
        // SAFETY: the handle is open; the result is checked before use and owned by the `File` made from it.
        let reopened = unsafe {
            ReOpenFile(
                file.as_raw_handle(),
                access,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                flags,
            )
        };

        if reopened == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }

        // SAFETY: `reopened` is a valid handle nothing else owns.
        Ok(unsafe { File::from_raw_handle(reopened) })
    }

    /// `file` was opened as itself (`FILE_FLAG_OPEN_REPARSE_POINT`) and passed `confirm`, so a link is already
    /// refused. A cloud placeholder or deduplicated file is not a link, but its content only arrives when the
    /// reparse point is processed: reopen that same file object that way and check the new handle again.
    fn with_content(file: File, roots: &[PathBuf], access: u32) -> io::Result<File> {
        if reparse_tag(&file)?.is_none() {
            return Ok(file);
        }

        let reopened = reopen(&file, access, FILE_FLAG_BACKUP_SEMANTICS)?;

        confirm(&reopened, roots)?;

        Ok(reopened)
    }

    fn options(write: bool) -> OpenOptions {
        let mut options = OpenOptions::new();

        options
            .read(!write)
            .write(write)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS);

        options
    }

    pub fn open_file(roots: &[PathBuf], path: &Path, how: Open) -> io::Result<File> {
        match how {
            Open::Read | Open::Shared => {
                let mut options = options(false);

                if matches!(how, Open::Shared) {
                    options.share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
                }

                let file = options.open(path)?;

                confirm(&file, roots)?;

                with_content(file, roots, GENERIC_READ)
            }
            Open::Create => create(roots, path),
            Open::Probe => {
                let file = options(true).open(path)?;

                confirm(&file, roots)?;

                with_content(file, roots, GENERIC_WRITE)
            }
            Open::Change => {
                let (file, access) = match options(true).read(true).open(path) {
                    Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                        (options(true).open(path)?, GENERIC_WRITE)
                    }
                    opened => (opened?, GENERIC_READ | GENERIC_WRITE),
                };

                confirm(&file, roots)?;

                with_content(file, roots, access)
            }
        }
    }

    /// Whether the content of `file` is a filter driver's to supply and take (a cloud placeholder, a deduplicated file).
    pub(super) fn is_placeholder(file: &File) -> io::Result<bool> {
        Ok(reparse_tag(file)?.is_some())
    }

    fn create(roots: &[PathBuf], path: &Path) -> io::Result<File> {
        // No DELETE access: a folder that lets a user write but not delete must keep working. Sharing delete lets
        // the cleanup below reopen THIS file object with DELETE should the check fail.
        let file = options(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .create_new(true)
            .open(path)?;

        match confirm(&file, roots) {
            Ok(_) => Ok(file),
            Err(error) => {
                remove_through_handle(&file);

                Err(error)
            }
        }
    }

    /// Deletes the file `file` is open on, through a delete-capable reopen of that same file object, never by path
    /// (a path could name another file by now).
    fn delete_through_handle(file: &File) -> io::Result<()> {
        let reopened = reopen(file, DELETE, FILE_FLAG_OPEN_REPARSE_POINT)?;
        let disposition = FILE_DISPOSITION_INFO { DeleteFile: 1 };

        // SAFETY: the handle is open and the buffer is a `FILE_DISPOSITION_INFO` of the size passed.
        let marked = unsafe {
            SetFileInformationByHandle(
                reopened.as_raw_handle(),
                FileDispositionInfo,
                std::ptr::from_ref(&disposition).cast(),
                std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
            )
        };

        if marked == 0 {
            return Err(io::Error::last_os_error());
        }

        Ok(())
    }

    /// [`delete_through_handle`] for a file that was just created outside the roots: if it cannot be removed the empty
    /// file is left behind and logged; the call is refused either way.
    fn remove_through_handle(file: &File) {
        if let Err(error) = delete_through_handle(file) {
            eprintln!(
                "[device-core] could not remove a file created outside the shared folders: {error}"
            );
        }
    }

    /// Removes the regular file `path` through a handle that was confirmed to be inside a root and not a link.
    pub fn remove_file(roots: &[PathBuf], path: &Path) -> io::Result<()> {
        let file = options(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(path)?;

        confirm(&file, roots)?;

        delete_through_handle(&file)
    }

    /// Lists the folder through the handle that was checked, so there is no second path to resolve. The directory
    /// info classes report attributes without following anything: a reparse point is listed as a link. `visit` is
    /// given each entry and says whether to go on; `false` stops the walk.
    fn walk(
        roots: &[PathBuf],
        path: &Path,
        mut visit: impl FnMut(String, &'static str, u64) -> bool,
    ) -> io::Result<()> {
        let dir = options(false).open(path)?;

        confirm(&dir, roots)?;

        let dir = with_content(dir, roots, GENERIC_READ)?;

        // 8-byte aligned, as the entries are.
        let mut buffer = vec![0u64; 8192];
        let mut class = FileIdBothDirectoryRestartInfo;

        loop {
            // SAFETY: the handle is open and the buffer is writable for the length passed.
            let read = unsafe {
                GetFileInformationByHandleEx(
                    dir.as_raw_handle(),
                    class,
                    buffer.as_mut_ptr().cast(),
                    (buffer.len() * 8) as u32,
                )
            };

            if read == 0 {
                let error = io::Error::last_os_error();

                // ERROR_NO_MORE_FILES: the end of the folder.
                return if error.raw_os_error() == Some(18) {
                    Ok(())
                } else {
                    Err(error)
                };
            }

            class = FileIdBothDirectoryInfo;

            let mut offset = 0usize;

            loop {
                // SAFETY: the system wrote a chain of `FILE_ID_BOTH_DIR_INFO` records; each offset stays inside it.
                let entry = unsafe {
                    &*buffer
                        .as_ptr()
                        .cast::<u8>()
                        .add(offset)
                        .cast::<FILE_ID_BOTH_DIR_INFO>()
                };
                // SAFETY: `FileNameLength` bytes of UTF-16 follow the fixed part, inside the buffer.
                let name = unsafe {
                    std::slice::from_raw_parts(
                        std::ptr::addr_of!(entry.FileName).cast::<u16>(),
                        entry.FileNameLength as usize / 2,
                    )
                };
                let name = String::from_utf16_lossy(name);

                if name != "." && name != ".." {
                    // With a reparse point set, `EaSize` carries its tag. Only a name surrogate is a link.
                    let link = entry.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                        && super::is_name_surrogate(entry.EaSize);
                    let kind = if link {
                        "symlink"
                    } else if entry.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0 {
                        "dir"
                    } else {
                        "file"
                    };

                    if !visit(name, kind, entry.EndOfFile.max(0) as u64) {
                        return Ok(());
                    }
                }

                if entry.NextEntryOffset == 0 {
                    break;
                }

                offset += entry.NextEntryOffset as usize;
            }
        }
    }

    /// The folder's entries, at most `max` of them; the flag says it had more.
    pub fn entries(roots: &[PathBuf], path: &Path, max: usize) -> io::Result<Listing> {
        let mut listed = Vec::new();
        let mut truncated = false;

        walk(roots, path, |name, kind, size| {
            if listed.len() >= max {
                truncated = true;

                return false;
            }

            listed.push((name, kind, size));

            true
        })?;

        Ok((listed, truncated))
    }

    /// A page of the folder in name order. Windows lists a folder in one call that already carries every
    /// entry's attributes, so no second look is needed; only the `limit + 1` smallest names after `after` are kept
    /// (a heap, as on Unix), so memory is one page however large the folder is. At most `scan` names are read.
    pub fn page(
        roots: &[PathBuf],
        path: &Path,
        after: Option<&str>,
        limit: usize,
        scan: usize,
    ) -> io::Result<Page> {
        // Largest on top, so the one to give up is always at hand.
        let mut kept: BinaryHeap<(String, &'static str, u64)> = BinaryHeap::new();
        let (mut scanned, mut cut) = (0usize, false);

        walk(roots, path, |name, kind, size| {
            if scanned >= scan {
                cut = true;

                return false;
            }

            scanned += 1;

            if after.is_some_and(|after| name.as_str() <= after) {
                return true;
            }

            if kept.len() <= limit {
                kept.push((name, kind, size));
            } else if kept.peek().is_some_and(|largest| name < largest.0) {
                kept.pop();
                kept.push((name, kind, size));
            }

            true
        })?;

        let mut listed = kept.into_sorted_vec();
        let more = listed.len() > limit;

        listed.truncate(limit);

        Ok(Page {
            cut,
            entries: listed,
            more,
        })
    }
}

#[cfg(unix)]
pub(crate) use confined::errno;

/// A folder opened for reading through the same walk as [`list`], for a caller that goes on by descriptor.
#[cfg(unix)]
pub(crate) fn open_folder(roots: &[PathBuf], path: &Path) -> io::Result<std::os::fd::OwnedFd> {
    confined::open_dir(roots, path, true)
}

pub fn list(roots: &[PathBuf], path: &Path) -> Result<Value, String> {
    let (mut listed, truncated) =
        confined::entries(roots, path, MAX_LIST_ENTRIES).map_err(|error| error.to_string())?;

    listed.sort();

    let entries: Vec<Value> = listed
        .into_iter()
        .map(|(name, kind, size)| json!({ "name": name, "type": kind, "size": size }))
        .collect();

    Ok(json!({ "path": path.to_string_lossy(), "entries": entries, "truncated": truncated }))
}

/// One page of a folder, name-sorted: the entries after `after` (a name from the previous page's `next`), at most
/// `limit` of them. A page reads the folder's names but keeps and looks at only the page, so it costs a pass over
/// the folder and memory for the page; `fs_list` keeps its 1000-entry cut for the agent.
pub fn list_page(
    roots: &[PathBuf],
    path: &Path,
    after: Option<&str>,
    limit: usize,
) -> Result<Value, String> {
    let (entries, next, cut) = page_entries(roots, path, after, limit)?;
    let entries: Vec<Value> = entries
        .iter()
        .map(|(name, kind, size)| json!({ "name": name, "type": kind, "size": size }))
        .collect();

    Ok(
        json!({ "path": path.to_string_lossy(), "entries": entries, "next": next, "truncated": cut }),
    )
}

/// [`list_page`] before it is made JSON: `(name, kind, size)` of the page, the cursor of the next one, and whether the
/// folder was cut short.
pub(crate) fn page_entries(
    roots: &[PathBuf],
    path: &Path,
    after: Option<&str>,
    limit: usize,
) -> Result<PageListing, String> {
    let page = confined::page(roots, path, after, limit, MAX_FOLDER_ENTRIES)
        .map_err(|error| error.to_string())?;
    let next = page
        .more
        .then(|| page.entries.last().map(|(name, _, _)| name.clone()))
        .flatten();

    Ok((page.entries, next, page.cut))
}

/// Up to `max` `(name, kind, size)` of a folder, unsorted, and whether there were more: the walk of a name search.
pub(crate) fn dir_entries(roots: &[PathBuf], path: &Path, max: usize) -> Result<Listing, String> {
    confined::entries(roots, path, max).map_err(|error| error.to_string())
}

/// Directory entries one [`browse_dirs`] pass reads before it says the folder was cut.
const MAX_BROWSE_SCAN: usize = 1_000_000;

/// Refuses anything but an absolute path with no NUL character.
fn absolute(raw: &str) -> Result<PathBuf, String> {
    if raw.contains('\0') {
        return Err("the path has a NUL character".into());
    }

    let path = Path::new(raw);

    if !path.is_absolute() {
        return Err(format!("{raw}: not an absolute path"));
    }

    Ok(path.to_path_buf())
}

/// The names of the folders inside an absolute path, name-sorted, one page at a time. It is not confined to the
/// shared folders: the picker needs to find a folder before it is shared. Files and symbolic links are not listed,
/// so the answer holds no file names and no contents.
pub fn browse_dirs(raw: &str, after: Option<&str>, limit: usize) -> Result<Value, String> {
    browse_dirs_with_home(
        raw,
        after,
        limit,
        crate::actions::canonical_home().as_deref(),
    )
}

/// [`browse_dirs`] with the home folder given, so the refused-root answer can be tested. Memory is bounded by
/// `limit`: only the `limit + 1` smallest names after the cursor are kept, the extra one telling whether another
/// page exists.
fn browse_dirs_with_home(
    raw: &str,
    after: Option<&str>,
    limit: usize,
    home: Option<&Path>,
) -> Result<Value, String> {
    let requested = absolute(raw)?;
    let folder = fs::canonicalize(&requested).map_err(|_| format!("{raw}: not found"))?;

    if !folder.is_dir() {
        return Err(format!("{raw}: not a folder"));
    }

    let mut smallest: BinaryHeap<String> = BinaryHeap::with_capacity(limit + 1);

    for (scanned, entry) in fs::read_dir(&folder)
        .map_err(|error| error.to_string())?
        .enumerate()
    {
        if scanned >= MAX_BROWSE_SCAN {
            return Err(format!("{raw}: too many entries to browse"));
        }

        // A failed read of the folder is an error, not an empty folder: the person must see it, not a short list.
        let entry = entry.map_err(|error| error.to_string())?;
        let kind = entry.file_type().map_err(|error| error.to_string())?;

        if !kind.is_dir() {
            continue;
        }

        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };

        if after.is_some_and(|after| name.as_str() <= after) {
            continue;
        }

        if smallest.len() > limit {
            if smallest.peek().is_some_and(|largest| name < *largest) {
                smallest.pop();
                smallest.push(name);
            }
        } else {
            smallest.push(name);
        }
    }

    let mut names = smallest.into_vec();

    names.sort();

    let more = names.len() > limit;

    names.truncate(limit);

    let next = more.then(|| names.last().cloned()).flatten();
    let entries: Vec<Value> = names.iter().map(|name| json!({ "name": name })).collect();

    Ok(json!({
        "path": folder.to_string_lossy(),
        "parent": folder.parent().map(|parent| parent.to_string_lossy().into_owned()),
        "entries": entries,
        "next": next,
        "refusedRoot": crate::actions::refused_root(&folder, home).is_some(),
    }))
}

/// Creates a folder, and any missing parents, at an absolute path. A folder already there is not an error; a file
/// at the path is.
pub fn make_dir(raw: &str) -> Result<Value, String> {
    let path = absolute(raw)?;
    let created = match fs::metadata(&path) {
        Ok(meta) if meta.is_dir() => false,
        Ok(_) => return Err(format!("{raw}: is a file")),
        Err(_) => {
            fs::create_dir_all(&path).map_err(|error| format!("{raw}: {error}"))?;
            true
        }
    };
    let folder = fs::canonicalize(&path).map_err(|_| format!("{raw}: cannot resolve"))?;

    Ok(json!({ "path": folder.to_string_lossy(), "created": created }))
}

/// Opens `path` (canonical, inside one of `roots`) for reading as every read here is opened: on Unix no link is
/// followed below `/` and a FIFO does not block the open; on Windows a reparse point is opened as itself and the
/// handle's real path must still lie inside a root.
pub(crate) fn open_confined(roots: &[PathBuf], path: &Path) -> io::Result<fs::File> {
    confined::open_file(roots, path, Open::Read)
}

/// [`open_confined`] for a file that belongs to another running program, which can still rename or delete it.
#[cfg(feature = "keychain")]
pub(crate) fn open_shared(roots: &[PathBuf], path: &Path) -> io::Result<fs::File> {
    confined::open_file(roots, path, Open::Shared)
}

/// Whether this platform's usual volume has one file for `A.txt` and `a.txt` (as `protect.rs` judges names).
pub(crate) const FOLDS_CASE: bool = cfg!(any(windows, target_os = "macos"));

/// Why a path was not opened as a plain file to read.
#[derive(Debug)]
pub(crate) enum Refusal {
    /// The open itself failed (not found, a link, no permission).
    Open(io::Error),
    /// A folder, a pipe or a device.
    NotAFile,
    /// The file has another name: a hard link could be a second name for a file that holds a secret.
    HardLinked,
    /// Windows: the handle's real path (a short name or a link resolved) is one the caller closes, or is not below a root.
    Closed,
}

/// Whether the file an open handle really is lies below a root under a path `closed` refuses. Windows opens `CREDEN~1.JSO`
/// through the short name of NTFS, which the request's own text does not show; the real path of the handle does. A path
/// that cannot be read, or does not lie below a root, counts as closed. Elsewhere the names a walk spelled are the names
/// it opened.
#[cfg(windows)]
pub(crate) fn handle_is_closed(
    file: &fs::File,
    roots: &[PathBuf],
    closed: &dyn Fn(&Path) -> bool,
) -> bool {
    handle_path(file)
        .ok()
        .and_then(|real| {
            roots
                .iter()
                .find_map(|root| real.strip_prefix(root).ok().map(Path::to_path_buf))
        })
        .is_none_or(|below| closed(&below))
}

#[cfg(not(windows))]
pub(crate) fn handle_is_closed(
    _file: &fs::File,
    _roots: &[PathBuf],
    _closed: &dyn Fn(&Path) -> bool,
) -> bool {
    false
}

/// The one gate of a reader that shows the contents of what a model or a window names inside a shared folder: the open
/// of [`open_confined`], then the OPEN handle looked at, not the name: a regular file with one name, and (Windows) a real
/// path `closed` does not refuse. `closed` gets the path below the root.
pub(crate) fn open_regular(
    roots: &[PathBuf],
    path: &Path,
    closed: &dyn Fn(&Path) -> bool,
) -> Result<fs::File, Refusal> {
    let file = open_confined(roots, path).map_err(Refusal::Open)?;
    let is_file = file.metadata().map_err(Refusal::Open)?.is_file();

    if !is_file {
        return Err(Refusal::NotAFile);
    }

    // A count that cannot be read is not "one".
    if file_has_other_names(&file).unwrap_or(true) {
        return Err(Refusal::HardLinked);
    }

    if handle_is_closed(&file, roots, closed) {
        return Err(Refusal::Closed);
    }

    Ok(file)
}

/// The real path of an open handle (Windows), as `confirm` judges it: what short names and links resolved to.
#[cfg(windows)]
pub(crate) fn handle_path(file: &fs::File) -> io::Result<PathBuf> {
    confined::final_path(file)
}

/// What [`read_text`] found in a file.
#[derive(Debug, PartialEq, Eq)]
pub enum Contents {
    /// The first [`MAX_FILE_BYTES`] of the file, as text (bytes that are not UTF-8 are replaced), and the file's size.
    Text { text: String, size: u64 },
    /// A file with a NUL in what was read: its size, not its bytes.
    Binary(u64),
}

/// Up to [`MAX_FILE_BYTES`] of a file, opened as every read here is, and told apart as text or binary.
pub fn read_text(roots: &[PathBuf], path: &Path) -> Result<Contents, String> {
    read_seen(roots, path).map(|(contents, _)| contents)
}

/// [`read_text`], and what a later write to the file is held to.
pub fn read_seen(roots: &[PathBuf], path: &Path) -> Result<(Contents, Fingerprint), String> {
    if roots.iter().any(|root| root == path) {
        return Err("is a folder; use fs_list".into());
    }

    let file = confined::open_file(roots, path, Open::Read).map_err(|error| error.to_string())?;
    let meta = file.metadata().map_err(|error| error.to_string())?;

    if meta.is_dir() {
        return Err("is a folder; use fs_list".into());
    }

    let mut bytes = Vec::new();

    file.take(MAX_FILE_BYTES)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;

    let seen = Fingerprint::from_parts(meta.len(), &bytes, meta.modified().ok());

    if bytes.contains(&0) {
        return Ok((Contents::Binary(meta.len()), seen));
    }

    Ok((
        Contents::Text {
            text: String::from_utf8_lossy(&bytes).into_owned(),
            size: meta.len(),
        },
        seen,
    ))
}

/// Up to [`MAX_FILE_BYTES`] of a file as text. Binary files are described, not dumped.
pub fn read(roots: &[PathBuf], path: &Path) -> Result<String, String> {
    Ok(describe(read_text(roots, path)?))
}

/// What a read answers with: the text, or what the file is when it has none.
pub(crate) fn describe(contents: Contents) -> String {
    match contents {
        Contents::Binary(size) => format!("[binary file, {size} bytes]"),
        Contents::Text { mut text, size } => {
            if size > MAX_FILE_BYTES {
                text.push_str(&format!(
                    "\n[… file is {size} bytes; only the first {MAX_FILE_BYTES} were read]"
                ));
            }

            text
        }
    }
}

/// `raw` as a path inside `root`, decided on the text alone: `.` and `..` are folded without touching the disk, a
/// relative path is taken from the root, and the result must still start with it. Nothing is resolved, so a path
/// that names another machine (`/net/host/..`, an automounted or network path) is refused before the system could
/// connect to it, which `canonicalize` would do.
fn lexically_inside(root: &Path, raw: &str) -> Option<PathBuf> {
    let path = Path::new(raw.trim());
    let mut folded = PathBuf::new();

    for component in root.join(path).components() {
        match component {
            Component::ParentDir => {
                folded.pop();
            }
            Component::CurDir => {}
            other => folded.push(other.as_os_str()),
        }
    }

    folded.starts_with(root).then_some(folded)
}

/// A file the agent wrote, read for attaching to its reply.
#[derive(Debug)]
pub struct MediaFile {
    pub bytes: Vec<u8>,
    pub kind: Kind,
    pub mime: &'static str,
    pub name: String,
    pub size: u64,
}

/// What reading one reference came to. Only `Read` carries bytes.
#[derive(Debug)]
pub enum MediaRead {
    Read(MediaFile),
    /// Over the upload cap: named, never read past its first bytes.
    TooLarge {
        mime: &'static str,
        name: String,
        size: u64,
    },
    /// Outside the folder, not a plain file, not an allowed type, or not there. Says nothing about which.
    Refused,
}

/// A file the agent's reply refers to, if it is inside `roots` and an allowed type (`media`). `reference` is the
/// path as the reply wrote it: relative to the first root, or absolute.
///
/// A path that resolves outside the roots is refused by the canonicalisation, which opens nothing: `..`, an
/// absolute path elsewhere and a link that leaves the folder are all caught before any file is touched. What
/// passes is then opened through the same confined walk as `fs_read` (no link followed below the root, so a link
/// swapped in since the check fails), and its size is taken from the OPEN file, not from an earlier look.
pub fn read_media(roots: &[PathBuf], reference: &str) -> MediaRead {
    if !media::is_plain_path(reference) {
        return MediaRead::Refused;
    }

    // The text first: a reference that leaves the folder is refused before anything resolves it.
    let Some(inside) = roots
        .iter()
        .find_map(|root| lexically_inside(root, reference))
    else {
        return MediaRead::Refused;
    };
    let Ok(path) = resolve_existing(&inside.to_string_lossy(), roots) else {
        return MediaRead::Refused;
    };
    let Some(name) = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
    else {
        return MediaRead::Refused;
    };
    let Ok(mut file) = confined::open_file(roots, &path, Open::Read) else {
        return MediaRead::Refused;
    };
    let Ok(meta) = file.metadata() else {
        return MediaRead::Refused;
    };

    if !meta.is_file() {
        return MediaRead::Refused;
    }

    let mut head = Vec::new();

    if (&mut file)
        .take(media::SNIFF_BYTES as u64)
        .read_to_end(&mut head)
        .is_err()
    {
        return MediaRead::Refused;
    }

    let Some((mime, kind)) = media::classify(&name, &head) else {
        return MediaRead::Refused;
    };
    let size = meta.len();

    if size > media::MAX_UPLOAD_BYTES {
        return MediaRead::TooLarge { mime, name, size };
    }

    // The rest, one byte past the cap so a file that grew since `fstat` is caught instead of truncated.
    let mut bytes = head;

    if file
        .take(media::MAX_UPLOAD_BYTES + 1 - bytes.len() as u64)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return MediaRead::Refused;
    }

    if bytes.len() as u64 > media::MAX_UPLOAD_BYTES {
        return MediaRead::TooLarge {
            mime,
            name,
            size: bytes.len() as u64,
        };
    }

    let size = bytes.len() as u64;
    // An image above the inline cap is offered as a file, with its size.
    let kind = if kind == Kind::Image && size > media::MAX_INLINE_IMAGE_BYTES {
        Kind::File
    } else {
        kind
    };

    MediaRead::Read(MediaFile {
        bytes,
        kind,
        mime,
        name,
        size,
    })
}

pub fn write(
    roots: &[PathBuf],
    path: &Path,
    content: &str,
    overwrite: bool,
) -> Result<String, String> {
    write_with(
        roots,
        path,
        content,
        overwrite,
        &WriteRules::default(),
        &Expected::Any,
    )
}

/// The text of a refusal by [`WriteRules::protect`], also the planner's, so the prompt is never reached for it.
pub fn refuse_protected(path: &Path, rules: &WriteRules) -> Result<(), String> {
    match &rules.protect {
        Some(protect) if protect.refuses(path) => Err(format!(
            "{}: this path is protected (git hooks and configuration, shell start-up files, the agent's settings)",
            path.display()
        )),
        _ => Ok(()),
    }
}

/// An existing file opened for writing and left as it is, through the confined walk: whether a write could open it.
pub(crate) fn open_probe(roots: &[PathBuf], path: &Path) -> io::Result<fs::File> {
    confined::open_file(roots, path, Open::Probe)
}

/// Removes the regular file `path`, through the confined walk. For a file this process created and must take back.
pub(crate) fn remove_created(roots: &[PathBuf], path: &Path) -> io::Result<()> {
    confined::remove_file(roots, path)
}

/// [`write`] with the caller's extra rules and what the file must still be when it is replaced ([`Expected`]). The path is the
/// canonical one the planner resolved.
pub fn write_with(
    roots: &[PathBuf],
    path: &Path,
    content: &str,
    overwrite: bool,
    rules: &WriteRules,
    expected: &Expected,
) -> Result<String, String> {
    if content.len() as u64 > MAX_FILE_BYTES {
        return Err("content is larger than 1 MiB".into());
    }

    refuse_protected(path, rules)?;

    let written = if overwrite {
        replace::replace(roots, path, content.as_bytes(), rules, expected)
    } else {
        replace::create(roots, path, content.as_bytes())
    };

    written.map_err(|error| match error.kind() {
        io::ErrorKind::AlreadyExists => {
            "the file exists; pass overwrite: true to replace it".to_owned()
        }
        _ => error.to_string(),
    })?;

    Ok(format!(
        "wrote {} bytes to {}",
        content.len(),
        path.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;
    use std::io::Write;

    fn scratch(name: &str) -> TestDir {
        let dir = TestDir::new(&format!("device-fs-{name}"));
        fs::create_dir_all(dir.join("root/sub")).unwrap();
        fs::write(dir.join("root/a.txt"), "hello").unwrap();
        fs::write(dir.join("secret.txt"), "nope").unwrap();
        dir
    }

    #[test]
    fn browse_reports_a_refused_root() {
        let dir = scratch("browse-refused");
        let home = fs::canonicalize(dir.join("root")).unwrap();
        let parent = fs::canonicalize(&dir).unwrap();
        let sub = home.join("sub");
        let at = |path: &Path| {
            browse_dirs_with_home(&path.to_string_lossy(), None, 10, Some(&home)).unwrap()
                ["refusedRoot"]
                .clone()
        };

        assert_eq!(at(&home), json!(true));
        assert_eq!(at(&parent), json!(true));
        assert_eq!(at(&sub), json!(false));
    }

    #[test]
    fn browse_keeps_only_the_requested_page_in_order() {
        let dir = scratch("browse-many");

        for name in ["m", "d", "z", "a", "q", "b"] {
            fs::create_dir_all(dir.join("many").join(name)).unwrap();
        }

        let folder = dir.join("many").to_string_lossy().into_owned();
        let page = browse_dirs(&folder, Some("a"), 3).unwrap();
        let names: Vec<&str> = page["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["name"].as_str().unwrap())
            .collect();

        assert_eq!(names, ["b", "d", "m"]);
        assert_eq!(page["next"], json!("m"));
        assert_eq!(
            browse_dirs(&folder, Some("m"), 3).unwrap()["next"],
            Value::Null
        );
    }

    #[test]
    fn browse_lists_folders_only_and_pages_by_name() {
        let dir = scratch("browse");
        fs::create_dir_all(dir.join("browse/b")).unwrap();
        fs::create_dir_all(dir.join("browse/a")).unwrap();
        fs::create_dir_all(dir.join("browse/c")).unwrap();
        fs::write(dir.join("browse/file.txt"), "x").unwrap();
        let folder = dir.join("browse").to_string_lossy().into_owned();

        let first = browse_dirs(&folder, None, 2).unwrap();
        let names: Vec<&str> = first["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["name"].as_str().unwrap())
            .collect();

        assert_eq!(names, ["a", "b"]);
        assert_eq!(first["next"], json!("b"));

        let second = browse_dirs(&folder, Some("b"), 2).unwrap();

        assert_eq!(second["entries"], json!([{ "name": "c" }]));
        assert_eq!(second["next"], Value::Null);
    }

    #[test]
    fn browse_is_not_confined_to_roots_but_refuses_relative_and_files() {
        let dir = scratch("browse-open");
        let outside = dir.join("secret.txt").to_string_lossy().into_owned();

        assert!(browse_dirs(&dir.to_string_lossy(), None, 10).is_ok());
        assert!(browse_dirs("relative/path", None, 10).is_err());
        assert!(browse_dirs(&outside, None, 10).is_err());
        assert!(browse_dirs(&format!("{}\0x", dir.display()), None, 10).is_err());
    }

    #[test]
    fn make_dir_creates_nested_folders_and_refuses_a_file() {
        let dir = scratch("mkdir");
        let nested = dir.join("made/deep/folder").to_string_lossy().into_owned();

        let created = make_dir(&nested).unwrap();

        assert_eq!(created["created"], json!(true));
        assert!(dir.join("made/deep/folder").is_dir());
        assert_eq!(make_dir(&nested).unwrap()["created"], json!(false));
        assert!(make_dir(&dir.join("root/a.txt").to_string_lossy()).is_err());
        assert!(make_dir("relative/folder").is_err());
    }

    #[test]
    fn resolves_inside_and_refuses_dot_dot() {
        let dir = scratch("dotdot");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);

        assert!(resolve_existing("a.txt", &roots).is_ok());
        assert!(resolve_existing("sub/../a.txt", &roots).is_ok());
        assert!(resolve_existing("../secret.txt", &roots).is_err());
        assert!(resolve_existing(&dir.join("secret.txt").to_string_lossy(), &roots).is_err());
        assert!(resolve_for_write("../evil.txt", &roots).is_err());
        assert!(resolve_for_write("sub/new.txt", &roots).is_ok());
        assert!(resolve_for_write("missing/new.txt", &roots).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlink_that_escapes_a_root() {
        let dir = scratch("symlink");
        std::os::unix::fs::symlink(dir.join("secret.txt"), dir.join("root/link.txt")).unwrap();
        std::os::unix::fs::symlink(&dir, dir.join("root/up")).unwrap();
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);

        assert!(resolve_existing("link.txt", &roots).is_err());
        assert!(resolve_existing("up/secret.txt", &roots).is_err());
        assert!(resolve_for_write("link.txt", &roots).is_err());
        assert!(resolve_for_write("up/new.txt", &roots).is_err());
    }

    #[test]
    fn nothing_resolves_without_roots() {
        assert!(resolve_existing("a.txt", &[]).is_err());
    }

    #[test]
    fn write_refuses_to_clobber_unless_asked() {
        let dir = scratch("write");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);
        let target = resolve_for_write("a.txt", &roots).unwrap();

        assert!(write(&roots, &target, "x", false).is_err());
        assert!(write(&roots, &target, "x", true).is_ok());
        assert_eq!(read(&roots, &target).unwrap(), "x");
    }

    /// The path is checked when planned and a symlink can replace it while the prompt is open.
    #[cfg(unix)]
    #[test]
    fn a_symlink_swapped_in_after_planning_is_not_followed() {
        let dir = scratch("swap");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);
        let outside = dir.join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("new.txt"), "untouched").unwrap();

        // Planned while `sub` is a plain folder and `a.txt` a plain file.
        let write_target = resolve_for_write("sub/new.txt", &roots).unwrap();
        let read_target = resolve_existing("a.txt", &roots).unwrap();
        let list_target = resolve_existing("sub", &roots).unwrap();

        // They are swapped for links to places outside the root.
        fs::remove_dir(dir.join("root/sub")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("root/sub")).unwrap();
        fs::remove_file(dir.join("root/a.txt")).unwrap();
        std::os::unix::fs::symlink(dir.join("secret.txt"), dir.join("root/a.txt")).unwrap();

        assert!(write(&roots, &write_target, "pwned", true).is_err());
        assert_eq!(
            fs::read_to_string(outside.join("new.txt")).unwrap(),
            "untouched"
        );
        assert!(read(&roots, &read_target).is_err());
        assert!(list(&roots, &list_target).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_final_component_symlink_is_not_overwritten() {
        let dir = scratch("final");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);
        let target = resolve_for_write("new.txt", &roots).unwrap();

        std::os::unix::fs::symlink(dir.join("secret.txt"), dir.join("root/new.txt")).unwrap();

        assert!(write(&roots, &target, "pwned", false).is_err());
        assert!(write(&roots, &target, "pwned", true).is_err());
        assert_eq!(fs::read_to_string(dir.join("secret.txt")).unwrap(), "nope");
    }

    #[test]
    fn lists_and_reads_inside_a_root() {
        let dir = scratch("inside");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);
        let listing = list(&roots, &roots[0]).unwrap();
        let names: Vec<&str> = listing["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["name"].as_str().unwrap())
            .collect();

        assert_eq!(names, ["a.txt", "sub"]);
        assert_eq!(read(&roots, &roots[0].join("a.txt")).unwrap(), "hello");
        assert!(read(&roots, &roots[0]).is_err());
    }

    /// A FIFO is listed as `other`, not `file`, so a page cannot ask to preview (and block on) it.
    #[cfg(unix)]
    #[test]
    fn lists_a_fifo_as_other() {
        let dir = scratch("fifo");
        let fifo =
            std::ffi::CString::new(dir.join("root/pipe").to_string_lossy().as_bytes()).unwrap();
        // SAFETY: `fifo` is a NUL-terminated path inside the scratch folder.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);
        let listing = list(&roots, &roots[0]).unwrap();
        let kinds: Vec<(&str, &str)> = listing["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| {
                (
                    entry["name"].as_str().unwrap(),
                    entry["type"].as_str().unwrap(),
                )
            })
            .collect();

        assert_eq!(
            kinds,
            [("a.txt", "file"), ("pipe", "other"), ("sub", "dir")]
        );
    }

    /// An ancestor of the root replaced by a link after the roots were read must not be followed.
    #[cfg(unix)]
    #[test]
    fn a_root_ancestor_swapped_for_a_symlink_is_not_followed() {
        let dir = scratch("ancestor");
        let outside = dir.join("outside");
        fs::create_dir_all(outside.join("inner")).unwrap();
        fs::write(outside.join("inner/a.txt"), "outside").unwrap();
        fs::create_dir_all(dir.join("parent/inner")).unwrap();
        fs::write(dir.join("parent/inner/a.txt"), "inside").unwrap();
        let roots = canonical_roots(&[dir.join("parent/inner").to_string_lossy().into_owned()]);
        let file = resolve_existing("a.txt", &roots).unwrap();

        assert_eq!(read(&roots, &file).unwrap(), "inside");

        // `parent` (an ancestor of the root) is swapped for a link to a look-alike tree.
        fs::rename(dir.join("parent"), dir.join("parent-moved")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("parent")).unwrap();

        assert!(read(&roots, &file).is_err());
        assert!(list(&roots, &roots[0]).is_err());
        assert!(write(&roots, &file, "pwned", true).is_err());
        assert_eq!(
            fs::read_to_string(outside.join("inner/a.txt")).unwrap(),
            "outside"
        );
    }

    /// Traversal needs search permission only: a shared folder under a `0711` parent must stay usable.
    #[cfg(unix)]
    #[test]
    fn a_folder_under_a_search_only_ancestor_is_usable() {
        use std::os::unix::fs::PermissionsExt;

        // Root ignores permission bits, so there is nothing to show.
        if unsafe { libc::geteuid() } == 0 {
            return;
        }

        let dir = scratch("search-only");
        let ancestor = dir.join("acc");
        fs::create_dir_all(ancestor.join("root")).unwrap();
        fs::write(ancestor.join("root/a.txt"), "hello").unwrap();
        fs::set_permissions(&ancestor, fs::Permissions::from_mode(0o711)).unwrap();

        let roots = canonical_roots(&[ancestor.join("root").to_string_lossy().into_owned()]);
        let file = resolve_existing("a.txt", &roots).unwrap();
        let target = resolve_for_write("b.txt", &roots).unwrap();
        let outcome = (
            read(&roots, &file),
            write(&roots, &target, "x", false),
            list(&roots, &roots[0]).map(|listing| listing["entries"].as_array().unwrap().len()),
        );

        fs::set_permissions(&ancestor, fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(outcome.0.unwrap(), "hello");
        assert!(outcome.1.is_ok());
        assert_eq!(outcome.2.unwrap(), 2);
    }

    /// A read and a write through a link that stays inside the roots both resolve to the file it points to.
    #[cfg(unix)]
    #[test]
    fn an_in_root_link_is_resolved_for_reads_and_writes_alike() {
        let dir = scratch("inlink");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);

        std::os::unix::fs::symlink(roots[0].join("a.txt"), dir.join("root/link.txt")).unwrap();

        let read_path = resolve_existing("link.txt", &roots).unwrap();
        let write_path = resolve_for_write("link.txt", &roots).unwrap();

        assert_eq!(read_path, roots[0].join("a.txt"));
        assert_eq!(write_path, read_path);
        assert_eq!(read(&roots, &read_path).unwrap(), "hello");
        assert!(write(&roots, &write_path, "x", true).is_ok());
        assert_eq!(fs::read_to_string(dir.join("root/a.txt")).unwrap(), "x");
    }

    #[cfg(unix)]
    fn protected_rules(roots: &[PathBuf]) -> WriteRules {
        WriteRules {
            protect: Some(crate::protect::Protect {
                roots: roots.to_vec(),
                ..Default::default()
            }),
            refuse_hard_links: true,
        }
    }

    /// `rules` change nothing until a caller sets them: the default writes `.git/config`, a hard-linked file and
    /// through a link, exactly as before.
    #[cfg(unix)]
    #[test]
    fn default_rules_write_protected_paths_hard_links_and_links_as_before() {
        let dir = scratch("default-rules");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);

        assert_eq!(WriteRules::default().protect, None);
        assert!(!WriteRules::default().refuse_hard_links);

        fs::create_dir_all(dir.join("root/.git/hooks")).unwrap();
        fs::write(dir.join("root/.git/config"), "[core]").unwrap();
        fs::hard_link(dir.join("root/a.txt"), dir.join("root/second-name.txt")).unwrap();
        std::os::unix::fs::symlink(roots[0].join(".git/hooks"), dir.join("root/hooks-alias"))
            .unwrap();

        for raw in [
            ".git/config",
            "second-name.txt",
            "hooks-alias/pre-commit",
            ".zshrc",
        ] {
            let path = resolve_for_write(raw, &roots).unwrap();

            assert!(write(&roots, &path, "default", true).is_ok(), "{raw}");
        }

        assert_eq!(
            fs::read_to_string(dir.join("root/a.txt")).unwrap(),
            "default"
        );
        assert_eq!(
            fs::read_to_string(dir.join("root/.git/hooks/pre-commit")).unwrap(),
            "default"
        );
    }

    #[cfg(unix)]
    #[test]
    fn protected_paths_are_refused_on_the_canonical_path() {
        let dir = scratch("protected");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);
        let root = dir.join("root");
        let rules = protected_rules(&roots);

        fs::create_dir_all(root.join(".git/hooks")).unwrap();
        fs::create_dir_all(root.join("sub/.git")).unwrap();
        fs::create_dir_all(root.join(".git/modules/lib")).unwrap();
        fs::create_dir_all(root.join(".git/worktrees/wt")).unwrap();
        fs::write(root.join(".git/config"), "[core]").unwrap();
        fs::write(root.join(".zshrc"), "# rc").unwrap();
        std::os::unix::fs::symlink(roots[0].join(".git/hooks"), root.join("hooks-alias")).unwrap();
        std::os::unix::fs::symlink(roots[0].join(".git/config"), root.join("config-alias"))
            .unwrap();
        std::os::unix::fs::symlink(roots[0].join("sub"), root.join("inner-link")).unwrap();

        for raw in [
            ".git/hooks/pre-commit",
            ".git/config",
            ".GIT/CONFIG",
            "sub/.git/hooks/x",
            ".git/modules/lib/config",
            ".git/modules/lib/commondir",
            ".git/worktrees/wt/config.worktree",
            ".git/commondir",
            ".zshrc",
            // An alias is judged by where it leads.
            "hooks-alias/pre-commit",
            "config-alias",
            "inner-link/.git/config",
        ] {
            let resolved = resolve_for_write(raw, &roots);

            // A path that does not exist (`.GIT/CONFIG` on a case-sensitive volume) never reaches the check.
            let Ok(path) = resolved else { continue };
            let error = write_with(&roots, &path, "x", true, &rules, &Expected::Any).unwrap_err();

            assert!(error.contains("protected"), "{raw}: {error}");
            assert!(refuse_protected(&path, &rules).is_err(), "{raw}");
        }

        assert_eq!(
            fs::read_to_string(root.join(".git/config")).unwrap(),
            "[core]"
        );
        assert_eq!(fs::read_to_string(root.join(".zshrc")).unwrap(), "# rc");
        assert!(!root.join(".git/hooks/pre-commit").exists());

        // The rest of `.git`, ordinary files and a link to a folder inside the root keep working.
        for raw in [".git/HEAD", "a.txt", ".gitignore", "inner-link/new.txt"] {
            let path = resolve_for_write(raw, &roots).unwrap();

            assert!(
                write_with(&roots, &path, "ok", true, &rules, &Expected::Any).is_ok(),
                "{raw}"
            );
        }

        assert_eq!(fs::read_to_string(root.join("sub/new.txt")).unwrap(), "ok");
    }

    #[cfg(unix)]
    #[test]
    fn a_file_with_more_than_one_hard_link_is_refused_and_left_untouched() {
        let dir = scratch("hardlink");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);
        let rules = WriteRules {
            protect: None,
            refuse_hard_links: true,
        };

        fs::hard_link(dir.join("root/a.txt"), dir.join("root/second-name.txt")).unwrap();

        for raw in ["a.txt", "second-name.txt"] {
            let path = resolve_for_write(raw, &roots).unwrap();
            let error = write_with(&roots, &path, "x", true, &rules, &Expected::Any).unwrap_err();

            assert!(error.contains("hard link"), "{error}");
        }

        // Refused before the open emptied it.
        assert_eq!(fs::read_to_string(dir.join("root/a.txt")).unwrap(), "hello");

        // Once the other name is gone it is one name again, and an ordinary file is unaffected.
        fs::remove_file(dir.join("root/second-name.txt")).unwrap();

        let path = resolve_for_write("a.txt", &roots).unwrap();

        assert!(write_with(&roots, &path, "alone", true, &rules, &Expected::Any).is_ok());
        assert_eq!(fs::read_to_string(dir.join("root/a.txt")).unwrap(), "alone");

        let fresh = resolve_for_write("fresh.txt", &roots).unwrap();

        assert!(write_with(&roots, &fresh, "new", false, &rules, &Expected::Any).is_ok());
        assert!(write_with(&roots, &fresh, "again", true, &rules, &Expected::Any).is_ok());
    }

    const PNG_HEAD: [u8; 10] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0];

    fn media_scratch(name: &str) -> (TestDir, Vec<PathBuf>) {
        let dir = scratch(name);

        fs::write(dir.join("root/chart.png"), PNG_HEAD).unwrap();
        fs::write(dir.join("secret.png"), PNG_HEAD).unwrap();

        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);

        (dir, roots)
    }

    #[test]
    fn an_image_in_the_folder_is_read_with_its_type() {
        let (_dir, roots) = media_scratch("media-ok");

        match read_media(&roots, "chart.png") {
            MediaRead::Read(file) => {
                assert_eq!(file.bytes, PNG_HEAD);
                assert_eq!(file.mime, "image/png");
                assert_eq!(file.kind, Kind::Image);
                assert_eq!(file.name, "chart.png");
                assert_eq!(file.size, PNG_HEAD.len() as u64);
            }
            other => panic!("{other:?}"),
        }
    }

    /// The outside files are made unreadable: a refusal that is an "outside the folder" answer, not a permission
    /// error from an open, proves the file was never opened.
    #[cfg(unix)]
    #[test]
    fn a_reference_that_leaves_the_folder_is_refused_without_opening_anything() {
        use std::os::unix::fs::PermissionsExt;

        let (dir, roots) = media_scratch("media-outside");
        let secret = dir.join("secret.png");

        std::os::unix::fs::symlink(&secret, dir.join("root/link.png")).unwrap();
        std::os::unix::fs::symlink(&dir, dir.join("root/up")).unwrap();
        fs::set_permissions(&secret, fs::Permissions::from_mode(0o000)).unwrap();

        for reference in [
            "../secret.png",
            &secret.to_string_lossy(),
            "link.png",
            "up/secret.png",
            "sub/../../secret.png",
        ] {
            assert!(
                matches!(read_media(&roots, reference), MediaRead::Refused),
                "{reference}"
            );
            assert!(
                resolve_existing(reference, &roots)
                    .unwrap_err()
                    .ends_with("outside the shared folders"),
                "{reference} must be refused by the path check, before any open"
            );
        }

        fs::set_permissions(&secret, fs::Permissions::from_mode(0o644)).unwrap();
    }

    #[test]
    fn a_path_is_judged_on_its_text_before_anything_resolves_it() {
        let root = Path::new("/work/project");

        assert_eq!(
            lexically_inside(root, "out/a.png"),
            Some(PathBuf::from("/work/project/out/a.png"))
        );
        assert_eq!(
            lexically_inside(root, "./out/../a.png"),
            Some(PathBuf::from("/work/project/a.png"))
        );
        assert_eq!(
            lexically_inside(root, "/work/project/out/a.png"),
            Some(PathBuf::from("/work/project/out/a.png"))
        );

        for outside in [
            "../a.png",
            "out/../../a.png",
            "/net/host/a.png",
            "/Volumes/share/a.png",
            "/work/project/../other/a.png",
            "/work/projectile/a.png",
            "/etc/passwd",
        ] {
            assert_eq!(lexically_inside(root, outside), None, "{outside}");
        }
    }

    #[test]
    fn a_network_path_is_refused_without_resolution_being_attempted() {
        let (_dir, roots) = media_scratch("media-network");

        // None of these exist, so a refusal by the file system and one by the text could not be told apart by the
        // result alone; the text check is pinned by `a_path_is_judged_on_its_text_before_anything_resolves_it`.
        for reference in [
            r"\\host\share\a.png",
            "/net/host/a.png",
            "//host/share/a.png",
        ] {
            assert!(
                matches!(read_media(&roots, reference), MediaRead::Refused),
                "{reference}"
            );
        }
    }

    #[test]
    fn a_url_a_missing_file_a_folder_and_a_page_are_refused() {
        let (dir, roots) = media_scratch("media-refused");

        fs::write(dir.join("root/page.html"), "<script>1</script>").unwrap();
        fs::write(dir.join("root/fake.png"), "<script>1</script>").unwrap();
        fs::write(dir.join("root/page.png.html"), PNG_HEAD).unwrap();

        for reference in [
            "https://example.com/chart.png",
            "file:///etc/passwd",
            "missing.png",
            "sub",
            "page.html",
            "fake.png",
            "page.png.html",
            "",
        ] {
            assert!(
                matches!(read_media(&roots, reference), MediaRead::Refused),
                "{reference}"
            );
        }
    }

    #[test]
    fn a_file_over_the_upload_cap_is_named_with_its_size_and_not_read() {
        let (dir, roots) = media_scratch("media-large");
        let big = fs::File::create(dir.join("root/big.png")).unwrap();
        let size = media::MAX_UPLOAD_BYTES + 5;

        (&big).write_all(&PNG_HEAD).unwrap();
        big.set_len(size).unwrap();

        match read_media(&roots, "big.png") {
            MediaRead::TooLarge {
                name, size: seen, ..
            } => {
                assert_eq!(name, "big.png");
                assert_eq!(seen, size);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn an_image_over_the_inline_cap_is_offered_as_a_file() {
        let (dir, roots) = media_scratch("media-inline");
        let large = fs::File::create(dir.join("root/large.png")).unwrap();

        (&large).write_all(&PNG_HEAD).unwrap();
        large.set_len(media::MAX_INLINE_IMAGE_BYTES + 1).unwrap();

        match read_media(&roots, "large.png") {
            MediaRead::Read(file) => {
                assert_eq!(file.kind, Kind::File);
                assert_eq!(file.mime, "image/png");
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_size_comes_from_the_bytes_read() {
        let (dir, roots) = media_scratch("media-size");
        let exact = fs::File::create(dir.join("root/exact.png")).unwrap();

        (&exact).write_all(&PNG_HEAD).unwrap();
        exact.set_len(media::MAX_INLINE_IMAGE_BYTES).unwrap();

        match read_media(&roots, "exact.png") {
            MediaRead::Read(file) => {
                assert_eq!(file.kind, Kind::Image);
                assert_eq!(file.bytes.len() as u64, media::MAX_INLINE_IMAGE_BYTES);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn only_a_name_surrogate_reparse_tag_is_a_link() {
        assert!(is_name_surrogate(0xA000_000C), "symlink");
        assert!(is_name_surrogate(0xA000_0003), "mount point (junction)");
        assert!(!is_name_surrogate(0x9000_001A), "cloud files placeholder");
        assert!(!is_name_surrogate(0x8000_0013), "deduplicated file");
        assert!(!is_name_surrogate(0));
    }

    #[test]
    fn a_folder_pages_in_name_order_without_repeating_or_skipping() {
        let dir = scratch("pages");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);

        for name in ["d", "b", "c", "e"] {
            fs::write(dir.join("root").join(name), name).unwrap();
        }

        let names = |page: &Value| -> Vec<String> {
            page["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["name"].as_str().unwrap().to_owned())
                .collect()
        };
        let first = list_page(&roots, &roots[0], None, 3).unwrap();
        let second = list_page(&roots, &roots[0], first["next"].as_str(), 3).unwrap();
        let past_the_end = list_page(&roots, &roots[0], Some("sub"), 3).unwrap();

        assert_eq!(names(&first), ["a.txt", "b", "c"]);
        assert_eq!(first["next"], "c");
        assert_eq!(names(&second), ["d", "e", "sub"]);
        // Exactly the last page: nothing follows it, so there is no cursor.
        assert!(second["next"].is_null());
        assert!(names(&past_the_end).is_empty());
        assert!(list_page(&roots, &roots[0].join("a.txt"), None, 3).is_err());
    }

    #[test]
    fn a_large_folder_pages_completely_in_name_order() {
        let dir = scratch("many");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);

        for index in 0..2500 {
            fs::write(dir.join(format!("root/f{index:05}")), "x").unwrap();
        }

        let mut seen = Vec::new();
        let mut after: Option<String> = None;
        let mut pages = 0;

        loop {
            let page = list_page(&roots, &roots[0], after.as_deref(), 1000).unwrap();

            pages += 1;
            seen.extend(page["entries"].as_array().unwrap().iter().map(|entry| {
                (
                    entry["name"].as_str().unwrap().to_owned(),
                    entry["size"].as_u64().unwrap(),
                )
            }));

            match page["next"].as_str() {
                Some(next) => after = Some(next.to_owned()),
                None => break,
            }
        }

        // The file and folder `scratch` made, and the 2,500 more, once each and in order.
        assert_eq!(pages, 3);
        assert_eq!(seen.len(), 2502);
        assert!(seen.windows(2).all(|pair| pair[0].0 < pair[1].0));
        assert!(seen
            .iter()
            .any(|(name, size)| name == "f02499" && *size == 1));
    }

    #[test]
    fn a_page_keeps_the_smallest_names_after_the_cursor_whatever_order_the_folder_lists_them_in() {
        let dir = scratch("smallest");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);

        for name in ["m", "z", "b", "k", "a", "y"] {
            fs::write(dir.join("root").join(name), name).unwrap();
        }

        let page = confined::page(&roots, &roots[0], Some("a.txt"), 2, 100).unwrap();
        let names: Vec<&str> = page
            .entries
            .iter()
            .map(|(name, _, _)| name.as_str())
            .collect();

        assert_eq!(names, ["b", "k"]);
        assert!(page.more);
        assert!(!page.cut);
    }

    #[test]
    fn a_folder_larger_than_the_scan_cap_says_so() {
        let dir = scratch("scan");
        let roots = canonical_roots(&[dir.join("root").to_string_lossy().into_owned()]);
        let page = confined::page(&roots, &roots[0], None, 10, 1).unwrap();

        assert!(page.cut);
        assert_eq!(page.entries.len(), 1);
    }
}
