//! Windows: one list from the kernel, which already holds the figures of every process. No process is opened for it: programs that
//! guard games against cheating take that for an attack.

use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};

use windows_sys::Wdk::System::SystemInformation::{
    NtQuerySystemInformation, SystemProcessInformation,
};
use windows_sys::Win32::Foundation::{STATUS_INFO_LENGTH_MISMATCH, STATUS_SUCCESS};

use super::{select, Figures, Identity, Listed, Request, Usage};

/// The start of a `SYSTEM_PROCESS_INFORMATION`, as the kernel fills it on 64-bit Windows. The SDK's own type calls most of these
/// fields reserved.
#[repr(C)]
struct Entry {
    next: u32,
    threads: u32,
    /// What Task Manager shows as a process's memory, in bytes.
    private_working_set: i64,
    hard_faults: u32,
    most_threads: u32,
    cycles: u64,
    /// In units of 100 nanoseconds, as the two times below; since 1601.
    created: i64,
    user: i64,
    kernel: i64,
    /// In bytes, without a NUL at the end.
    name_length: u16,
    name_room: u16,
    name: *const u16,
    priority: i32,
    pid: usize,
    parent: usize,
}

const UNITS_PER_SECOND: f64 = 1e7;
/// 1970 in units of 100 nanoseconds since 1601.
const UNIX_EPOCH: i64 = 116_444_736_000_000_000;
/// The list grows between two calls: room for some more processes and their threads.
const SPARE: usize = 64 * 1024;

/// The bytes of the kernel's list, aligned for [`Entry`].
fn ask() -> io::Result<Vec<u64>> {
    /// What the last list took, so that one call is enough the next time.
    static ROOM: AtomicUsize = AtomicUsize::new(1024 * 1024);

    for _ in 0..5 {
        let mut buffer = vec![0u64; ROOM.load(Ordering::Relaxed).div_ceil(8)];
        let mut needed = 0u32;
        // SAFETY: the buffer and its size in bytes, and an out-parameter.
        let status = unsafe {
            NtQuerySystemInformation(
                SystemProcessInformation,
                buffer.as_mut_ptr().cast(),
                std::mem::size_of_val(buffer.as_slice()) as u32,
                &mut needed,
            )
        };

        match status {
            STATUS_SUCCESS => return Ok(buffer),
            STATUS_INFO_LENGTH_MISMATCH => {
                ROOM.store(needed as usize + SPARE, Ordering::Relaxed);
            }
            _ => {
                return Err(io::Error::other(format!(
                    "the process list failed with status {status:#x}"
                )))
            }
        }
    }

    Err(io::Error::other(
        "the process list grew faster than it was read",
    ))
}

/// Windows keeps the number of a parent that is gone, and gives it to another process. One that began later is no parent.
fn drop_reused_parents(list: &mut [Listed]) {
    let started: HashMap<u32, u64> = list
        .iter()
        .map(|line| (line.id.pid, line.id.started))
        .collect();

    for line in list {
        if started
            .get(&line.parent)
            .is_none_or(|parent| *parent > line.id.started)
        {
            line.parent = 0;
        }
    }
}

/// The name of the program: the text lies in the list too, and is left out if it should not.
fn name_of(entry: &Entry, buffer: &[u64]) -> String {
    let bytes = usize::from(entry.name_length);
    let range = buffer.as_ptr_range();
    let from = entry.name.addr();

    if entry.name.is_null()
        || !entry.name.is_aligned()
        || from < range.start.addr()
        || from + bytes > range.end.addr()
    {
        return String::new();
    }

    // SAFETY: aligned and inside the buffer, as just checked.
    let name =
        String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(entry.name, bytes / 2) });

    match name
        .len()
        .checked_sub(4)
        .and_then(|at| name.split_at_checked(at))
    {
        Some((stem, ending)) if ending.eq_ignore_ascii_case(".exe") => stem.to_owned(),
        _ => name,
    }
}

pub(super) fn read(request: &Request) -> io::Result<Vec<Usage>> {
    let buffer = ask()?;
    let size = std::mem::size_of_val(buffer.as_slice());
    let mut list = Vec::new();
    let mut details = HashMap::new();
    let mut at = 0;

    while at + std::mem::size_of::<Entry>() <= size {
        // SAFETY: inside the buffer, as just checked, and filled by the kernel; any bytes are a valid `Entry`.
        let entry: Entry = unsafe {
            buffer
                .as_ptr()
                .byte_add(at)
                .cast::<Entry>()
                .read_unaligned()
        };
        let pid = entry.pid as u32;

        list.push(Listed {
            id: Identity {
                pid,
                started: u64::try_from((entry.created - UNIX_EPOCH) / 10).unwrap_or(0),
            },
            parent: entry.parent as u32,
            group: 0,
        });
        details.insert(
            pid,
            (
                name_of(&entry, &buffer),
                Figures {
                    cpu: (entry.user + entry.kernel) as f64 / UNITS_PER_SECOND,
                    reaped: None,
                    memory_kb: u64::try_from(entry.private_working_set / 1024).unwrap_or(0),
                    disk: None,
                },
            ),
        );

        if entry.next == 0 {
            break;
        }

        at += entry.next as usize;
    }

    drop_reused_parents(&mut list);

    Ok(select(&list, request)
        .into_iter()
        .map(|Listed { id, parent, group }| {
            let (name, figures) = details.remove(&id.pid).unzip();

            Usage {
                id,
                parent,
                group,
                name: name.unwrap_or_default(),
                within: None,
                figures,
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_process_older_than_its_parent_is_not_its_child() {
        let line = |pid, parent, started| Listed {
            id: Identity { pid, started },
            parent,
            group: 0,
        };
        let mut list = [line(10, 1, 50), line(11, 10, 20), line(12, 10, 60)];

        drop_reused_parents(&mut list);

        assert_eq!(list.map(|line| line.parent), [0, 0, 10]);
    }
}
