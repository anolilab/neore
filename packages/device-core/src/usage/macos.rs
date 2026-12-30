//! macOS: one list of all processes from the kernel, then the figures of our own.

use std::io;
use std::mem::MaybeUninit;
use std::sync::OnceLock;

use super::{select, stopped, Disk, Figures, Identity, Listed, Request, Stopped, Usage};

/// `struct kinfo_proc` of `<sys/sysctl.h>`, which the `libc` crate has no type for: its size, and where the fields we read begin.
const ENTRY: usize = 648;
const START_SECONDS: usize = 0;
const START_MICROS: usize = 8;
/// One byte: how the process is, and what it is once it has ended.
const STATE: usize = 36;
const ENDED: u8 = 5;
const PID: usize = 40;
const PARENT: usize = 560;
const GROUP: usize = 564;

fn number(entry: &[u8; ENTRY], at: usize) -> i32 {
    i32::from_ne_bytes(std::array::from_fn(|index| entry[at + index]))
}

fn listed(entry: &[u8; ENTRY]) -> Option<Listed> {
    let seconds = i64::from_ne_bytes(std::array::from_fn(|index| entry[START_SECONDS + index]));
    let started = seconds * 1_000_000 + i64::from(number(entry, START_MICROS));

    Some(Listed {
        id: Identity {
            pid: number(entry, PID).try_into().ok()?,
            started: started.try_into().ok()?,
        },
        parent: number(entry, PARENT).try_into().ok()?,
        group: number(entry, GROUP).try_into().ok()?,
        has_ended: entry[STATE] == ENDED,
    })
}

/// The list of every process.
const EVERY: &[libc::c_int] = &[libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_ALL];

/// Fills `buffer` with the list that `name` stands for and returns its size in bytes; without a buffer, the size it would have now.
fn ask(name: &[libc::c_int], buffer: Option<&mut [u8]>) -> io::Result<usize> {
    let mut name = name.to_vec();
    let (into, mut size) = buffer.map_or((std::ptr::null_mut(), 0), |bytes| {
        (bytes.as_mut_ptr(), bytes.len())
    });
    // SAFETY: `name` has the length passed, and `into` is null or a buffer of `size` bytes.
    let failed = unsafe {
        libc::sysctl(
            name.as_mut_ptr(),
            name.len() as libc::c_uint,
            into.cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };

    if failed == 0 {
        Ok(size)
    } else {
        Err(io::Error::last_os_error())
    }
}

fn list() -> io::Result<Vec<Listed>> {
    // Room for what starts between the two calls.
    let mut bytes = vec![0; ask(EVERY, None)? + 64 * ENTRY];
    let size = ask(EVERY, Some(&mut bytes))?;

    if size % ENTRY != 0 {
        return Err(io::Error::other(
            "the process list has a layout we do not know",
        ));
    }

    Ok(bytes[..size]
        .as_chunks::<ENTRY>()
        .0
        .iter()
        .filter_map(listed)
        .collect())
}

/// `struct mach_timebase_info` of `<mach/mach_time.h>`; the `libc` crate has given its own up.
#[repr(C)]
struct Timebase {
    numerator: u32,
    denominator: u32,
}

extern "C" {
    fn mach_timebase_info(info: *mut Timebase) -> libc::c_int;
}

/// How long one unit of the kernel's processor times is, in seconds. On Apple silicon it is not a nanosecond.
fn tick() -> f64 {
    static TICK: OnceLock<f64> = OnceLock::new();

    *TICK.get_or_init(|| {
        let mut base = Timebase {
            numerator: 0,
            denominator: 0,
        };

        // SAFETY: an out-parameter of the right type. The call cannot fail.
        unsafe { mach_timebase_info(&mut base) };

        f64::from(base.numerator) / f64::from(base.denominator) / 1e9
    })
}

fn figures(pid: u32) -> Option<Figures> {
    let mut info = MaybeUninit::<libc::rusage_info_v4>::zeroed();
    // SAFETY: the flavour names the type `info` has.
    let failed = unsafe {
        libc::proc_pid_rusage(
            pid as libc::c_int,
            libc::RUSAGE_INFO_V4,
            info.as_mut_ptr().cast(),
        )
    };

    if failed != 0 {
        return None;
    }

    // SAFETY: filled by the call above, and all of it plain numbers.
    let info = unsafe { info.assume_init() };

    Some(Figures {
        cpu: (info.ri_user_time + info.ri_system_time) as f64 * tick(),
        reaped: Some((info.ri_child_user_time + info.ri_child_system_time) as f64 * tick()),
        memory_kb: info.ri_phys_footprint / 1024,
        disk: Some(Disk {
            read: info.ri_diskio_bytesread,
            written: info.ri_diskio_byteswritten,
        }),
    })
}

/// The name of the program the process was started from. Not what it calls itself: that may hold its arguments.
fn name(pid: u32) -> String {
    let mut name = [0u8; 64];
    // SAFETY: a buffer with its length.
    let length = unsafe {
        libc::proc_name(
            pid as libc::c_int,
            name.as_mut_ptr().cast(),
            name.len() as u32,
        )
    };

    String::from_utf8_lossy(&name[..usize::try_from(length).unwrap_or(0).min(name.len())])
        .into_owned()
}

pub(super) fn read(request: &Request) -> io::Result<Vec<Usage>> {
    Ok(select(&list()?, request)
        .into_iter()
        .map(
            |Listed {
                 id,
                 parent,
                 group,
                 has_ended,
             }| Usage {
                id,
                parent,
                group,
                has_ended,
                name: name(id.pid),
                within: None,
                figures: figures(id.pid),
            },
        )
        .collect())
}

/// The process that has this pid now.
fn now(pid: libc::c_int) -> Option<Identity> {
    let mut entry = [0; ENTRY];
    let name = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];

    (ask(&name, Some(&mut entry)).ok()? == ENTRY).then(|| listed(&entry).map(|line| line.id))?
}

pub(super) fn stop(id: Identity, force: bool) -> Stopped {
    let signal = if force { libc::SIGKILL } else { libc::SIGTERM };

    match libc::c_int::try_from(id.pid) {
        // SAFETY: a plain syscall with integer arguments.
        Ok(pid) if now(pid) == Some(id) => stopped(unsafe { libc::kill(pid, signal) } != 0),
        _ => Stopped::Gone,
    }
}
