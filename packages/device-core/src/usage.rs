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
}

/// The processes in `roots` and everything below them, and those of `known` that still run wherever they stand now. A root or a
/// known process that is gone is left out.
///
/// On Linux an agent that has a systemd scope of its own comes back as one row, its root's, with the figures of the whole scope.
pub fn read(roots: &[u32], known: &[Identity]) -> io::Result<Vec<Usage>> {
    system::read(roots, known)
}

/// One line of the system's list of processes.
#[cfg(any(target_os = "macos", windows))]
#[derive(Clone, Copy)]
struct Listed {
    id: Identity,
    parent: u32,
}

/// The lines of `list` that [`read`] answers for, each once.
#[cfg(any(target_os = "macos", windows))]
fn select(list: &[Listed], roots: &[u32], known: &[Identity]) -> Vec<Listed> {
    let mut children: HashMap<u32, Vec<&Listed>> = HashMap::new();

    for line in list {
        children.entry(line.parent).or_default().push(line);
    }

    let known: HashSet<Identity> = known.iter().copied().collect();
    let roots: HashSet<u32> = roots.iter().copied().collect();
    let mut found: Vec<Listed> = list
        .iter()
        .filter(|line| roots.contains(&line.id.pid) || known.contains(&line.id))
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

#[cfg(all(test, any(target_os = "macos", windows)))]
mod tests {
    use super::*;

    fn line(pid: u32, parent: u32, started: u64) -> Listed {
        Listed {
            id: Identity { pid, started },
            parent,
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
            pids(&select(&list, &[10, 11, 99], &known)),
            [10, 11, 12, 20]
        );
    }

    #[test]
    fn a_list_with_a_loop_ends() {
        assert_eq!(
            pids(&select(&[line(2, 3, 1), line(3, 2, 1)], &[2], &[])),
            [2, 3]
        );
    }
}
