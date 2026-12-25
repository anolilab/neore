//! The two names change files through `renameatx_np` (macOS) or `renameat2` (Linux), below a folder that was opened through the
//! confined walk.

use std::ffi::{CString, OsStr};
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::super::confined::{open_dir, openat};
use super::{
    alone, before_exchange, changed, flush, injected_exchange_error, put, settle, staged_name,
    Fingerprint, Look, Names,
};

/// Device, inode, size, and when it was last written. Not its change time, which a rename moves.
pub(super) type Identity = (u64, u64, u64, i64, i64);

pub(super) fn identity(file: &File) -> io::Result<Identity> {
    let meta = file.metadata()?;

    Ok((
        meta.dev(),
        meta.ino(),
        meta.size(),
        meta.mtime(),
        meta.mtime_nsec(),
    ))
}

struct Pair<'a> {
    dir: OwnedFd,
    name: CString,
    new: File,
    old: &'a File,
    staged: CString,
}

impl Pair<'_> {
    /// How the file under `name` looks. A link is looked at itself, never through.
    fn look(&self, name: &CString) -> Option<Look> {
        // SAFETY: an all-zero `stat` is a valid out-parameter, `dir` is open and `name` is NUL-terminated.
        let stat = unsafe {
            let mut stat: libc::stat = std::mem::zeroed();

            if libc::fstatat(
                self.dir.as_raw_fd(),
                name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            ) != 0
            {
                return None;
            }

            stat
        };

        // Never follows the last component and never blocks.
        if let Ok(fd) = openat(
            self.dir.as_raw_fd(),
            OsStr::from_bytes(name.as_bytes()),
            libc::O_RDONLY | libc::O_NONBLOCK,
        ) {
            let mut file = File::from(fd);

            if file.metadata().is_ok_and(|meta| meta.is_file()) {
                return Look::at(&mut file).ok();
            }
        }

        // The width of these fields differs from system to system.
        #[allow(clippy::unnecessary_cast)]
        Some(Look {
            identity: (
                stat.st_dev as u64,
                stat.st_ino as u64,
                stat.st_size as u64,
                stat.st_mtime as i64,
                stat.st_mtime_nsec as i64,
            ),
            text: None,
        })
    }

    fn unlink(&self) -> bool {
        // SAFETY: `dir` is open and `staged` is NUL-terminated.
        unsafe { libc::unlinkat(self.dir.as_raw_fd(), self.staged.as_ptr(), 0) == 0 }
    }

    fn rename(&self) -> io::Result<()> {
        // SAFETY: both names are NUL-terminated and `dir` is open.
        done(unsafe {
            libc::renameat(
                self.dir.as_raw_fd(),
                self.staged.as_ptr(),
                self.dir.as_raw_fd(),
                self.name.as_ptr(),
            )
        })
    }
}

impl Names for Pair<'_> {
    fn exchange(&self) -> io::Result<()> {
        injected_exchange_error()?;

        #[cfg(target_vendor = "apple")]
        {
            // SAFETY: both names are NUL-terminated and `dir` is open.
            done(unsafe {
                libc::renameatx_np(
                    self.dir.as_raw_fd(),
                    self.staged.as_ptr(),
                    self.dir.as_raw_fd(),
                    self.name.as_ptr(),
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
                    self.dir.as_raw_fd(),
                    self.staged.as_ptr(),
                    self.dir.as_raw_fd(),
                    self.name.as_ptr(),
                    libc::RENAME_EXCHANGE,
                )
            };

            done(if result == 0 { 0 } else { -1 })
        }
        #[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
        {
            Err(io::Error::from_raw_os_error(libc::ENOTSUP))
        }
    }

    fn staged(&self) -> Option<Look> {
        self.look(&self.staged)
    }

    fn discard(&self) {
        if self.unlink() {
            return;
        }

        // An access list may deny it. The file is one of the two this holds open, and nobody needs it any more: without its list it
        // may go, and if its folder forbids that, it at least keeps no text.
        let staged = self.look(&self.staged).map(|look| look.identity);

        for file in [&self.new, self.old] {
            if staged.is_some() && identity(file).ok() == staged {
                let _ = access::clear(file);

                if !self.unlink() {
                    let _ = file.set_len(0);
                }

                return;
            }
        }
    }

    fn staged_name(&self) -> String {
        self.staged.to_string_lossy().into_owned()
    }
}

