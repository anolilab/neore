//! What the processes of a few trees use: processor time and memory, for the coding agents this app started.
//!
//! One sample asks the system for as little as it can: who is whose child, and then the figures of our own processes only. No other
//! program is started for it, and no path, argument or environment is read. The way there differs per system (one file each); what it
//! costs is held to a budget by `tests/usage.rs`. Reasoning and measurements: `docs/agents/device-core.md`, "What the agents use".

#[cfg(any(target_os = "macos", windows))]
use std::collections::{HashMap, HashSet};
use std::io;

#[cfg(target_os = "linux")]
#[path = "usage/linux.rs"]
mod system;
#[cfg(target_os = "macos")]
#[path = "usage/macos.rs"]
mod system;
#[cfg(windows)]
#[path = "usage/windows.rs"]
mod system;

/// A process by its pid and its start, which together name it for good: a pid is used again.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Identity {
    pub pid: u32,
    /// Only to be compared: clock ticks since the boot on Linux, microseconds since 1970 elsewhere.
    pub started: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Usage {
    pub id: Identity,
    /// 0 when there is none.
    pub parent: u32,
    /// Its process group. 0 on Windows, which has none.
    pub group: u32,
    /// The name of its program, as the kernel has it: no path, no argument.
    pub name: String,
    /// The root of the scope it runs in, whose row has its figures already.
    pub within: Option<u32>,
    /// It has ended, and is listed until its parent has asked how: it holds nothing any more, and what it used is not with its parent yet.
    pub has_ended: bool,
    /// `None` when the system does not say: the process ended just now, or runs as another user.
    pub figures: Option<Figures>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Figures {
    /// Seconds of processor time since its start, over all cores.
    pub cpu: f64,
    /// The same of the children it has waited for, theirs included. Windows keeps no such count.
    pub reaped: Option<f64>,
    /// The memory it holds for itself, as the system's own monitor shows it, in KiB.
    pub memory_kb: u64,
    /// What it has read from and written to disks since its start. `None` where it was not asked for or the system does not tell:
    /// Windows counts files, pipes and the network as one.
    pub disk: Option<Disk>,
}

/// In bytes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Disk {
    pub read: u64,
    pub written: u64,
}

impl Usage {
    /// Whether it is a program there is one of per person, whoever happened to start it first: a keeper of keys and passphrases, or
    /// `ssh`, which may hold a connection that others share. It is nobody's leftover.
    pub fn serves_everyone(&self) -> bool {
        #[cfg(unix)]
        {
            /// Linux keeps this much of a name.
            const KEPT: usize = 15;

            let name = self.name.as_bytes();

            name == b"ssh"
                || crate::agent_run::SHARED_DAEMONS
                    .iter()
                    .any(|daemon| *daemon == name || daemon.get(..KEPT) == Some(name))
        }
        #[cfg(not(unix))]
        {
            false
        }
    }
}

/// What a sample is to find. Whatever is gone is left out of the answer.
#[derive(Clone, Copy, Debug, Default)]
pub struct Request<'a> {
    /// Processes that are taken with everything below them.
    pub roots: &'a [u32],
    /// Processes seen before, taken with everything below them wherever they stand now.
    pub known: &'a [Identity],
    /// Process groups whose members are taken wherever they stand. Only macOS lists the groups of all processes at no extra cost, so it
    /// alone looks for them. 0 is no group.
    pub groups: &'a [u32],
    /// Whether to read [`Figures::disk`] where that costs extra (Linux).
    pub disk: bool,
}

/// One sample, each process once.
///
/// On Linux the row of an agent that has a systemd scope of its own holds the figures of the whole scope, also those of what ended in
/// it. The others in the scope follow with their own, and name it in [`Usage::within`]: they are not to be added to it.
pub fn read(request: &Request) -> io::Result<Vec<Usage>> {
    system::read(request)
}

/// What became of [`stop`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stopped {
    /// It was told to end, or ended. Whether it did, the next [`read`] says.
    Signalled,
    /// It had ended already, or its pid is another process's by now: nothing was touched.
    Gone,
    /// The system does not allow it: the process of another user.
    Refused,
}

/// Asks the process to end, or with `force` ends it. The process is judged by its pid and its start right before, and where the system
/// has a handle for a process, that handle is what is judged and signalled, so no other process can be hit. macOS has none: there two
/// calls follow each other, for a pid that is given out again only after all others. Windows cannot ask, so there it is always forced.
///
/// Never this process, whatever is asked.
pub fn stop(id: Identity, force: bool) -> Stopped {
    if id.pid == std::process::id() || id.pid <= 1 {
        return Stopped::Refused;
    }

    system::stop(id, force)
}

