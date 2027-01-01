//! Linux: there is no one list to ask for, and reading `/proc/<pid>/stat` of every process is most of the cost of a sample. So an
//! agent in a systemd scope of its own is read as that scope, and any other tree is walked down from its root.

use std::collections::HashSet;
use std::ffi::{CStr, CString};
use std::fs;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use super::{stopped, Disk, Figures, Identity, Request, Stopped, Usage};

/// The names of the scopes the desktop starts its agents in (`apps/desktop/src/acp/agent-scope.ts`).
const SCOPE_PREFIX: &str = "neore-agent-";
const SCOPE_SUFFIX: &str = ".scope";

/// What `/proc/<pid>/stat` says: the name of the program, the parent, the process group, the start, and the processor seconds of the process and of the children it waited for.
struct Stat {
    name: String,
    parent: u32,
    group: u32,
    has_ended: bool,
    started: u64,
    cpu: f64,
    reaped: f64,
}

/// The units of the times in `/proc` and the bytes of a page.
fn units() -> (f64, u64) {
    static UNITS: OnceLock<(f64, u64)> = OnceLock::new();

    *UNITS.get_or_init(|| {
        // SAFETY: plain calls with constants.
        let (ticks, page) = unsafe {
            (
                libc::sysconf(libc::_SC_CLK_TCK),
                libc::sysconf(libc::_SC_PAGESIZE),
            )
        };

        (ticks as f64, page as u64)
    })
}

/// The name in parentheses may hold any bytes, so only what follows its last `)` is read.
fn parse_stat(stat: &[u8]) -> Option<Stat> {
    let open = stat.iter().position(|&byte| byte == b'(')?;
    let close = stat.iter().rposition(|&byte| byte == b')')?;
    let rest = std::str::from_utf8(stat.get(close + 1..)?).ok()?;
    let fields: Vec<&str> = rest.split_ascii_whitespace().collect();
    let number = |at: usize| fields.get(at)?.parse::<u64>().ok();
    let (ticks, _) = units();

    Some(Stat {
        name: String::from_utf8_lossy(stat.get(open + 1..close)?).into_owned(),
        parent: fields.get(1)?.parse().ok()?,
        group: fields.get(2)?.parse().ok()?,
        // With threads left it is only its first one that has.
        has_ended: matches!(*fields.first()?, "Z" | "X") && number(17)? <= 1,
        started: number(19)?,
        cpu: (number(11)? + number(12)?) as f64 / ticks,
        reaped: (number(13)? + number(14)?) as f64 / ticks,
    })
}

/// The folder of one process in `/proc`. A sample reads hundreds of its small files, so they are opened from this handle and read
/// into one buffer: `std::fs` would look up the whole path and ask for the size (which is always 0 here) each time.
struct Process {
    pid: u32,
    folder: OwnedFd,
}

/// Room for any of these files; only a list of children can be longer, and is read on.
type Buffer = [u8; 4096];

fn open(at: Option<&OwnedFd>, name: &CStr, flags: libc::c_int) -> Option<OwnedFd> {
    let at = at.map_or(libc::AT_FDCWD, AsRawFd::as_raw_fd);
    // SAFETY: a NUL-terminated name and plain integers; the descriptor is owned once.
    unsafe {
        let fd = libc::openat(at, name.as_ptr(), flags | libc::O_CLOEXEC);

        (fd >= 0).then(|| OwnedFd::from_raw_fd(fd))
    }
}

fn read_into<'buffer>(file: &OwnedFd, buffer: &'buffer mut [u8]) -> Option<&'buffer [u8]> {
    // SAFETY: an open file, and a buffer with its length.
    let size = unsafe { libc::read(file.as_raw_fd(), buffer.as_mut_ptr().cast(), buffer.len()) };

    buffer.get(..usize::try_from(size).ok()?)
}

impl Process {
    fn open(pid: u32) -> Option<Process> {
        let path = CString::new(format!("/proc/{pid}")).ok()?;

        Some(Process {
            pid,
            folder: open(None, &path, libc::O_PATH | libc::O_DIRECTORY)?,
        })
    }

    fn stat(&self, buffer: &mut Buffer) -> Option<Stat> {
        parse_stat(read_into(
            &open(Some(&self.folder), c"stat", libc::O_RDONLY)?,
            buffer,
        )?)
    }

