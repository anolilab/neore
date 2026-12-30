//! OpenCode's database as it was at one moment, read while OpenCode writes to it, with nothing written and no lock taken.
//!
//! SQLite's own ways do not do for a file that is another program's. Its read-only mode makes or changes `-shm`, takes locks there and holds a
//! checkpoint back; `immutable=1` takes no lock, but does not see the write-ahead log (`-wal`) and does not notice pages that change under it. So SQLite gets
//! its pages from here ([`Snapshot::page_at`]): the newest committed version of a page from the log, else the one in the database. The files are
//! opened for reading alone, and every call of SQLite that would write, lock or open another file is refused (`vfs.rs`).
//!
//! What was read holds only if [`Snapshot::is_whole`] says so afterwards. A page in the database is overwritten only by a checkpoint, with a page that was
//! committed to the log first, and the log begins anew only after a checkpoint of all of it. Both can be seen.
//!
//! The forms are SQLite's: <https://www.sqlite.org/fileformat2.html>, sections 1.3 (the database's header) and 4 (the log).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs::{File, Metadata};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use super::super::{Stop, Stopped};

/// Of the database's header: it holds the size of a page and whether there is a write-ahead log.
const HEADER: usize = 100;
const MAGIC: &[u8] = b"SQLite format 3\0";
/// Where the header says which kind of journal is used, once for writing and once for reading.
const JOURNAL_KINDS: [u64; 2] = [18, 19];
const ROLLBACK: u8 = 1;
const WRITE_AHEAD: u8 = 2;

const LOG_HEADER: usize = 32;
const FRAME_HEADER: usize = 24;
const LOG_FORM: u32 = 3_007_000;

/// Why a database gave no answer.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Failed {
    /// It is no database this can read, or could not be opened.
    Unreadable,
    /// OpenCode changed what was read meanwhile: another try sees it whole.
    Changed,
    Stopped(Stopped),
}

impl From<Stopped> for Failed {
    fn from(stopped: Stopped) -> Failed {
        Failed::Stopped(stopped)
    }
}

/// How a database, or its log, is opened: confined and shared like every log ([`crate::fs::open_shared`]).
type Open<'a> = &'a dyn Fn(&Path) -> io::Result<File>;

/// What tells a file that was not written to since.
#[derive(Clone, PartialEq, Eq)]
struct Stamp {
    /// The file itself, whatever its name is now.
    file: [u64; 2],
    size: u64,
    changed: [i64; 4],
}

impl Stamp {
    #[cfg(unix)]
    fn of(metadata: &Metadata) -> Stamp {
        use std::os::unix::fs::MetadataExt;

        Stamp {
            file: [metadata.dev(), metadata.ino()],
            size: metadata.len(),
            changed: [
                metadata.mtime(),
                metadata.mtime_nsec(),
                metadata.ctime(),
                metadata.ctime_nsec(),
            ],
        }
    }

    #[cfg(windows)]
    fn of(metadata: &Metadata) -> Stamp {
        use std::os::windows::fs::MetadataExt;

        Stamp {
            file: [metadata.creation_time(), 0],
            size: metadata.len(),
            changed: [
                i64::try_from(metadata.last_write_time()).unwrap_or(0),
                0,
                0,
                0,
            ],
        }
    }
}

/// The write-ahead log: which frame holds the newest committed version of each page.
struct Log {
    file: File,
    header: [u8; LOG_HEADER],
    /// Where the page begins in the file.
    pages: HashMap<u32, u64>,
    /// How many pages the database has with the log. 0: no commit is in it.
    size: u32,
    /// Where the frames were followed to.
    end: Cursor,
}

/// How far the frames were followed. Each one's checksum goes on from the last.
#[derive(Clone, Copy)]
struct Cursor {
    at: u64,
    sum: [u32; 2],
}

/// One frame of the log that belongs to the present round of it.
struct Frame {
    page: u32,
    /// How many pages the database has after the commit this frame ends. 0: it ends none.
    commit: u32,
}

