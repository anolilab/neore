//! The two names change files through `ReplaceFileW`, which keeps the old file's access list, attributes, streams and creation time.
//! It takes names, so they are the real path of a handle that was checked to be inside a root; were the folder swapped since, the
//! staged name, which no other folder has, would not be found and nothing would change.

use std::cell::RefCell;
use std::fs::File;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use windows_sys::Win32::Foundation::{
    LocalFree, ERROR_SUCCESS, ERROR_UNABLE_TO_MOVE_REPLACEMENT_2,
};
use windows_sys::Win32::Security::Authorization::{
    GetNamedSecurityInfoW, SetNamedSecurityInfoW, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    GetSecurityDescriptorControl, ACL, DACL_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, SE_DACL_PROTECTED, UNPROTECTED_DACL_SECURITY_INFORMATION,
};
use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, ReplaceFileW, MOVEFILE_WRITE_THROUGH};

use super::super::confined::{self, final_path, is_placeholder};
use super::super::Open;
use super::{
    alone, before_exchange, changed, flush, injected_exchange_error, is_changed, kept_in, put,
    settle, staged_name, Fingerprint, Look, Names,
};

/// Nothing: a file here is told by its text (and, past what is read of it, its size and time).
pub(super) type Identity = ();

pub(super) fn identity(_file: &File) -> io::Result<Identity> {
    Ok(())
}

struct Pair<'a> {
    real: PathBuf,
    roots: &'a [PathBuf],
    /// Another name after every exchange: the one the file that came out was given.
    staged: RefCell<PathBuf>,
}

impl Pair<'_> {
    fn beside(&self) -> PathBuf {
        self.real.with_file_name(staged_name())
    }
}

impl Names for Pair<'_> {
    fn exchange(&self) -> io::Result<()> {
        injected_exchange_error()?;

        let out = self.beside();
        let (real, staged, backup) = (wide(&self.real), wide(&self.staged.borrow()), wide(&out));
        // SAFETY: the paths are NUL-terminated and outlive the call; the last two arguments must be null.
        let replaced = unsafe {
            ReplaceFileW(
                real.as_ptr(),
                staged.as_ptr(),
                backup.as_ptr(),
                0,
                std::ptr::null(),
                std::ptr::null(),
            )
        };

        if replaced != 0 {
            self.staged.replace(out);

            return Ok(());
        }

        let error = io::Error::last_os_error();

        // The one failure that leaves the name empty: the old file has its new name already, and gets its own back. Never over a
        // file that was made there since.
        if error.raw_os_error() == Some(ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 as i32) {
            // SAFETY: both paths are NUL-terminated and outlive the call.
            let moved =
                unsafe { MoveFileExW(backup.as_ptr(), real.as_ptr(), MOVEFILE_WRITE_THROUGH) };

            if moved == 0 {
                return Err(kept_in(format!(
                    "{} or {}",
                    name_of(&out),
                    self.staged_name()
                )));
            }
        }

        Err(error)
    }

    fn staged(&self) -> Option<Look> {
        let mut file = confined::open_file(self.roots, &self.staged.borrow(), Open::Read).ok()?;

        Look::at(&mut file).ok().filter(|look| look.text.is_some())
    }

    fn discard(&self) {
        let _ = confined::remove_file(self.roots, &self.staged.borrow());
    }

    fn staged_name(&self) -> String {
        name_of(&self.staged.borrow())
    }
}

fn name_of(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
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
    // A cloud placeholder or a deduplicated file is its driver's to write, and a file that cannot be read cannot be told from a save.
    if is_placeholder(&target)? || judged.text.is_none() {
        return Ok(false);
    }

    let real = final_path(&target)?;

    if real.parent().is_none() {
        return Ok(false);
    }

    let pair = Pair {
        staged: RefCell::new(real.with_file_name(staged_name())),
        real,
        roots,
    };
    let staged = pair.staged.borrow().clone();
    let mut new = match confined::open_file(roots, &staged, Open::Create) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => return Ok(false),
        Err(error) => return Err(error),
    };

    // Before the first byte: whoever may read the new text could read the old one.
    if keep_access(&pair.real, &staged).is_err() {
        drop(new);
        pair.discard();

        return Ok(false);
    }

    let written = put(&mut new, content).and_then(|()| flush(&new));

    // Neither may be open while the names change files.
    drop(new);

    if let Err(error) = written {
        pair.discard();

        return Err(error);
    }

    drop(target);
    before_exchange(0);

    let _alone = alone(roots, path);

    let ours = Look {
        identity: (),
        text: Some(Fingerprint::of(content)),
    };

    match pair.exchange() {
        Ok(()) => settle(&pair, judged, ours).map(|()| true),
        Err(error) => {
            pair.discard();

            if is_changed(&error) {
                Err(error)
            } else if matches!(pair.real.try_exists(), Ok(false)) {
                Err(changed())
            } else {
                // Another program holds the file open, or its folder does not let names change.
                Ok(false)
            }
        }
    }
}

/// Folders have no lock here: only the writes of one process wait for each other.
pub(super) fn lock_folder(_roots: &[PathBuf], _path: &Path) -> Option<File> {
    None
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

fn checked(code: u32) -> io::Result<()> {
    if code == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(code as i32))
    }
}

/// Gives the staged file the access list of `old`, and whether that takes in what the folder says.
fn keep_access(old: &Path, staged: &Path) -> io::Result<()> {
    let (old, staged) = (wide(old), wide(staged));
    let mut dacl: *mut ACL = std::ptr::null_mut();
    let mut descriptor = std::ptr::null_mut();

    // SAFETY: the path is NUL-terminated, the out-parameters live through the call and the ones not asked for are null.
    checked(unsafe {
        GetNamedSecurityInfoW(
            old.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut descriptor,
        )
    })?;

    let (mut control, mut revision) = (0u16, 0u32);
    // SAFETY: `descriptor` was just filled in, and `dacl` points into it; both are used before it is freed, once.
    unsafe {
        let result = if GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) == 0 {
            Err(io::Error::last_os_error())
        } else {
            checked(SetNamedSecurityInfoW(
                staged.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION
                    | if control & SE_DACL_PROTECTED == 0 {
                        UNPROTECTED_DACL_SECURITY_INFORMATION
                    } else {
                        PROTECTED_DACL_SECURITY_INFORMATION
                    },
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                dacl,
                std::ptr::null(),
            ))
        };

        LocalFree(descriptor);
        result
    }
}
