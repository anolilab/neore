//! Linux: every process of this user is asked for its environment through `/proc`.

use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

use super::carries;

/// A process and when it started, which together name it for good: a pid is used again.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct Process {
    pid: libc::pid_t,
    started: u64,
}

/// The parent, whether it runs and when it started, from a `/proc/<pid>/stat` line. The name in parentheses may hold any bytes, so
/// only what follows its last `)` is read.
pub(super) fn parse_stat(stat: &[u8]) -> Option<(libc::pid_t, bool, u64)> {
    let close = stat.iter().rposition(|&byte| byte == b')')?;
    let rest = std::str::from_utf8(stat.get(close + 1..)?).ok()?;
    let fields: Vec<&str> = rest.split_whitespace().collect();

    Some((
        fields.get(1)?.parse().ok()?,
        !matches!(*fields.first()?, "Z" | "X"),
        fields.get(19)?.parse().ok()?,
    ))
}

fn look(pid: libc::pid_t) -> Option<(libc::pid_t, bool, u64)> {
    parse_stat(&std::fs::read(format!("/proc/{pid}/stat")).ok()?)
}

impl Process {
    /// Through a pidfd where there is one, so the check and the signal name the same process.
    pub(super) fn signal(self, signal: libc::c_int) {
        // SAFETY: plain syscalls with integer arguments and a null `siginfo`; the descriptor is owned once.
        unsafe {
            let fd = libc::syscall(libc::SYS_pidfd_open, self.pid, 0) as libc::c_int;
            let fd = (fd >= 0).then(|| OwnedFd::from_raw_fd(fd));

            if !look(self.pid).is_some_and(|(_, _, started)| started == self.started) {
                return;
            }

            match fd {
                Some(fd) => {
                    libc::syscall(
                        libc::SYS_pidfd_send_signal,
                        fd.as_raw_fd(),
                        signal,
                        std::ptr::null::<libc::siginfo_t>(),
                        0,
                    );
                }
                None => {
                    libc::kill(self.pid, signal);
                }
            }
        }
    }
}

/// The processes that carry `mark`, and what those have started, whatever it did with its environment.
pub(super) fn of_run(mark: &str) -> Vec<Process> {
    let own = std::process::id() as libc::pid_t;
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut rest = Vec::new();
    let mut found = Vec::new();

    for pid in entries.filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok()) {
        let Some((parent, true, started)) = look(pid) else {
            continue;
        };
        let process = Process { pid, started };

        if pid == own {
            continue;
        }

        // Refused for the processes of others.
        if std::fs::read(format!("/proc/{pid}/environ")).is_ok_and(|text| carries(&text, mark)) {
            found.push(process);
        } else {
            rest.push((parent, process));
        }
    }

    let mut next = 0;

    while let Some(parent) = found.get(next).map(|process| process.pid) {
        next += 1;
        rest.retain(|&(of, process)| {
            if of == parent {
                found.push(process);
            }

            of != parent
        });
    }

    found
}