    /// What `RssAnon` in `status` says, from a file that is shorter to make: the resident pages without those shared with others,
    /// which would count once per process.
    fn memory_kb(&self, buffer: &mut Buffer) -> Option<u64> {
        let file = open(Some(&self.folder), c"statm", libc::O_RDONLY)?;
        let statm = std::str::from_utf8(read_into(&file, buffer)?).ok()?;
        let mut pages = statm
            .split_ascii_whitespace()
            .skip(1)
            .map(str::parse::<u64>);
        let resident = pages.next()?.ok()?;
        let shared = pages.next()?.ok()?;

        Some(resident.saturating_sub(shared) * units().1 / 1024)
    }

    /// What really reached a disk or came from one. Only the person's own processes tell.
    fn disk(&self, buffer: &mut Buffer) -> Option<Disk> {
        let file = open(Some(&self.folder), c"io", libc::O_RDONLY)?;
        let io = std::str::from_utf8(read_into(&file, buffer)?).ok()?;

        Some(Disk {
            read: counter(io, "read_bytes:")?,
            written: counter(io, "write_bytes:")?,
        })
    }

    fn usage(&self, buffer: &mut Buffer, with_disk: bool) -> Option<Usage> {
        let stat = self.stat(buffer)?;
        Some(Usage {
            id: Identity {
                pid: self.pid,
                started: stat.started,
            },
            parent: stat.parent,
            group: stat.group,
            name: stat.name,
            within: None,
            has_ended: stat.has_ended,
            figures: self.memory_kb(buffer).map(|memory_kb| Figures {
                cpu: stat.cpu,
                reaped: Some(stat.reaped),
                memory_kb,
                disk: with_disk.then(|| self.disk(buffer)).flatten(),
            }),
        })
    }

    /// Adds the children: the kernel keeps them by the thread that made them.
    fn children(&self, buffer: &mut Buffer, found: &mut Vec<u32>) {
        let threads = fs::read_dir(format!("/proc/{}/task", self.pid));
        let mut text = Vec::new();

        for thread in threads.into_iter().flatten().flatten() {
            let thread = thread.file_name();
            let name = [b"task/", thread.as_encoded_bytes(), b"/children"].concat();
            let Some(file) = CString::new(name)
                .ok()
                .and_then(|name| open(Some(&self.folder), &name, libc::O_RDONLY))
            else {
                continue;
            };

            // Most threads have none, which the first read says.
            while let Some(part) = read_into(&file, buffer).filter(|part| !part.is_empty()) {
                text.extend_from_slice(part);
            }
        }

        found.extend(
            text.split(|byte| *byte == b' ')
                .filter_map(|pid| std::str::from_utf8(pid).ok()?.parse::<u32>().ok()),
        );
    }
}

/// The control group of a process in `/sys/fs/cgroup`, where the system has the one hierarchy that systemd's scopes need.
fn group(pid: &str) -> Option<PathBuf> {
    let text = fs::read_to_string(format!("/proc/{pid}/cgroup")).ok()?;
    let path = text.lines().find_map(|line| line.strip_prefix("0::/"))?;

    Some(Path::new("/sys/fs/cgroup").join(path))
}

/// The scope that the desktop started this agent in. Not one that this app itself runs in: it holds more than one agent.
fn scope(pid: u32) -> Option<PathBuf> {
    let group = group(&pid.to_string())?;
    let name = group.file_name()?.to_str()?;

    (name.starts_with(SCOPE_PREFIX)
        && name.ends_with(SCOPE_SUFFIX)
        && Some(&group) != self::group("self").as_ref())
    .then_some(group)
}

/// The number after `name` in a file of `name number` lines.
fn counter(text: &str, name: &str) -> Option<u64> {
    text.lines()
        .find_map(|line| line.strip_prefix(name)?.strip_prefix(' '))?
        .parse()
        .ok()
}

/// The figures of a whole control group. They hold what its ended processes used too, so nothing is ever only `reaped`.
/// `memory.current` would also count the file cache, which is nobody's.
fn group_figures(group: &Path) -> Option<Figures> {
    let cpu = fs::read_to_string(group.join("cpu.stat")).ok()?;
    let memory = fs::read_to_string(group.join("memory.stat")).ok()?;

    Some(Figures {
        cpu: counter(&cpu, "usage_usec")? as f64 / 1e6,
        reaped: Some(0.0),
        memory_kb: counter(&memory, "anon")? / 1024,
        disk: None,
    })
}

