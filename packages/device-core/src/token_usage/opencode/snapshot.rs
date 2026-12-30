//! OpenCode's database as it was at one moment, read while OpenCode writes to it, with nothing written and no lock taken.
//!
//! SQLite's own ways do not do for a file that is another program's. Its read-only mode makes or changes `-shm`, takes locks there and holds a
//! checkpoint back; `immutable=1` takes no lock, but does not see the write-ahead log (`-wal`) and does not notice pages that change under it. So SQLite gets
//! its pages from here ([`Snapshot::page_at`]): the newest committed version of a page from the log, else the one in the database. The files are
//! opened for reading alone, and every call of SQLite that would write, lock or open another file is refused ([`METHODS`]).
//!
//! What was read holds only if [`Snapshot::is_whole`] says so afterwards. A page in the database is overwritten only by a checkpoint, with a page that was
//! committed to the log first, and the log begins anew only after a checkpoint of all of it. Both can be seen.
//!
//! The forms are SQLite's: <https://www.sqlite.org/fileformat2.html>, sections 1.3 (the database's header) and 4 (the log).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::fs::{File, Metadata};
use std::io::{self, ErrorKind};
use std::marker::PhantomData;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

use rusqlite::{ffi, Connection, OpenFlags};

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
    /// Where the frames that were seen end, and the checksum up to there.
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
        let Some(header) = log_header(&file) else {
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

        while let Some(frame) = log.next(&mut buffer, stop)? {
            open.push((frame.page, log.end.at - u64::from(size)));

            if frame.commit > 0 {
                log.pages.extend(open.drain(..));
                log.size = frame.commit;
            }
        }

        Ok(Some(log))
    }

    /// The frame after the last one seen. `None` where the log ends: at the end of the file, at what is left of an earlier round, and at a frame that is still
    /// being written.
    fn next(&mut self, buffer: &mut [u8], stop: &Stop) -> Result<Option<Frame>, Stopped> {
        stop.check()?;

        let is_big = self.header[3] & 1 == 1;

        if read_at(&self.file, buffer, self.end.at).is_err() || buffer[8..16] != self.header[16..24]
        {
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
    fn is_same(&self, file: &File) -> bool {
        log_header(file) == Some(self.header)
    }
}

/// The header of a log, if it has one that was written whole.
fn log_header(file: &File) -> Option<[u8; LOG_HEADER]> {
    let mut header = [0; LOG_HEADER];

    read_at(file, &mut header, 0).ok()?;

    let magic = word(&header, 0);
    let is_ours = magic & !1 == 0x377f_0682
        && word(&header, 4) == LOG_FORM
        && is_page_size(word(&header, 8))
        && checksum(magic & 1 == 1, [0; 2], &header[..24])
            == [word(&header, 24), word(&header, 28)];

    is_ours.then_some(header)
}

fn is_page_size(size: u32) -> bool {
    size.is_power_of_two() && (512..=65_536).contains(&size)
}

/// The number at `at`, as SQLite writes them.
fn word(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn checksum(is_big: bool, [mut a, mut b]: [u32; 2], bytes: &[u8]) -> [u32; 2] {
    let number = |bytes: &[u8]| {
        let bytes = [bytes[0], bytes[1], bytes[2], bytes[3]];

        if is_big {
            u32::from_be_bytes(bytes)
        } else {
            u32::from_le_bytes(bytes)
        }
    };

    for pair in bytes.chunks_exact(8) {
        a = a.wrapping_add(number(&pair[..4])).wrapping_add(b);
        b = b.wrapping_add(number(&pair[4..])).wrapping_add(a);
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

    /// A connection that sees this snapshot, and ends what it does when `stop` says so.
    pub(super) fn connect<'a>(&'a self, stop: &'a Stop<'a>) -> Result<Connected<'a>, Failed> {
        let system = System::register(self)?;
        let connection = Connection::open_with_flags_and_vfs(
            "database",
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            system.name.as_c_str(),
        )
        .map_err(|_| Failed::Unreadable)?;

        /// About a millisecond of work.
        const STEPS: c_int = 10_000;

        // SAFETY: the connection is open, and `Connected` closes it before `stop` can end.
        unsafe {
            ffi::sqlite3_progress_handler(
                connection.handle(),
                STEPS,
                Some(is_stopped),
                ptr::from_ref(stop).cast_mut().cast(),
            );
        }

        // What is sorted stays in memory, and a schema can call nothing but plain functions.
        connection
            .execute_batch(
                "PRAGMA temp_store = MEMORY; PRAGMA trusted_schema = OFF; PRAGMA query_only = ON;",
            )
            .map_err(|_| Failed::Unreadable)?;

        Ok(Connected {
            connection,
            _system: system,
            _snapshot: PhantomData,
        })
    }

    /// Whether everything that was read is of one moment. Ask it after the last read.
    pub(super) fn is_whole(&self, open: Open, stop: &Stop) -> Result<bool, Stopped> {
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
                Some(log) => log.is_same(&log.file),
                // One that is there by now was begun after the last write to the database was noted, or that write would show.
                None => is_told || !self.has_log(open),
            };

            return Ok(is_log_there);
        }

        // A checkpoint may have written to the database. It wrote only what is in the log, if that is still the same round.
        let (Some(log), Ok(file)) = (&self.log, open(&self.log_path)) else {
            return Ok(false);
        };

        if !log.is_same(&file) {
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

        while let Some(frame) = later.next(&mut buffer, stop)? {
            if read.contains(&frame.page) {
                return Ok(false);
            }
        }

        // It may have begun anew while the frames were looked at.
        Ok(log.is_same(&later.file))
    }

    fn has_log(&self, open: Open) -> bool {
        match open(&self.log_path) {
            Ok(file) => file.metadata().map_or(true, |metadata| metadata.len() > 0),
            Err(error) => error.kind() != ErrorKind::NotFound,
        }
    }

    /// Fills `buffer` with what the snapshot holds at `at`. False: it ends before, and the rest is zeros.
    fn page_at(&self, mut buffer: &mut [u8], mut at: u64) -> io::Result<bool> {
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

/// A connection to a snapshot. It is closed before the files it reads are taken away, in the order of the fields.
pub(super) struct Connected<'a> {
    pub(super) connection: Connection,
    _system: System,
    _snapshot: PhantomData<&'a Snapshot>,
}

unsafe extern "C" fn is_stopped(stop: *mut c_void) -> c_int {
    // SAFETY: `connect` gave it a `Stop` that outlives the connection.
    let stop = unsafe { &*stop.cast::<Stop>() };

    c_int::from(stop.check().is_err())
}

/// What SQLite takes for its operating system: one file, which is the snapshot, and nothing else.
struct System {
    vfs: Box<ffi::sqlite3_vfs>,
    name: CString,
}

/// The snapshot as SQLite's open file.
#[repr(C)]
struct OpenFile {
    base: ffi::sqlite3_file,
    snapshot: *const Snapshot,
}

impl System {
    /// `snapshot` has to outlive it: [`Connected`] sees to that.
    fn register(snapshot: &Snapshot) -> Result<System, Failed> {
        static NEXT: AtomicU64 = AtomicU64::new(0);

        let name = CString::new(format!("neore-{}", NEXT.fetch_add(1, Ordering::Relaxed)))
            .map_err(|_| Failed::Unreadable)?;
        let mut vfs = Box::new(ffi::sqlite3_vfs {
            iVersion: 1,
            szOsFile: size_of::<OpenFile>() as c_int,
            mxPathname: 64,
            pNext: ptr::null_mut(),
            zName: name.as_ptr(),
            pAppData: ptr::from_ref(snapshot).cast_mut().cast(),
            xOpen: Some(open_file),
            xDelete: Some(delete_file),
            xAccess: Some(access_file),
            xFullPathname: Some(full_name),
            xDlOpen: None,
            xDlError: None,
            xDlSym: None,
            xDlClose: None,
            xRandomness: Some(randomness),
            xSleep: Some(sleep),
            xCurrentTime: Some(current_time),
            xGetLastError: Some(last_error),
            xCurrentTimeInt64: None,
            xSetSystemCall: None,
            xGetSystemCall: None,
            xNextSystemCall: None,
        });

        // SAFETY: `vfs` and its name live until `drop` unregisters them.
        match unsafe { ffi::sqlite3_vfs_register(&raw mut *vfs, 0) } {
            ffi::SQLITE_OK => Ok(System { vfs, name }),
            _ => Err(Failed::Unreadable),
        }
    }
}

impl Drop for System {
    fn drop(&mut self) {
        // SAFETY: it was registered, and no connection uses it any more.
        unsafe { ffi::sqlite3_vfs_unregister(&raw mut *self.vfs) };
    }
}

/// Version 1 has no shared memory and no mapped file: SQLite cannot even ask for them.
static METHODS: ffi::sqlite3_io_methods = ffi::sqlite3_io_methods {
    iVersion: 1,
    xClose: Some(close),
    xRead: Some(read),
    xWrite: Some(write),
    xTruncate: Some(truncate),
    xSync: Some(sync),
    xFileSize: Some(file_size),
    xLock: Some(no_lock),
    xUnlock: Some(no_lock),
    xCheckReservedLock: Some(is_reserved),
    xFileControl: Some(file_control),
    xSectorSize: Some(sector_size),
    xDeviceCharacteristics: Some(characteristics),
    xShmMap: None,
    xShmLock: None,
    xShmBarrier: None,
    xShmUnmap: None,
    xFetch: None,
    xUnfetch: None,
};

unsafe extern "C" fn open_file(
    vfs: *mut ffi::sqlite3_vfs,
    _name: ffi::sqlite3_filename,
    file: *mut ffi::sqlite3_file,
    flags: c_int,
    out_flags: *mut c_int,
) -> c_int {
    // SAFETY: SQLite gives `szOsFile` bytes for the file, and the system `register` made.
    unsafe {
        // Without methods SQLite does not close it again.
        (*file).pMethods = ptr::null();

        // A journal, a log or a file to sort in would be a file of its own.
        if flags & ffi::SQLITE_OPEN_MAIN_DB == 0 {
            return ffi::SQLITE_CANTOPEN;
        }

        file.cast::<OpenFile>().write(OpenFile {
            base: ffi::sqlite3_file { pMethods: &METHODS },
            snapshot: (*vfs).pAppData.cast(),
        });

        if !out_flags.is_null() {
            *out_flags = ffi::SQLITE_OPEN_MAIN_DB | ffi::SQLITE_OPEN_READONLY;
        }
    }

    ffi::SQLITE_OK
}

unsafe extern "C" fn delete_file(_: *mut ffi::sqlite3_vfs, _: *const c_char, _: c_int) -> c_int {
    ffi::SQLITE_READONLY
}

unsafe extern "C" fn access_file(
    _: *mut ffi::sqlite3_vfs,
    _: *const c_char,
    _: c_int,
    is_there: *mut c_int,
) -> c_int {
    // SAFETY: SQLite's own out-parameter.
    unsafe { *is_there = 0 };

    ffi::SQLITE_OK
}

unsafe extern "C" fn full_name(
    _: *mut ffi::sqlite3_vfs,
    name: *const c_char,
    size: c_int,
    full: *mut c_char,
) -> c_int {
    // SAFETY: a name with its end, and room for `size` bytes.
    unsafe {
        let name = CStr::from_ptr(name).to_bytes_with_nul();

        if name.len() > size as usize {
            return ffi::SQLITE_CANTOPEN;
        }

        ptr::copy_nonoverlapping(name.as_ptr().cast(), full, name.len());
    }

    ffi::SQLITE_OK
}

/// Only names of files to write are made of it, and there are none.
unsafe extern "C" fn randomness(
    _: *mut ffi::sqlite3_vfs,
    size: c_int,
    bytes: *mut c_char,
) -> c_int {
    // SAFETY: room for `size` bytes.
    unsafe { ptr::write_bytes(bytes, 0, size as usize) };

    size
}

unsafe extern "C" fn sleep(_: *mut ffi::sqlite3_vfs, _: c_int) -> c_int {
    0
}

unsafe extern "C" fn current_time(_: *mut ffi::sqlite3_vfs, time: *mut f64) -> c_int {
    // SAFETY: SQLite's own out-parameter. No query asks for the time.
    unsafe { *time = 0.0 };

    ffi::SQLITE_OK
}

unsafe extern "C" fn last_error(_: *mut ffi::sqlite3_vfs, _: c_int, _: *mut c_char) -> c_int {
    0
}

/// # Safety
/// `file` is one `open_file` made, and its snapshot is there: see [`Connected`].
unsafe fn snapshot_of<'a>(file: *mut ffi::sqlite3_file) -> &'a Snapshot {
    // SAFETY: as above.
    unsafe { &*(*file.cast::<OpenFile>()).snapshot }
}

unsafe extern "C" fn close(_: *mut ffi::sqlite3_file) -> c_int {
    ffi::SQLITE_OK
}

unsafe extern "C" fn read(
    file: *mut ffi::sqlite3_file,
    buffer: *mut c_void,
    size: c_int,
    at: ffi::sqlite3_int64,
) -> c_int {
    // SAFETY: room for `size` bytes, zeroed first since they may never have been written to.
    let (snapshot, buffer) = unsafe {
        ptr::write_bytes(buffer.cast::<u8>(), 0, size as usize);

        (
            snapshot_of(file),
            std::slice::from_raw_parts_mut(buffer.cast::<u8>(), size as usize),
        )
    };

    match snapshot.page_at(buffer, at as u64) {
        Ok(true) => ffi::SQLITE_OK,
        Ok(false) => ffi::SQLITE_IOERR_SHORT_READ,
        Err(_) => ffi::SQLITE_IOERR_READ,
    }
}

unsafe extern "C" fn write(
    _: *mut ffi::sqlite3_file,
    _: *const c_void,
    _: c_int,
    _: ffi::sqlite3_int64,
) -> c_int {
    ffi::SQLITE_READONLY
}

unsafe extern "C" fn truncate(_: *mut ffi::sqlite3_file, _: ffi::sqlite3_int64) -> c_int {
    ffi::SQLITE_READONLY
}

unsafe extern "C" fn sync(_: *mut ffi::sqlite3_file, _: c_int) -> c_int {
    ffi::SQLITE_READONLY
}

unsafe extern "C" fn file_size(
    file: *mut ffi::sqlite3_file,
    size: *mut ffi::sqlite3_int64,
) -> c_int {
    // SAFETY: an open file, and SQLite's own out-parameter.
    unsafe { *size = snapshot_of(file).size as ffi::sqlite3_int64 };

    ffi::SQLITE_OK
}

/// Nothing is locked: neither against OpenCode nor for it.
unsafe extern "C" fn no_lock(_: *mut ffi::sqlite3_file, _: c_int) -> c_int {
    ffi::SQLITE_OK
}

unsafe extern "C" fn is_reserved(_: *mut ffi::sqlite3_file, reserved: *mut c_int) -> c_int {
    // SAFETY: SQLite's own out-parameter.
    unsafe { *reserved = 0 };

    ffi::SQLITE_OK
}

unsafe extern "C" fn file_control(_: *mut ffi::sqlite3_file, _: c_int, _: *mut c_void) -> c_int {
    ffi::SQLITE_NOTFOUND
}

unsafe extern "C" fn sector_size(_: *mut ffi::sqlite3_file) -> c_int {
    4_096
}

/// It never changes, so SQLite neither locks it nor looks for a journal.
unsafe extern "C" fn characteristics(_: *mut ffi::sqlite3_file) -> c_int {
    ffi::SQLITE_IOCAP_IMMUTABLE
}

#[cfg(test)]
#[path = "snapshot_tests.rs"]
mod tests;
