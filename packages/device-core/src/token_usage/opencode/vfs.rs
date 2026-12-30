//! A [`Snapshot`] as SQLite's only file. All that is unsafe about reading a database is here.
//!
//! Every call that would write, lock, map memory or open another file is refused or answered with nothing, so SQLite cannot do it, whatever it is asked.

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::marker::PhantomData;
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::{ffi, Connection, OpenFlags};

use super::super::Stop;
use super::snapshot::{Failed, Snapshot};

/// A connection to a snapshot. It is closed before the files it reads are taken away, in the order of the fields.
pub(super) struct Connected<'a> {
    pub(super) connection: Connection,
    _system: System,
    _snapshot: PhantomData<&'a Snapshot>,
}

/// A connection that sees `snapshot`, and ends what it does when `stop` says so.
pub(super) fn connect<'a>(
    snapshot: &'a Snapshot,
    stop: &'a Stop<'a>,
) -> Result<Connected<'a>, Failed> {
    /// About a millisecond of work.
    const STEPS: c_int = 10_000;

    let system = System::register(snapshot)?;
    let connection = Connection::open_with_flags_and_vfs(
        "database",
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        system.name.as_c_str(),
    )
    .map_err(|_| Failed::Unreadable)?;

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
    unsafe { *size = snapshot_of(file).size() as ffi::sqlite3_int64 };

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
