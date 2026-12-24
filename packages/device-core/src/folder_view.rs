//! A read-only view of one folder: its tree, a file's contents and a search by file name.
//!
//! This half imports nothing of pairing, envelopes, approvals or the keychain (as `actions.rs`), so the headless host
//! can build the same code. WHO may look is decided by the caller (`engine/folder_files.rs` checks a signed ticket, an
//! open session and the folder's switch); this module only makes sure that what it opens is a regular file or folder
//! inside the root it is given, and nothing that holds a credential.
//!
//! The root is a parameter and the path is always relative. The path is judged on its text before any system call
//! ([`check_relative`]: no `..`, no empty segment, no `:` which would open a Windows data stream or name a drive, no
//! backslash, no NUL), then walked from the canonical root one component at a time without following a link
//! (`fs::open_confined`), and the OPEN handle is looked at, not the name: a regular file, with no other name. A hard link
//! to a key file passes every name list and `O_NOFOLLOW`, so a count of names above one is refused.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::fs;
use crate::media::{self, Kind as MediaKind};
use crate::secret_names::is_secret_name;
#[cfg(windows)]
use crate::secret_names::is_secret_path;

/// The longest relative path taken, in bytes.
pub const MAX_PATH_BYTES: usize = 1024;
/// Entries one page of a folder holds at most.
pub const MAX_PAGE: usize = fs::MAX_PAGE_ENTRIES;
/// Text shown from a file: the first MiB, with a notice when the file is longer.
pub const TEXT_CAP: u64 = 1024 * 1024;
/// An image shown whole, and a PDF: what an agent's reply may attach (`media.rs`).
pub const IMAGE_CAP: u64 = media::MAX_INLINE_IMAGE_BYTES;
pub const PDF_CAP: u64 = media::MAX_UPLOAD_BYTES;
/// How much of a file decides whether it is text: a NUL in these bytes makes it binary.
/// The largest file a person can save a copy of: its bytes go through the window that asked.
pub const SAVE_CAP: u64 = 64 * 1024 * 1024;
const HEAD_BYTES: usize = 8192;
/// A name search stops at these.
const SEARCH_ENTRY_BUDGET: usize = 20_000;
const SEARCH_DEPTH: usize = 12;
const SEARCH_TIME: Duration = Duration::from_secs(3);
pub const MAX_SEARCH_HITS: usize = 50;
pub const MAX_QUERY_BYTES: usize = 128;
/// Folders a search does not enter (nor lists a hit from).
const SKIPPED_FOLDERS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".venv",
    ".git",
];

/// Why something was not shown. Fixed words: the page maps each to its own text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// A path that is not a plain relative path inside the folder.
    Path,
    /// A name on the list of credential files ([`crate::secret_names`]).
    Secret,
    NotFound,
    /// A link, a device, a pipe, a folder where a file was asked for, or a file the folder's owner cannot read.
    Unreadable,
    /// A file with another name (a hard link).
    HardLinked,
    TooLarge,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewKind {
    Text,
    Image,
    Pdf,
    Binary,
    /// The whole file, for a copy ([`read_whole`]).
    Whole,
    Refused,
}

/// One file read. `bytes` is filled only for `text`, `image`, `pdf` and `whole`, and never serialised: the caller hands the
/// bytes on separately from this description.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRead {
    #[serde(skip)]
    pub bytes: Vec<u8>,
    pub kind: ViewKind,
    pub mime: Option<&'static str>,
    pub reason: Option<Reason>,
    pub size: u64,
    /// Text only: the file is longer than what `bytes` holds.
    pub truncated: bool,
}

impl FileRead {
    pub(crate) fn refused(reason: Reason, size: u64) -> Self {
        FileRead {
            bytes: Vec::new(),
            kind: ViewKind::Refused,
            mime: None,
            reason: Some(reason),
            size,
            truncated: false,
        }
    }