/// Puts `content` in the place of `target`, the open file at `path` that looked like `judged`. `false` when nothing was done and
/// it has to be written in place.
pub(super) fn swap(
    roots: &[PathBuf],
    path: &Path,
    target: File,
    content: &[u8],
    judged: Look,
) -> io::Result<bool> {
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Ok(false);
    };
    let dir = open_dir(roots, parent, false)?;
    let staged = c_name(staged_name().as_bytes())?;
    let new = match create_private(&dir, &staged) {
        Ok(file) => file,
        Err(error) if must_stay(&error) => return Ok(false),
        Err(error) => return Err(error),
    };
    let mut pair = Pair {
        dir,
        name: c_name(name.as_bytes())?,
        new,
        old: &target,
        staged,
    };

    // Before the first byte: whoever may read the new text could read the old one.
    if keep_attributes(&target, &pair.new).is_err() {
        pair.discard();

        return Ok(false);
    }

    let written = put(&mut pair.new, content)
        .and_then(|()| flush(&pair.new))
        .and_then(|()| identity(&pair.new));
    let ours = match written {
        Ok(identity) => Look {
            identity,
            // None for a file its owner may not read: it is looked at in the same way when it comes out.
            text: judged.text.as_ref().map(|_| Fingerprint::of(content)),
        },
        Err(error) => {
            pair.discard();

            return Err(error);
        }
    };

    before_exchange(0);

    let _alone = alone(roots, path);

    match pair.exchange() {
        Ok(()) => settle(&pair, judged, ours).map(|()| true),
        // A file system that cannot do that: looked at once more, then renamed over, with the short moment that leaves.
        Err(error) if cannot_exchange(&error) => {
            if pair.look(&pair.name) != Some(judged) {
                pair.discard();

                return Err(changed());
            }

            match pair.rename() {
                Ok(()) => Ok(true),
                Err(error) => {
                    pair.discard();

                    if must_stay(&error) {
                        Ok(false)
                    } else {
                        Err(error)
                    }
                }
            }
        }
        Err(error) => {
            pair.discard();

            match error.raw_os_error() {
                // The name is gone: someone removed or moved the file.
                Some(libc::ENOENT) => Err(changed()),
                _ if must_stay(&error) => Ok(false),
                _ => Err(error),
            }
        }
    }
}

/// How long a write waits for another process that writes in the same folder, before it goes on without the lock.
const FOLDER_PATIENCE: Duration = Duration::from_secs(2);

/// The folder of `path`, locked against the other processes that write through here; freed when it is dropped. `None` where the
/// folder cannot be read or locked: the write then goes on, since a lock is no reason to refuse it.
pub(super) fn lock_folder(roots: &[PathBuf], path: &Path) -> Option<File> {
    let dir = open_dir(roots, path.parent()?, false).ok()?;
    // Opened again: a handle that may only be passed through cannot be locked.
    let folder = File::from(
        openat(
            dir.as_raw_fd(),
            OsStr::new("."),
            libc::O_RDONLY | libc::O_DIRECTORY,
        )
        .ok()?,
    );
    let deadline = Instant::now() + FOLDER_PATIENCE;

    // SAFETY: a plain syscall on an open descriptor.
    while unsafe { libc::flock(folder.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        if io::Error::last_os_error().kind() != io::ErrorKind::WouldBlock
            || Instant::now() > deadline
        {
            return None;
        }

        std::thread::sleep(Duration::from_millis(2));
    }

    Some(folder)
}

fn c_name(name: &[u8]) -> io::Result<CString> {
    CString::new(name).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))
}

fn done(result: libc::c_int) -> io::Result<()> {
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

/// A new file only its owner may open, until it is given the attributes of the old one.
fn create_private(dir: &OwnedFd, name: &CString) -> io::Result<File> {
    // SAFETY: `name` is NUL-terminated and `dir` is open; the descriptor is owned from here on.
    unsafe {
        let fd = libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600 as libc::c_uint,
        );

        if fd < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(File::from_raw_fd(fd))
        }
    }
}