/// What a signal's result says.
#[cfg(unix)]
fn stopped(failed: bool) -> Stopped {
    if !failed {
        return Stopped::Signalled;
    }

    if io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
        Stopped::Gone
    } else {
        Stopped::Refused
    }
}

/// One line of the system's list of processes.
#[cfg(any(target_os = "macos", windows))]
#[derive(Clone, Copy)]
struct Listed {
    id: Identity,
    parent: u32,
    group: u32,
    has_ended: bool,
}

/// The lines of `list` that [`read`] answers for, each once.
#[cfg(any(target_os = "macos", windows))]
fn select(list: &[Listed], request: &Request) -> Vec<Listed> {
    let mut children: HashMap<u32, Vec<&Listed>> = HashMap::new();

    for line in list {
        children.entry(line.parent).or_default().push(line);
    }

    let known: HashSet<Identity> = request.known.iter().copied().collect();
    let roots: HashSet<u32> = request.roots.iter().copied().collect();
    let mut found: Vec<Listed> = list
        .iter()
        .filter(|line| {
            roots.contains(&line.id.pid)
                || known.contains(&line.id)
                || (line.group != 0 && request.groups.contains(&line.group))
        })
        .copied()
        .collect();
    let mut seen: HashSet<u32> = found.iter().map(|line| line.id.pid).collect();
    let mut next = 0;

    while let Some(parent) = found.get(next).copied() {
        next += 1;

        for child in children.get(&parent.id.pid).into_iter().flatten() {
            if seen.insert(child.id.pid) {
                found.push(**child);
            }
        }
    }

    found
}

#[cfg(all(test, unix))]
mod daemon_tests {
    use super::*;

    #[test]
    fn knows_the_daemons_of_a_person_also_by_a_name_that_was_cut() {
        let serves_everyone = |name: &str| {
            Usage {
                id: Identity { pid: 1, started: 1 },
                parent: 0,
                group: 0,
                name: name.to_owned(),
                within: None,
                has_ended: false,
                figures: None,
            }
            .serves_everyone()
        };

        for name in ["gpg-agent", "ssh", "ssh-pkcs11-helper", "ssh-pkcs11-help"] {
            assert!(serves_everyone(name), "{name}");
        }

        for name in ["node", "sshd", "gpg", "ssh-pkcs11", ""] {
            assert!(!serves_everyone(name), "{name}");
        }
    }
}

#[cfg(all(test, any(target_os = "macos", windows)))]
mod tests {
    use super::*;

    fn line(pid: u32, parent: u32, started: u64) -> Listed {
        Listed {
            id: Identity { pid, started },
            parent,
            group: 1000 + pid,
            has_ended: false,
        }
    }

    fn pids(found: &[Listed]) -> Vec<u32> {
        let mut pids: Vec<u32> = found.iter().map(|line| line.id.pid).collect();

        pids.sort_unstable();
        pids
    }

    #[test]
    fn takes_whole_trees_once_and_what_is_known_wherever_it_stands() {
        let list = [
            line(1, 0, 1),
            line(10, 1, 2),
            line(11, 10, 3),
            line(12, 11, 4),
            line(20, 1, 5),
            line(30, 1, 6),
        ];
        let known = [
            Identity {
                pid: 20,
                started: 5,
            },
            // The pid is another's by now.
            Identity {
                pid: 30,
                started: 4,
            },
        ];

        assert_eq!(
            pids(&select(
                &list,
                &Request {
                    roots: &[10, 11, 99],
                    known: &known,
                    ..Request::default()
                }
            )),
            [10, 11, 12, 20]
        );
    }

    #[test]
    fn a_list_with_a_loop_ends() {
        assert_eq!(
            pids(&select(
                &[line(2, 3, 1), line(3, 2, 1)],
                &Request {
                    roots: &[2],
                    ..Request::default()
                }
            )),
            [2, 3]
        );
    }

    #[test]
    fn takes_nothing_for_a_group_that_is_none() {
        let mut lone = line(10, 1, 2);

        lone.group = 0;

        assert!(select(
            &[lone],
            &Request {
                groups: &[0],
                ..Request::default()
            }
        )
        .is_empty());
    }

    #[test]
    fn takes_the_members_of_a_group_and_what_is_below_them() {
        let list = [line(10, 1, 2), line(11, 10, 3), line(20, 1, 4)];

        assert_eq!(
            pids(&select(
                &list,
                &Request {
                    groups: &[1010],
                    ..Request::default()
                }
            )),
            [10, 11]
        );
    }
}