impl Log {
    /// The log as it is, or `None` for one that holds nothing.
    fn read(file: File, page_size: &mut Option<u32>, stop: &Stop) -> Result<Option<Log>, Failed> {
        let Some(header) = log_header(&file)? else {
            return Ok(None);
        };
        let size = word(&header, 8);

        // Pages of another size are not of this database.
        if *page_size.get_or_insert(size) != size {
            return Err(Failed::Unreadable);
        }

        let mut log = Log {
            file,
            header,
            pages: HashMap::new(),
            size: 0,
            end: Cursor {
                at: LOG_HEADER as u64,
                sum: [word(&header, 24), word(&header, 28)],
            },
        };
        let mut open = Vec::new();
        let mut buffer = vec![0; FRAME_HEADER + size as usize];
        // Frames after the last commit may still be committed, or written over once they are taken back. Both have to be seen as later ones.
        let mut committed = log.end;

        while let Some(frame) = log.next(&mut buffer, stop)? {
            open.push((frame.page, log.end.at - u64::from(size)));

            if frame.commit > 0 {
                log.pages.extend(open.drain(..));
                log.size = frame.commit;
                committed = log.end;
            }
        }

        log.end = committed;

        Ok(Some(log))
    }

    /// The frame after the last one seen. `None` where the log ends: at the end of the file, at what is left of an earlier round, and at a frame that is still
    /// being written.
    fn next(&mut self, buffer: &mut [u8], stop: &Stop) -> Result<Option<Frame>, Failed> {
        stop.check()?;

        let is_big = self.header[3] & 1 == 1;

        if !is_filled(&self.file, buffer, self.end.at)? || buffer[8..16] != self.header[16..24] {
            return Ok(None);
        }

        let sum = checksum(is_big, self.end.sum, &buffer[..8]);
        let sum = checksum(is_big, sum, &buffer[FRAME_HEADER..]);

        if sum != [word(buffer, 16), word(buffer, 20)] || word(buffer, 0) == 0 {
            return Ok(None);
        }

        self.end = Cursor {
            at: self.end.at + buffer.len() as u64,
            sum,
        };

        Ok(Some(Frame {
            page: word(buffer, 0),
            commit: word(buffer, 4),
        }))
    }

    /// Whether the frames that were seen are still there: a log that began anew has another header.
    fn is_same(&self, file: &File) -> Result<bool, Failed> {
        Ok(log_header(file)? == Some(self.header))
    }
}

/// The header of a log, if it has one that was written whole.
fn log_header(file: &File) -> Result<Option<[u8; LOG_HEADER]>, Failed> {
    let mut header = [0; LOG_HEADER];

    if !is_filled(file, &mut header, 0)? {
        return Ok(None);
    }

    let magic = word(&header, 0);
    let is_ours = magic & !1 == 0x377f_0682
        && word(&header, 4) == LOG_FORM
        && is_page_size(word(&header, 8))
        && checksum(magic & 1 == 1, [0; 2], &header[..24])
            == [word(&header, 24), word(&header, 28)];

    Ok(is_ours.then_some(header))
}

fn is_page_size(size: u32) -> bool {
    size.is_power_of_two() && (512..=65_536).contains(&size)
}