/// Adds the scope of `root`: its row with the figures of the whole, unless `seen` has them already, and the others that are in it.
fn read_scope(
    root: Usage,
    scope: &Path,
    whole: Figures,
    with_disk: bool,
    buffer: &mut Buffer,
    seen: &mut HashSet<u32>,
    found: &mut Vec<Usage>,
) {
    let pid = root.id.pid;

    if !seen.insert(pid) {
        return;
    }

    found.push(Usage {
        figures: Some(Figures {
            disk: root.figures.and_then(|figures| figures.disk),
            ..whole
        }),
        ..root
    });

    for member in fs::read_to_string(scope.join("cgroup.procs"))
        .unwrap_or_default()
        .lines()
        .filter_map(|member| member.parse().ok())
    {
        if !seen.contains(&member) {
            if let Some(row) =
                Process::open(member).and_then(|process| process.usage(buffer, with_disk))
            {
                seen.insert(member);
                found.push(Usage {
                    within: Some(pid),
                    ..row
                });
            }
        }
    }
}

pub(super) fn read(request: &Request) -> io::Result<Vec<Usage>> {
    let mut buffer: Buffer = [0; 4096];
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let mut queue = Vec::new();

    for &root in request.roots {
        let whole = scope(root).and_then(|scope| Some((group_figures(&scope)?, scope)));
        let row = Process::open(root).and_then(|process| process.usage(&mut buffer, request.disk));

        if let (Some((whole, scope)), Some(row)) = (whole, row) {
            read_scope(
                row,
                &scope,
                whole,
                request.disk,
                &mut buffer,
                &mut seen,
                &mut found,
            );
        } else {
            queue.push(root);
        }
    }

    for id in request.known.iter().filter(|id| !seen.contains(&id.pid)) {
        let stat = Process::open(id.pid).and_then(|process| process.stat(&mut buffer));

        if stat.is_some_and(|stat| stat.started == id.started) {
            queue.push(id.pid);
        }
    }

    // Without the lists of children a tree would be its root alone, and its figures far too small.
    if !queue.is_empty() && !Path::new("/proc/thread-self/children").exists() {
        return Err(io::Error::other(
            "this kernel does not list the children of a process",
        ));
    }

    while let Some(pid) = queue.pop() {
        if !seen.insert(pid) {
            continue;
        }

        let Some(process) = Process::open(pid) else {
            continue;
        };

        if let Some(row) = process.usage(&mut buffer, request.disk) {
            process.children(&mut buffer, &mut queue);
            found.push(row);
        }
    }

    Ok(found)
}

pub(super) fn stop(id: Identity, force: bool) -> Stopped {
    let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
    // SAFETY: a plain syscall with integer arguments; the descriptor is owned once.
    let handle = unsafe {
        let fd = libc::syscall(libc::SYS_pidfd_open, id.pid, 0) as libc::c_int;

        (fd >= 0).then(|| OwnedFd::from_raw_fd(fd))
    };
    let stat = Process::open(id.pid).and_then(|process| process.stat(&mut [0; 4096]));

    // Looked at after the handle was made: were the pid another's then, its start is another too.
    if stat.is_none_or(|stat| stat.started != id.started) {
        return Stopped::Gone;
    }

    // SAFETY: plain syscalls with integer arguments and a null `siginfo`. Where no handle can be had (a kernel before 5.3) it is the pid.
    stopped(unsafe {
        match handle {
            Some(handle) => {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    handle.as_raw_fd(),
                    signal,
                    std::ptr::null::<libc::siginfo_t>(),
                    0,
                ) != 0
            }
            None => libc::kill(id.pid as libc::pid_t, signal) != 0,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_past_a_name_with_spaces_and_brackets() {
        let stat = parse_stat(b"7 (a) b) S 3 1 1 0 -1 0 0 0 0 0 150 50 25 75 20 0 1 0 4242 0 0\n")
            .unwrap();
        let (ticks, _) = units();

        assert_eq!(stat.name, "a) b");
        assert_eq!((stat.parent, stat.group, stat.started), (3, 1, 4242));
        assert_eq!((stat.cpu, stat.reaped), (200.0 / ticks, 100.0 / ticks));
        assert!(!stat.has_ended);
        assert!(parse_stat(b"7 (cut").is_none());
    }

    #[test]
    fn takes_the_anonymous_memory_of_a_group_and_not_its_cache() {
        let stat = "anon_thp 9\nfile 999999\nanon 4096\n";

        assert_eq!(counter(stat, "anon"), Some(4096));
        assert_eq!(counter(stat, "kernel"), None);
    }
}