/// Whether the file may still be written although its name may not be given to another: its folder or its access list forbids that,
/// or the name is a mount of its own (one file handed into a container).
fn must_stay(error: &io::Error) -> bool {
    error.raw_os_error().is_some_and(|code| {
        [
            libc::EACCES,
            libc::EPERM,
            libc::EROFS,
            libc::EBUSY,
            libc::EXDEV,
        ]
        .contains(&code)
    })
}

fn cannot_exchange(error: &io::Error) -> bool {
    // `ENOTSUP` and `EOPNOTSUPP` are one number on Linux and two on macOS.
    error.raw_os_error().is_some_and(|code| {
        [libc::EINVAL, libc::ENOSYS, libc::ENOTSUP, libc::EOPNOTSUPP].contains(&code)
    })
}

/// Gives `new` the owner, permission bits, access list and extended attributes of `old`, no more and no less. An error means that
/// something would be lost or added: the file is then written in place.
fn keep_attributes(old: &File, new: &File) -> io::Result<()> {
    let (from, to) = (old.metadata()?, new.metadata()?);

    if (from.uid(), from.gid()) != (to.uid(), to.gid()) {
        // SAFETY: `new` is open.
        done(unsafe { libc::fchown(new.as_raw_fd(), from.uid(), from.gid()) })?;
    }

    access::copy(old, new)?;
    // After the owner, a change of which clears some of the bits.
    // SAFETY: `new` is open.
    done(unsafe { libc::fchmod(new.as_raw_fd(), (from.mode() & 0o7777) as libc::mode_t) })
}

/// macOS: the access list and the extended attributes, and what Finder shows: whether the file is hidden and when it was made.
#[cfg(target_vendor = "apple")]
mod access {
    use super::*;

    #[allow(non_camel_case_types)]
    type acl_t = *mut libc::c_void;

    // Not in the `libc` crate. `sys/acl.h`.
    unsafe extern "C" {
        fn acl_free(object: *mut libc::c_void) -> libc::c_int;
        fn acl_get_fd(fd: libc::c_int) -> acl_t;
        fn acl_init(count: libc::c_int) -> acl_t;
        fn acl_set_fd(fd: libc::c_int, acl: acl_t) -> libc::c_int;
    }

    /// The flags of `chflags` that say something about the file and do not guard it. (`UF_HIDDEN` and `UF_NODUMP`.)
    const KEPT_FLAGS: u32 = 0x8000 | 0x1;

    fn unsupported(error: &io::Error) -> bool {
        [libc::ENOTSUP, libc::EOPNOTSUPP]
            .iter()
            .any(|code| error.raw_os_error() == Some(*code))
    }

    /// Sets exactly `acl`, and frees it. A new file has what it inherited from its folder until then.
    fn set(file: &File, acl: acl_t) -> io::Result<()> {
        if acl.is_null() {
            return Err(io::Error::last_os_error());
        }

        // SAFETY: `acl` is a live list, freed once, and the file is open.
        let set = done(unsafe { acl_set_fd(file.as_raw_fd(), acl) });

        // SAFETY: as above.
        unsafe { acl_free(acl) };

        match set {
            Err(error) if unsupported(&error) => Ok(()),
            other => other,
        }
    }

    pub(super) fn clear(file: &File) -> io::Result<()> {
        // SAFETY: a plain allocation.
        set(file, unsafe { acl_init(0) })
    }

    pub(super) fn copy(old: &File, new: &File) -> io::Result<()> {
        // SAFETY: both files are open, and no state is passed.
        done(unsafe {
            libc::fcopyfile(
                old.as_raw_fd(),
                new.as_raw_fd(),
                std::ptr::null_mut(),
                libc::COPYFILE_XATTR,
            )
        })?;

        // SAFETY: the file is open; the list is freed by `set`.
        let acl = unsafe { acl_get_fd(old.as_raw_fd()) };

        if acl.is_null() {
            let error = io::Error::last_os_error();

            if error.raw_os_error() != Some(libc::ENOENT) && !unsupported(&error) {
                return Err(error);
            }

            clear(new)?;
        } else {
            set(new, acl)?;
        }

        // Only for show, so a file system that keeps neither is no reason to write in place.
        keep_looks(old, new);

        Ok(())
    }