/// The number at `at`, as SQLite writes them.
fn word(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn checksum(is_big: bool, [mut a, mut b]: [u32; 2], bytes: &[u8]) -> [u32; 2] {
    let number = if is_big {
        u32::from_be_bytes
    } else {
        u32::from_le_bytes
    };

    for [c, d, e, f, g, h, i, j] in bytes.as_chunks::<8>().0 {
        a = a.wrapping_add(number([*c, *d, *e, *f])).wrapping_add(b);
        b = b.wrapping_add(number([*g, *h, *i, *j])).wrapping_add(a);
    }

    [a, b]
}

/// Fills `buffer` from `at`, without a position two readers could share.
fn read_at(file: &File, mut buffer: &mut [u8], mut at: u64) -> io::Result<()> {
    while !buffer.is_empty() {
        #[cfg(unix)]
        let read = std::os::unix::fs::FileExt::read_at(file, buffer, at);
        #[cfg(windows)]
        let read = std::os::windows::fs::FileExt::seek_read(file, buffer, at);

        match read {
            Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
            Ok(count) => {
                buffer = &mut buffer[count..];
                at += count as u64;
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }

    Ok(())
}

/// [`read_at`] of a log. False: it ends before. Any other fault is none of the log's end, and what comes after it may be newer.
fn is_filled(file: &File, buffer: &mut [u8], at: u64) -> Result<bool, Failed> {
    match read_at(file, buffer, at) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => Ok(false),
        Err(_) => Err(Failed::Unreadable),
    }
}

/// The most of a database and of its log that is read.
#[derive(Clone, Copy)]
pub(super) struct Sizes {
    pub(super) database: u64,
    pub(super) log: u64,
}

pub(super) struct Snapshot {
    path: PathBuf,
    log_path: PathBuf,
    file: File,
    stamp: Stamp,
    /// Whether the time of a later write could not be told from that of the last one before.
    is_fresh: bool,
    log: Option<Log>,
    page_size: u32,
    /// In bytes, with what the log adds.
    size: u64,
    /// The pages that were read from the database itself.
    read: RefCell<HashSet<u32>>,
}

impl Snapshot {
    /// The database at `path` as it is now. `Ok(None)`: it is an empty file, and holds nothing.
    pub(super) fn take(
        path: &Path,
        open: Open,
        sizes: Sizes,
        stop: &Stop,
    ) -> Result<Option<Snapshot>, Failed> {
        /// Some volumes keep the time of a write to two seconds only.
        const COARSEST: Duration = Duration::from_secs(2);

        let log_path = log_path(path);
        // The database first: whatever a checkpoint does to it from here on shows in its stamp.
        let file = open(path).map_err(|_| Failed::Unreadable)?;
        let metadata = file.metadata().map_err(|_| Failed::Unreadable)?;
        let is_fresh = metadata.modified().map_or(true, |at| {
            SystemTime::now()
                .duration_since(at)
                .map_or(true, |since| since < COARSEST)
        });
        let log_file = match open(&log_path) {
            Ok(file) => Some(file),
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(_) => return Err(Failed::Unreadable),
        };
        let is_too_large = |file: &File, most| {
            file.metadata().map_or(true, |metadata| {
                !metadata.is_file() || metadata.len() > most
            })
        };

        if is_too_large(&file, sizes.database)
            || log_file
                .as_ref()
                .is_some_and(|file| is_too_large(file, sizes.log))
        {
            return Err(Failed::Unreadable);
        }

        let mut page_size = if metadata.len() == 0 {
            None
        } else {
            Some(page_size_of(&file)?)
        };
        let log = match log_file {
            Some(file) => Log::read(file, &mut page_size, stop)?,
            None => None,
        };
        let of_log = log.as_ref().map_or(0, |log| log.size);
        let (Some(page_size), size) = (
            page_size,
            if of_log > 0 {
                u64::from(of_log) * u64::from(page_size.unwrap_or(0))
            } else {
                metadata.len()
            },
        ) else {
            return Ok(None);
        };

        Ok((size > 0).then(|| Snapshot {
            path: path.to_owned(),
            log_path,
            stamp: Stamp::of(&metadata),
            is_fresh,
            file,
            log,
            page_size,
            size,
            read: RefCell::default(),
        }))
    }

    /// In bytes.
    pub(super) fn size(&self) -> u64 {
        self.size
    }

    /// Whether everything that was read is of one moment. Ask it after the last read.
    pub(super) fn is_whole(&self, open: Open, stop: &Stop) -> Result<bool, Failed> {
        let Ok(now) = open(&self.path).and_then(|file| file.metadata()) else {
            return Ok(false);
        };
        let now = Stamp::of(&now);

        // Another file took its place, and the log may have been that one's.
        if now.file != self.stamp.file {
            return Ok(false);
        }

        // Windows notes the time of a write late, so there only a database without a log is judged by it: its last writer has closed it.
        let is_told = cfg!(unix) && !self.is_fresh;

        if now == self.stamp && (is_told || self.log.is_none()) {
            let is_log_there = match &self.log {
                Some(log) => log.is_same(&log.file)?,
                // One that is there by now was begun after the last write to the database was noted, or that write would show.
                None => is_told || !self.has_log(open),
            };

            return Ok(is_log_there);
        }

        // A checkpoint may have written to the database. It wrote only what is in the log, if that is still the same round.
        let (Some(log), Ok(file)) = (&self.log, open(&self.log_path)) else {
            return Ok(false);
        };

        if !log.is_same(&file)? {
            return Ok(false);
        }

        let mut later = Log {
            file,
            header: log.header,
            pages: HashMap::new(),
            size: 0,
            end: log.end,
        };
        let mut buffer = vec![0; FRAME_HEADER + self.page_size as usize];
        let read = self.read.borrow();

        let mut is_touched = false;

        // Only what is committed is ever written to the database.
        while let Some(frame) = later.next(&mut buffer, stop)? {
            is_touched |= read.contains(&frame.page);

            if is_touched && frame.commit > 0 {
                return Ok(false);
            }
        }

        // It may have begun anew while the frames were looked at.
        log.is_same(&later.file)
    }

    fn has_log(&self, open: Open) -> bool {
        match open(&self.log_path) {
            Ok(file) => file.metadata().map_or(true, |metadata| metadata.len() > 0),
            Err(error) => error.kind() != ErrorKind::NotFound,
        }
    }

    /// Fills `buffer` with what the snapshot holds at `at`. False: it ends before, and the rest is zeros.
    pub(super) fn page_at(&self, mut buffer: &mut [u8], mut at: u64) -> io::Result<bool> {
        let page_size = u64::from(self.page_size);

        while !buffer.is_empty() {
            if at >= self.size {
                buffer.fill(0);

                return Ok(false);
            }

            let within = at % page_size;
            let count = buffer.len().min((page_size - within) as usize);
            let (piece, rest) = buffer.split_at_mut(count);
            let page = u32::try_from(at / page_size + 1).map_err(|_| ErrorKind::InvalidData)?;

            match self
                .log
                .as_ref()
                .and_then(|log| Some((log, log.pages.get(&page)?)))
            {
                Some((log, start)) => read_at(&log.file, piece, start + within)?,
                None => {
                    self.read.borrow_mut().insert(page);
                    read_at(&self.file, piece, at)?;
                }
            }

            // SQLite would look for the log itself, and make one.
            for kind in JOURNAL_KINDS {
                if let Some(byte) = kind
                    .checked_sub(at)
                    .and_then(|place| piece.get_mut(place as usize))
                {
                    *byte = ROLLBACK;
                }
            }

            at += count as u64;
            buffer = rest;
        }

        Ok(true)
    }
}

/// `-wal` beside the database.
pub(super) fn log_path(database: &Path) -> PathBuf {
    let mut path = database.as_os_str().to_owned();

    path.push("-wal");
    path.into()
}

/// The size of a page, if the file is a database with a write-ahead log, as OpenCode sets it at every start. In any other the pages change without a sign.
fn page_size_of(file: &File) -> Result<u32, Failed> {
    let mut header = [0; HEADER];

    read_at(file, &mut header, 0).map_err(|_| Failed::Unreadable)?;

    let size = match u32::from(u16::from_be_bytes([header[16], header[17]])) {
        1 => 65_536,
        size => size,
    };
    let is_ours = header.starts_with(MAGIC)
        && is_page_size(size)
        && JOURNAL_KINDS.map(|at| header[at as usize]) == [WRITE_AHEAD; 2];

    is_ours.then_some(size).ok_or(Failed::Unreadable)
}

#[cfg(test)]
#[path = "snapshot_tests.rs"]
mod tests;
