//! Puts what the desktop fetched into the person's repository: the finished pack, and `refs/remotes/origin/<branch>` with its reflog line
//! (`apps/desktop/src/acp/handoff/private-git.ts`). Git fetched it into a folder of the app's own, with the repository only to read from.
//!
//! A coding agent in a worktree may write the repository's `objects`, `refs` and `logs`, so any folder below them can be a link, or become one
//! between a look and a write. Each folder on the way is therefore opened without following a link and held open, and every file is made, read
//! and renamed as a name IN the folder that is held: a link is refused, and one put there since changes nothing. Nothing is made before that.

use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::file_has_other_names;
use super::replace::staged_name;

const TRACKING: &str = "refs/remotes/origin/";
/// Far more than a ref or a list of packed refs takes.
const READ_MAX_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    /// The repository's own `.git`, canonical.
    git_folder: PathBuf,
    /// The object folder git fetched into, under the app's own data.
    objects: PathBuf,
    reference: Option<Reference>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Reference {
    /// What the ref must still be at; absent, it must not be there.
    before: Option<String>,
    branch: String,
    /// The line git wrote to its own reflog for this fetch; absent, the repository keeps none.
    log: Option<String>,
    tip: String,
}

/// How a file is opened in a folder that is held.
#[derive(Clone, Copy, PartialEq)]
enum How {
    Append,
    /// A new file only.
    Create,
    Read,
}

fn refused() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "not a plain place in the repository",
    )
}

#[cfg(unix)]
mod held {
    use super::{refused, How};
    use crate::fs::confined::{open_dir, openat, traverse, SEARCH};
    use std::ffi::{CString, OsStr};
    use std::fs::File;
    use std::io;
    use std::os::fd::{AsRawFd, OwnedFd};
    use std::path::Path;

    pub struct Folder(OwnedFd);

    fn c_name(name: &str) -> io::Result<CString> {
        CString::new(name).map_err(|_| refused())
    }

    impl Folder {
        pub fn root(path: &Path) -> io::Result<Folder> {
            open_dir(&[path.to_path_buf()], path, false).map(Folder)
        }

        /// The folder `name` in this one, made when it is missing and `make`.
        pub fn below(self, name: &str, make: bool) -> io::Result<Folder> {
            let open = || traverse(self.0.as_raw_fd(), OsStr::new(name), SEARCH).map(Folder);

            match open() {
                Err(error) if make && error.kind() == io::ErrorKind::NotFound => {
                    let c_name = c_name(name)?;

                    // SAFETY: `c_name` is NUL-terminated and the folder is open. A folder made meanwhile is opened like any other.
                    unsafe { libc::mkdirat(self.0.as_raw_fd(), c_name.as_ptr(), 0o777) };

                    open()
                }
                opened => opened,
            }
        }

        pub fn open(&self, name: &str, how: How) -> io::Result<File> {
            // Non-blocking, so a pipe with that name cannot hang the open.
            let flags = match how {
                How::Append => libc::O_WRONLY | libc::O_APPEND | libc::O_CREAT | libc::O_NONBLOCK,
                How::Create => libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
                How::Read => libc::O_RDONLY | libc::O_NONBLOCK,
            };

            openat(self.0.as_raw_fd(), OsStr::new(name), flags).map(File::from)
        }

        pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
            let (from, to) = (c_name(from)?, c_name(to)?);
            let folder = self.0.as_raw_fd();

            // SAFETY: both names are NUL-terminated and the folder is open.
            if unsafe { libc::renameat(folder, from.as_ptr(), folder, to.as_ptr()) } == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        }

        pub fn remove(&self, name: &str) {
            if let Ok(name) = c_name(name) {
                // SAFETY: as above. What cannot be removed is a file of ours left behind, which git's own upkeep takes away.
                unsafe { libc::unlinkat(self.0.as_raw_fd(), name.as_ptr(), 0) };
            }
        }

        /// Takes away a folder with nothing in it, which a deleted ref below it leaves (`develop/x`, where the ref is now `develop`), as git does.
        /// Anything else with that name stays, and is judged when it is opened.
        pub fn remove_empty(&self, name: &str) {
            if let Ok(name) = c_name(name) {
                // SAFETY: as above.
                unsafe { libc::unlinkat(self.0.as_raw_fd(), name.as_ptr(), libc::AT_REMOVEDIR) };
            }
        }
    }
}

