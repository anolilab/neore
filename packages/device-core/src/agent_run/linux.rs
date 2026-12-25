//! Linux: every process of this user is asked for its environment through `/proc`.

use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

use super::{carries, serves_everyone};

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

/// Every process of this user at one moment, with its parent and its environment.
pub(super) struct Snapshot {
    processes: Vec<(libc::pid_t, Process, Vec<u8>)>,
}

/// Whether the desktop took the process over as a program of its own: it is in a unit for an app that this process is not in.
fn handed_over(pid: libc::pid_t, own: &[u8]) -> bool {
    std::fs::read(format!("/proc/{pid}/cgroup"))
        .is_ok_and(|group| group != own && is_app_unit(&group))
}

/// GNOME starts an app in an `app-….scope`, KDE also in an `app-….service`. The app may have made groups of its own below that.
pub(super) fn is_app_unit(group: &[u8]) -> bool {
    String::from_utf8_lossy(group)
        .lines()
        .flat_map(|line| line.split('/'))
        .any(|name| {
            name.starts_with("app-") && (name.ends_with(".scope") || name.ends_with(".service"))
        })
}

/// Whether the process runs as this user: one of another cannot be signalled.
fn is_mine(pid: libc::pid_t) -> bool {
    // SAFETY: takes no arguments.
    let own = unsafe { libc::geteuid() }.to_string();

    std::fs::read_to_string(format!("/proc/{pid}/status")).is_ok_and(|status| {
        status
            .lines()
            .find_map(|line| line.strip_prefix("Uid:"))
            .and_then(|ids| ids.split_whitespace().nth(1))
            == Some(own.as_str())
    })
}

fn arguments(pid: libc::pid_t) -> Vec<Vec<u8>> {
    std::fs::read(format!("/proc/{pid}/cmdline"))
        .unwrap_or_default()
        .split(|byte| *byte == 0)
        .map(<[u8]>::to_vec)
        .collect()
}

impl Snapshot {
    pub(super) fn take() -> Self {
        let own = std::process::id() as libc::pid_t;
        let group = std::fs::read("/proc/self/cgroup").unwrap_or_default();
        let mut apart = Vec::new();
        let mut processes: Vec<(libc::pid_t, Process, Vec<u8>)> = std::fs::read_dir("/proc")
            .into_iter()
            .flatten()
            .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse().ok())
            .filter(|pid| *pid != own)
            .filter_map(|pid| {
                let (parent, true, started) = look(pid)? else {
                    return None;
                };

                if !is_mine(pid) {
                    return None;
                }

                if handed_over(pid, &group) || serves_everyone(&arguments(pid)) {
                    apart.push(pid);

                    return None;
                }

                // Some programs may not be looked into, their children still can.
                let environment = std::fs::read(format!("/proc/{pid}/environ")).unwrap_or_default();

                Some((parent, Process { pid, started }, environment))
            })
            .collect();
        let mut next = 0;

        // What such a daemon started itself is left alone with it.
        while let Some(parent) = apart.get(next).copied() {
            next += 1;
            processes.retain(|(of, process, _)| {
                if *of == parent {
                    apart.push(process.pid);
                }

                *of != parent
            });
        }

        Snapshot { processes }
    }

    /// The processes that carry `mark`, and what those have started, whatever it did with its environment.
    pub(super) fn of_run(&self, mark: &str) -> Vec<Process> {
        let (found, mut rest): (Vec<_>, Vec<_>) = self
            .processes
            .iter()
            .partition(|(_, _, environment)| carries(environment, mark));
        let mut found: Vec<Process> = found.into_iter().map(|(_, process, _)| *process).collect();
        let mut next = 0;

        while let Some(parent) = found.get(next).map(|process| process.pid) {
            next += 1;
            rest.retain(|(of, process, _)| {
                if *of == parent {
                    found.push(*process);
                }

                *of != parent
            });
        }

        found
    }
}