    fn binary(size: u64) -> Self {
        FileRead {
            bytes: Vec::new(),
            kind: ViewKind::Binary,
            mime: None,
            reason: None,
            size,
            truncated: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    File,
    Dir,
    Link,
    Other,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// Set to `secret` for a name on the credential list: listed, never opened.
    pub hidden: Option<Reason>,
    pub kind: EntryKind,
    pub name: String,
    pub size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListPage {
    pub entries: Vec<Entry>,
    /// Pass back as `after` for the next page.
    pub next: Option<String>,
    /// The folder had more entries than one listing reads.
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHits {
    pub paths: Vec<String>,
    /// The walk stopped at its entry, depth or time budget, or at the hit limit.
    pub truncated: bool,
}

/// The segments of a relative path, or why it is not one. An empty path is the root (an empty list).
pub fn check_relative(rel: &str) -> Result<Vec<&str>, Reason> {
    if rel.is_empty() {
        return Ok(Vec::new());
    }

    if rel.len() > MAX_PATH_BYTES || rel.contains(['\0', '\\', ':']) {
        return Err(Reason::Path);
    }

    let segments: Vec<&str> = rel.split('/').collect();

    if segments
        .iter()
        .any(|segment| segment.is_empty() || *segment == "." || *segment == "..")
    {
        return Err(Reason::Path);
    }

    // NTFS opens `GIT~1` and `CREDEN~1.JSO` as the long names they stand for, which the list of credential names cannot see in
    // the request: a short name is refused outright on Windows.
    if cfg!(windows) && segments.iter().any(|segment| is_short_name(segment)) {
        return Err(Reason::Path);
    }

    Ok(segments)
}

/// Whether a segment has the `~<digit>` of an 8.3 short name.
fn is_short_name(segment: &str) -> bool {
    segment
        .as_bytes()
        .windows(2)
        .any(|pair| pair[0] == b'~' && pair[1].is_ascii_digit())
}

/// The canonical root and the path below it, both only text work and one `canonicalize` of the root.
fn locate(root: &Path, rel: &str) -> Result<(Vec<PathBuf>, PathBuf), Reason> {
    let segments = check_relative(rel)?;

    if segments.iter().any(|segment| is_secret_name(segment)) {
        return Err(Reason::Secret);
    }

    let roots = fs::canonical_roots(&[root.to_string_lossy().into_owned()]);
    let Some(canonical) = roots.first() else {
        return Err(Reason::NotFound);
    };
    let path = segments
        .iter()
        .fold(canonical.clone(), |path, segment| path.join(segment));

    Ok((roots, path))
}

fn open_error(error: &std::io::Error) -> Reason {
    if error.kind() == std::io::ErrorKind::NotFound {
        Reason::NotFound
    } else {
        Reason::Unreadable
    }
}

/// Whether the file has another name. A hard link to a file outside the folder, or to a key file, passes the name
/// lists and the link-free walk, and only the count of names on the open handle shows it.
#[cfg(unix)]
fn hard_linked(_file: &File, meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;

    meta.nlink() > 1
}

#[cfg(windows)]
fn hard_linked(file: &File, _meta: &std::fs::Metadata) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };

    // SAFETY: an all-zero value is a valid out-parameter.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: the handle is open and `info` is the structure the call fills.
    let read = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };

    // A count that cannot be read is not "one".
    read == 0 || info.nNumberOfLinks > 1
}

/// Whether the file the open handle really is sits under a secret name. Windows opens `CREDEN~1.JSO` and `GIT~1` through the
/// short names of NTFS, which the request's own text does not show: the real path of the handle does. A path that cannot be read
/// or does not lie under the root counts as secret. Elsewhere the names a request spells are the names the walk opened.
#[cfg(windows)]
fn names_a_secret(file: &File, roots: &[PathBuf]) -> bool {
    let Ok(real) = fs::handle_path(file) else {
        return true;
    };
    let Some(below) = roots.iter().find_map(|root| real.strip_prefix(root).ok()) else {
        return true;
    };

    is_secret_path(&below.to_string_lossy().replace('\\', "/"))
}

#[cfg(not(windows))]
fn names_a_secret(_file: &File, _roots: &[PathBuf]) -> bool {
    false
}

/// One page of the folder at `rel` (`""` is the root), name-sorted, after the name `after`.
pub fn list(root: &Path, rel: &str, after: Option<&str>, limit: usize) -> Result<ListPage, Reason> {
    let (roots, path) = locate(root, rel)?;
    let limit = limit.clamp(1, MAX_PAGE);
    let (entries, next, truncated) =
        fs::page_entries(&roots, &path, after, limit).map_err(|_| Reason::Unreadable)?;

    Ok(ListPage {
        entries: entries
            .into_iter()
            .map(|(name, kind, size)| Entry {
                hidden: is_secret_name(&name).then_some(Reason::Secret),
                kind: entry_kind(kind),
                name,
                size,
            })
            .collect(),
        next,
        truncated,
    })
}

fn entry_kind(kind: &str) -> EntryKind {
    match kind {
        "file" => EntryKind::File,
        "dir" => EntryKind::Dir,
        "symlink" => EntryKind::Link,
        _ => EntryKind::Other,
    }
}

/// Reads up to `limit` bytes more of `file` onto `bytes`.
fn read_more(file: &mut File, bytes: &mut Vec<u8>, limit: u64) -> std::io::Result<()> {
    file.take(limit).read_to_end(bytes).map(|_| ())
}

/// The file at `rel`, as text, an image, a PDF, or only a description of it.
pub fn read(root: &Path, rel: &str) -> FileRead {
    match read_checked(root, rel) {
        Ok(read) => read,
        Err(reason) => FileRead::refused(reason, 0),
    }
}

/// The regular file at `rel`, opened inside the folder and judged: not a link, not a second name of another file, not a
/// credential file. Every read of a file's content starts here.
fn open_judged(root: &Path, rel: &str) -> Result<(File, String, u64), Reason> {
    if rel.is_empty() {
        return Err(Reason::Path);
    }

    let (roots, path) = locate(root, rel)?;
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(Reason::Path)?
        .to_owned();
    let file = fs::open_confined(&roots, &path).map_err(|error| open_error(&error))?;
    let meta = file.metadata().map_err(|_| Reason::Unreadable)?;

    if !meta.is_file() {
        return Err(Reason::Unreadable);
    }

    if hard_linked(&file, &meta) {
        return Err(Reason::HardLinked);
    }

    if names_a_secret(&file, &roots) {
        return Err(Reason::Secret);
    }

    Ok((file, name, meta.len()))
}

/// Every byte of the file at `rel`, whatever it holds, for a copy the person saves. The view's own checks, and no cut: a file
/// past [`SAVE_CAP`] is refused whole.
pub fn read_whole(root: &Path, rel: &str) -> FileRead {
    match read_whole_checked(root, rel) {
        Ok(read) => read,
        Err(reason) => FileRead::refused(reason, 0),
    }
}

fn read_whole_checked(root: &Path, rel: &str) -> Result<FileRead, Reason> {
    let (mut file, _, size) = open_judged(root, rel)?;

    if size > SAVE_CAP {
        return Ok(FileRead::refused(Reason::TooLarge, size));
    }

    let mut bytes = Vec::with_capacity(size as usize);

    // One byte past the cap, so a file that grew since `fstat` is caught instead of cut.
    read_more(&mut file, &mut bytes, SAVE_CAP + 1).map_err(|_| Reason::Unreadable)?;

    if bytes.len() as u64 > SAVE_CAP {
        return Ok(FileRead::refused(Reason::TooLarge, bytes.len() as u64));
    }

    Ok(FileRead {
        kind: ViewKind::Whole,
        mime: None,
        reason: None,
        size: bytes.len() as u64,
        truncated: false,
        bytes,
    })
}

fn read_checked(root: &Path, rel: &str) -> Result<FileRead, Reason> {
    let (mut file, name, size) = open_judged(root, rel)?;
    let mut bytes = Vec::new();

    read_more(&mut file, &mut bytes, HEAD_BYTES as u64).map_err(|_| Reason::Unreadable)?;

    let sniffed = media::classify(&name, &bytes[..bytes.len().min(media::SNIFF_BYTES)]);

    if let Some((mime, kind)) = sniffed {
        let (view, cap) = if kind == MediaKind::Image {
            (ViewKind::Image, IMAGE_CAP)
        } else if mime == "application/pdf" {
            (ViewKind::Pdf, PDF_CAP)
        } else {
            // Text types (txt, md, json) are shown as text below.
            return text(file, bytes, size);
        };

        if size > cap {
            return Ok(FileRead::refused(Reason::TooLarge, size));
        }

        // One byte past the cap, so a file that grew since `fstat` is caught instead of cut.
        let more = (cap + 1).saturating_sub(bytes.len() as u64);

        read_more(&mut file, &mut bytes, more).map_err(|_| Reason::Unreadable)?;

        if bytes.len() as u64 > cap {
            return Ok(FileRead::refused(Reason::TooLarge, bytes.len() as u64));
        }

        return Ok(FileRead {
            kind: view,
            mime: Some(mime),
            reason: None,
            size: bytes.len() as u64,
            truncated: false,
            bytes,
        });
    }

    text(file, bytes, size)
}

/// Text from the first MiB, or a binary description. `bytes` holds what was read so far.
fn text(mut file: File, mut bytes: Vec<u8>, size: u64) -> Result<FileRead, Reason> {
    if bytes[..bytes.len().min(HEAD_BYTES)].contains(&0) {
        return Ok(FileRead::binary(size));
    }

    let more = TEXT_CAP.saturating_sub(bytes.len() as u64);

    read_more(&mut file, &mut bytes, more).map_err(|_| Reason::Unreadable)?;

    // A file longer than the cap, as the open handle says now, not as it was when it was measured.
    let mut probe = [0u8; 1];
    let truncated = bytes.len() as u64 >= TEXT_CAP && file.read(&mut probe).is_ok_and(|n| n > 0);

    match std::str::from_utf8(&bytes) {
        Ok(_) => {}
        // The cut fell inside a multi-byte character: drop the part of it that is there.
        Err(error) if truncated && error.error_len().is_none() => {
            bytes.truncate(error.valid_up_to());
        }
        Err(_) => return Ok(FileRead::binary(size)),
    }

    Ok(FileRead {
        bytes,
        kind: ViewKind::Text,
        mime: Some("text/plain"),
        reason: None,
        size,
        truncated,
    })
}

/// Whether `needle` (lower case) is a subsequence of `name`, ignoring case.
fn is_subsequence(needle: &str, name: &str) -> bool {
    let mut wanted = needle.chars();
    let mut next = wanted.next();

    for letter in name.to_lowercase().chars() {
        if next == Some(letter) {
            next = wanted.next();
        }
    }

    next.is_none()
}

/// Up to [`MAX_SEARCH_HITS`] relative paths whose NAME holds `query` as a case-insensitive subsequence, in a bounded
/// walk (entries, depth and time) that skips build and dependency folders, names on the credential list, and every
/// link (never entered, never listed).
pub fn search_names(root: &Path, query: &str, limit: usize) -> Result<SearchHits, Reason> {
    let query = query.trim().to_lowercase();

    if query.is_empty() || query.len() > MAX_QUERY_BYTES || query.contains('\0') {
        return Err(Reason::Path);
    }

    let (roots, top) = locate(root, "")?;
    let limit = limit.clamp(1, MAX_SEARCH_HITS);
    let started = Instant::now();
    let mut visited = 0usize;
    let mut paths = Vec::new();
    let mut truncated = false;
    // Breadth first: shallow matches come first and a deep tree cannot starve the top.
    let mut queue = std::collections::VecDeque::from([(top, String::new(), 0usize)]);

    while let Some((folder, relative, depth)) = queue.pop_front() {
        let Ok((mut entries, cut)) =
            fs::dir_entries(&roots, &folder, SEARCH_ENTRY_BUDGET.saturating_sub(visited))
        else {
            continue;
        };

        truncated |= cut;
        entries.sort();

        for (name, kind, _) in entries {
            visited += 1;

            if visited >= SEARCH_ENTRY_BUDGET || started.elapsed() > SEARCH_TIME {
                return Ok(SearchHits {
                    paths,
                    truncated: true,
                });
            }

            if is_secret_name(&name) || name.contains(['\0', '\\', ':']) {
                continue;
            }

            let path = if relative.is_empty() {
                name.clone()
            } else {
                format!("{relative}/{name}")
            };

            if kind == "file" && is_subsequence(&query, &name) {
                paths.push(path.clone());

                if paths.len() >= limit {
                    return Ok(SearchHits {
                        paths,
                        truncated: true,
                    });
                }
            }

            if kind == "dir" && !SKIPPED_FOLDERS.contains(&name.as_str()) {
                if depth + 1 > SEARCH_DEPTH {
                    truncated = true;
                } else {
                    queue.push_back((folder.join(&name), path, depth + 1));
                }
            }
        }
    }

    Ok(SearchHits { paths, truncated })
}

#[cfg(all(test, unix))]
mod tests;