#[cfg(windows)]
mod held {
    use super::{refused, How};
    use std::fs::{self, File, OpenOptions};
    use std::io;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::path::{Path, PathBuf};

    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    /// Windows opens by path alone. While these handles are open, which do not share deletion, no folder on the way can be renamed or removed,
    /// so none can become a link either.
    pub struct Folder {
        handles: Vec<File>,
        path: PathBuf,
    }

    fn hold(path: &Path) -> io::Result<File> {
        let folder = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let found = folder.metadata()?;

        if found.is_dir() && found.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
            Ok(folder)
        } else {
            Err(refused())
        }
    }

    impl Folder {
        pub fn root(path: &Path) -> io::Result<Folder> {
            Ok(Folder {
                handles: vec![hold(path)?],
                path: fs::canonicalize(path)?,
            })
        }

        /// The folder `name` in this one, made when it is missing and `make`.
        pub fn below(mut self, name: &str, make: bool) -> io::Result<Folder> {
            let path = self.path.join(name);
            let folder = match hold(&path) {
                Err(error) if make && error.kind() == io::ErrorKind::NotFound => {
                    let _ = fs::create_dir(&path);

                    hold(&path)?
                }
                opened => opened?,
            };

            self.handles.push(folder);

            Ok(Folder {
                handles: self.handles,
                path,
            })
        }

        pub fn open(&self, name: &str, how: How) -> io::Result<File> {
            let mut options = OpenOptions::new();

            options
                .read(how == How::Read)
                .append(how == How::Append)
                .create(how == How::Append)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);

            if how == How::Create {
                options.write(true).create_new(true);
            }

            options.open(self.path.join(name))
        }

        pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
            fs::rename(self.path.join(from), self.path.join(to))
        }

        pub fn remove(&self, name: &str) {
            let _ = fs::remove_file(self.path.join(name));
        }

        /// As on the other systems: a folder with nothing in it goes, and anything else stays.
        pub fn remove_empty(&self, name: &str) {
            let _ = fs::remove_dir(self.path.join(name));
        }
    }
}

use held::Folder;

/// The bytes of the file `name`, or `None` when there is none. A link, a pipe or a folder is refused.
fn bytes_of(folder: &Folder, name: &str) -> io::Result<Option<Vec<u8>>> {
    let file = match folder.open(name, How::Read) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        opened => opened?,
    };

    if !file.metadata()?.is_file() {
        return Err(refused());
    }

    let mut bytes = Vec::new();

    file.take(READ_MAX_BYTES).read_to_end(&mut bytes)?;

    Ok(Some(bytes))
}

/// `pack-<hex>.<ext>`, the only names git gives a finished pack.
fn is_pack_file(name: &str) -> bool {
    name.strip_prefix("pack-")
        .and_then(|rest| rest.split_once('.'))
        .is_some_and(|(hash, extension)| {
            is_oid(hash) && matches!(extension, "idx" | "pack" | "rev")
        })
}

fn is_oid(text: &str) -> bool {
    matches!(text.len(), 40 | 64)
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Copies the finished packs in, the index of each last: git takes a pack for there once it sees that.
fn place_packs(git: &Path, objects: &Path) -> io::Result<()> {
    let mut names: Vec<String> = match std::fs::read_dir(objects.join("pack")) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        listed => listed?
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .filter(|name| is_pack_file(name))
            .collect(),
    };

    if names.is_empty() {
        return Ok(());
    }

    names.sort_by_key(|name| name.ends_with(".idx"));

    let folder = Folder::root(git)?
        .below("objects", false)?
        .below("pack", true)?;
    // A name git's own upkeep takes away, should this stop halfway.
    let temp = format!("tmp_{}", staged_name());

    for name in names {
        match folder.open(&name, How::Read) {
            // The name is the hash of what is in it.
            Ok(file) if file.metadata()?.is_file() => continue,
            Ok(_) => return Err(refused()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }

        let copied = File::open(objects.join("pack").join(&name)).and_then(|mut from| {
            let mut to = folder.open(&temp, How::Create)?;

            io::copy(&mut from, &mut to)?;

            #[cfg(unix)]
            to.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o444))?;

            to.sync_all()
        });

        if let Err(error) = copied.and_then(|()| folder.rename(&temp, &name)) {
            folder.remove(&temp);

            return Err(error);
        }
    }

    Ok(())
}