    fn keep_looks(old: &File, new: &File) {
        use std::os::darwin::fs::MetadataExt as _;

        let Ok(meta) = old.metadata() else { return };
        let mut made = libc::timespec {
            tv_sec: meta.st_birthtime(),
            tv_nsec: meta.st_birthtime_nsec(),
        };
        // SAFETY: an all-zero value is a valid `attrlist`.
        let mut list: libc::attrlist = unsafe { std::mem::zeroed() };

        list.bitmapcount = libc::ATTR_BIT_MAP_COUNT;
        list.commonattr = libc::ATTR_CMN_CRTIME;

        // SAFETY: the file is open, and `made` is the one attribute `list` names, with its size.
        unsafe {
            libc::fsetattrlist(
                new.as_raw_fd(),
                std::ptr::addr_of_mut!(list).cast(),
                std::ptr::addr_of_mut!(made).cast(),
                std::mem::size_of::<libc::timespec>(),
                0,
            );
            libc::fchflags(new.as_raw_fd(), meta.st_flags() & KEPT_FLAGS);
        }
    }
}

/// Linux: the extended attributes, which hold the access list too.
#[cfg(any(target_os = "linux", target_os = "android"))]
mod access {
    use super::*;

    const LABEL: &[u8] = b"security.selinux\0";
    const LARGEST: usize = 64 * 1024;

    fn names_of(file: &File) -> io::Result<Vec<Vec<u8>>> {
        let mut names = vec![0u8; LARGEST];
        // SAFETY: the file is open and the buffer's length is passed with it.
        let length =
            unsafe { libc::flistxattr(file.as_raw_fd(), names.as_mut_ptr().cast(), names.len()) };

        if length < 0 {
            let error = io::Error::last_os_error();

            // A file system without attributes has none to lose.
            return if error.raw_os_error() == Some(libc::ENOTSUP) {
                Ok(Vec::new())
            } else {
                Err(error)
            };
        }

        Ok(names[..length as usize]
            .split_inclusive(|byte| *byte == 0)
            .map(<[u8]>::to_vec)
            // A security module gives a new file its own. Its label is the exception: a person may have set it by hand.
            .filter(|name| !name.starts_with(b"security.") || name == LABEL)
            .collect())
    }

    fn value_of(file: &File, name: &[u8]) -> io::Result<Vec<u8>> {
        let mut value = vec![0u8; LARGEST];
        // SAFETY: `name` ends with its NUL, the file is open and the buffer's length is passed with it.
        let size = unsafe {
            libc::fgetxattr(
                file.as_raw_fd(),
                name.as_ptr().cast(),
                value.as_mut_ptr().cast(),
                value.len(),
            )
        };

        if size < 0 {
            return Err(io::Error::last_os_error());
        }

        value.truncate(size as usize);

        Ok(value)
    }

    fn remove(file: &File, name: &[u8]) -> io::Result<()> {
        // SAFETY: `name` ends with its NUL and the file is open.
        done(unsafe { libc::fremovexattr(file.as_raw_fd(), name.as_ptr().cast()) })
    }

    pub(super) fn clear(file: &File) -> io::Result<()> {
        remove(file, b"system.posix_acl_access\0")
    }

    pub(super) fn copy(old: &File, new: &File) -> io::Result<()> {
        let (kept, own) = (names_of(old)?, names_of(new)?);

        // What the new file has from its folder and the old one has not: a default access list would let others in.
        for name in own
            .iter()
            .filter(|name| !kept.contains(name) && *name != LABEL)
        {
            remove(new, name)?;
        }

        for name in &kept {
            let value = value_of(old, name)?;

            if own.contains(name) && value_of(new, name).is_ok_and(|now| now == value) {
                continue;
            }

            // SAFETY: `name` ends with its NUL, the file is open and the value's length is passed with it.
            done(unsafe {
                libc::fsetxattr(
                    new.as_raw_fd(),
                    name.as_ptr().cast(),
                    value.as_ptr().cast(),
                    value.len(),
                    0,
                )
            })?;
        }

        Ok(())
    }
}

#[cfg(not(any(target_vendor = "apple", target_os = "linux", target_os = "android")))]
mod access {
    use super::*;

    pub(super) fn clear(_file: &File) -> io::Result<()> {
        Ok(())
    }

    pub(super) fn copy(_old: &File, _new: &File) -> io::Result<()> {
        Ok(())
    }
}