/// The commit the packed list has for `name`. A ref in the way, one that is a folder of the other, is refused as git refuses it. Read as bytes:
/// another ref's name need not be text.
fn packed(git: &Path, name: &str) -> io::Result<Option<Vec<u8>>> {
    let listing = bytes_of(&Folder::root(git)?, "packed-refs")?.unwrap_or_default();
    let name = name.as_bytes();
    let mut found = None;

    for line in listing.split(|byte| *byte == b'\n') {
        let Some(space) = line.iter().position(|byte| *byte == b' ') else {
            continue;
        };
        let (oid, other) = (&line[..space], &line[space + 1..]);

        if other == name {
            found = Some(oid.to_vec());
        } else if is_below(other, name) || is_below(name, other) {
            return Err(refused());
        }
    }

    Ok(found)
}

fn is_below(name: &[u8], folder: &[u8]) -> bool {
    name.strip_prefix(folder)
        .is_some_and(|rest| rest.starts_with(b"/"))
}

/// The folder of the ref or its log, below `git`, and the ref's last part.
fn folder_of<'a>(git: &Path, top: &[&str], branch: &'a str) -> io::Result<(Folder, &'a str)> {
    let (folders, leaf) = branch
        .rsplit_once('/')
        .map_or((None, branch), |(folders, leaf)| (Some(folders), leaf));
    let mut folder = Folder::root(git)?;

    for name in top
        .iter()
        .copied()
        .chain(["refs", "remotes", "origin"])
        .chain(folders.into_iter().flat_map(|folders| folders.split('/')))
    {
        folder = folder.below(name, true)?;
    }

    Ok((folder, leaf))
}

fn append_log(git: &Path, branch: &str, line: &str) -> io::Result<()> {
    let (folder, leaf) = folder_of(git, &["logs"], branch)?;

    folder.remove_empty(leaf);

    let mut file = folder.open(leaf, How::Append)?;

    // Another name of the file could be one outside the repository.
    if !file.metadata()?.is_file() || file_has_other_names(&file)? {
        return Err(refused());
    }

    file.write_all(format!("{line}\n").as_bytes())
}

/// Moves the ref under git's own lock file for it. `false`: it is not at `before` any more, or somebody holds the lock.
fn move_ref(git: &Path, reference: &Reference) -> io::Result<bool> {
    let name = format!("{TRACKING}{}", reference.branch);
    let in_list = packed(git, &name)?;
    let (folder, leaf) = folder_of(git, &[], &reference.branch)?;
    let lock = format!("{leaf}.lock");
    let mut file = match folder.open(&lock, How::Create) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok(false),
        opened => opened?,
    };
    let moved = (|| {
        folder.remove_empty(leaf);

        let now = bytes_of(&folder, leaf)?
            .map(|bytes| bytes.trim_ascii_end().to_vec())
            .or(in_list);

        if now.as_deref() != reference.before.as_deref().map(str::as_bytes) {
            return Ok(false);
        }

        file.write_all(format!("{}\n", reference.tip).as_bytes())?;
        file.sync_all()?;
        drop(file);

        // As git does: the log first, then the ref.
        if let Some(line) = &reference.log {
            append_log(git, &reference.branch, line)?;
        }

        folder.rename(&lock, leaf)?;

        Ok(true)
    })();

    if !matches!(moved, Ok(true)) {
        folder.remove(&lock);
    }

    moved
}

/// Whether the parts of a request are ones the desktop makes: a branch git takes, commit ids, one line of a log.
fn is_plain(reference: &Reference) -> bool {
    let is_part = |part: &str| {
        !part.is_empty()
            && !part.starts_with('.')
            && !part.ends_with('.')
            && !part.ends_with(".lock")
            && !part
                .chars()
                .any(|character| character.is_control() || matches!(character, '\\' | ':'))
    };

    reference.branch.split('/').all(is_part)
        && is_oid(&reference.tip)
        && reference.before.as_deref().is_none_or(is_oid)
        && reference
            .log
            .as_deref()
            .is_none_or(|line| !line.contains(['\n', '\0']))
}

/// Places the packs, then moves the ref when one is named. `false`: the packs are there and the ref is somebody else's to say, since it moved or
/// is being moved. An error is a fixed phrase.
pub fn receive(request: &str) -> Result<bool, String> {
    let request: Request = serde_json::from_str(request).map_err(|_| "not a request".to_owned())?;

    if request
        .reference
        .as_ref()
        .is_some_and(|reference| !is_plain(reference))
    {
        return Err("not a request".to_owned());
    }

    place_packs(&request.git_folder, &request.objects)
        .and_then(|()| {
            request.reference.as_ref().map_or(Ok(true), |reference| {
                move_ref(&request.git_folder, reference)
            })
        })
        .map_err(|_| "the repository could not take what was fetched".to_owned())
}

#[cfg(test)]
mod tests;
