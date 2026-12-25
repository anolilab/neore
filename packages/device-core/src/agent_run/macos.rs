//! macOS: the mark where the system shows it, and the descent, which it shows for every process of this user.

use std::collections::{HashMap, HashSet};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::carries;

/// `proc_info.h`: the flavours of `proc_listpids` and `proc_pidinfo` the `libc` crate has no names for.
const PROC_PGRP_ONLY: u32 = 2;
const PROC_UID_ONLY: u32 = 4;
const PROC_PPID_ONLY: u32 = 6;
const PROC_PIDUNIQIDENTIFIERINFO: libc::c_int = 17;

/// A process by the number the kernel gives each one once, and that of the process it was born to. Neither is ever used again, and
/// the second stays when the parent is gone and launchd takes its place.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct UniqueInfo {
    uuid: [u8; 16],
    id: u64,
    born_to: u64,
    version: i32,
    parent_version: u32,
    reserved: [u64; 2],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct Process {
    pid: libc::pid_t,
    id: u64,
}

fn unique(pid: libc::pid_t) -> Option<UniqueInfo> {
    let mut info = UniqueInfo::default();
    let size = std::mem::size_of::<UniqueInfo>() as libc::c_int;
    // SAFETY: `info` is a plain out-parameter and `size` is its size.
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            PROC_PIDUNIQIDENTIFIERINFO,
            0,
            std::ptr::from_mut(&mut info).cast(),
            size,
        )
    };

    (read == size).then_some(info)
}

fn pids(flavour: u32, of: u32) -> Vec<libc::pid_t> {
    // SAFETY: a null buffer only asks for the size.
    let size = unsafe { libc::proc_listpids(flavour, of, std::ptr::null_mut(), 0) };

    if size <= 0 {
        return Vec::new();
    }

    // Room for what starts between the two calls.
    let mut pids = vec![0; size as usize / std::mem::size_of::<libc::pid_t>() + 64];
    // SAFETY: the buffer and its size in bytes describe `pids`, which outlives the call.
    let filled = unsafe {
        libc::proc_listpids(
            flavour,
            of,
            pids.as_mut_ptr().cast(),
            std::mem::size_of_val(pids.as_slice()) as libc::c_int,
        )
    };

    pids.truncate(filled.max(0) as usize / std::mem::size_of::<libc::pid_t>());
    pids.retain(|pid| *pid > 0);
    pids
}

/// The processes of this user, with whom they were born to.
fn all() -> Vec<(Process, u64)> {
    // SAFETY: takes no arguments.
    pids(PROC_UID_ONLY, unsafe { libc::geteuid() })
        .into_iter()
        .filter_map(|pid| {
            let info = unique(pid)?;

            Some((Process { pid, id: info.id }, info.born_to))
        })
        .collect()
}

/// The arguments and environment of a process. The system leaves the environment out for its own programs.
fn arguments(pid: libc::pid_t) -> Vec<u8> {
    let mut name = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size = 0;
    // SAFETY: `name` has the length passed; a null buffer only asks for the size.
    let known = unsafe {
        libc::sysctl(
            name.as_mut_ptr(),
            3,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };

    if known != 0 {
        return Vec::new();
    }

    let mut text = vec![0u8; size];
    // SAFETY: as above, with a buffer of `size` bytes.
    let read = unsafe {
        libc::sysctl(
            name.as_mut_ptr(),
            3,
            text.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };

    text.truncate(if read == 0 { size } else { 0 });
    text
}

fn runs(pid: libc::pid_t) -> bool {
    u32::try_from(pid)
        .ok()
        .and_then(crate::shell::process_parent)
        .is_some_and(|(_, alive)| alive)
}

impl Process {
    /// macOS has no handle for a process, so a pid that is used again between the check and the signal would be hit: two syscalls,
    /// for a pid the system hands out again only after all others.
    pub(super) fn signal(self, signal: libc::c_int) {
        if unique(self.pid).is_some_and(|info| info.id == self.id) {
            // SAFETY: a plain syscall with integer arguments.
            unsafe { libc::kill(self.pid, signal) };
        }
    }
}

/// The processes that carry `mark` or descend from the agent, and what those have started.
pub(super) fn of_run(mark: &str, descent: &Descent) -> Vec<Process> {
    let own = std::process::id() as libc::pid_t;
    let known = descent.shared.ids();
    let oldest = descent.root.unwrap_or(0);
    // Numbers go up, so one below the agent's was there before it.
    let mut rest: Vec<(Process, u64)> = all()
        .into_iter()
        .filter(|(process, _)| process.pid != own && process.id >= oldest)
        .collect();
    let mut found = Vec::new();

    rest.retain(|&(process, born_to)| {
        let ours = known.contains(&process.id)
            || known.contains(&born_to)
            || carries(&arguments(process.pid), mark);

        if ours {
            found.push(process);
        }

        !ours
    });

    let mut next = 0;

    while let Some(parent) = found.get(next).map(|process| process.id) {
        next += 1;
        rest.retain(|&(process, born_to)| {
            if born_to == parent {
                found.push(process);
            }

            born_to != parent
        });
    }

    found.retain(|process| runs(process.pid));
    found
}

/// Follows every process below the agent, from its start until this is dropped.
#[derive(Debug)]
pub(super) struct Descent {
    /// The agent's own number.
    root: Option<u64>,
    shared: Arc<Shared>,
}

#[derive(Debug)]
struct Shared {
    queue: Option<OwnedFd>,
    /// The live ones by pid, and whether one has started another. A pid is taken over by the next process that has it.
    live: Mutex<HashMap<libc::pid_t, Known>>,
}

#[derive(Clone, Copy, Debug)]
struct Known {
    id: u64,
    parent: bool,
}

/// How long after a fork the kernel may take to list the child.
const CHILD_PATIENCE: Duration = Duration::from_millis(2);

/// The identifier of the event that ends the thread.
const OVER: usize = 1;

impl Descent {
    pub(super) fn watch(pid: u32) -> Self {
        // SAFETY: takes no arguments; the descriptor is owned once.
        let queue = unsafe {
            let fd = libc::kqueue();

            (fd >= 0).then(|| OwnedFd::from_raw_fd(fd))
        };
        let pid = pid as libc::pid_t;
        let shared = Arc::new(Shared {
            queue,
            live: Mutex::default(),
        });
        let root = unique(pid).map(|info| info.id);

        if shared.queue.is_some() {
            shared.change(OVER, libc::EVFILT_USER, libc::EV_ADD | libc::EV_CLEAR, 0);
            shared.follow(pid);

            let followed = Arc::clone(&shared);

            // Without the thread the mark still finds what the system shows.
            if let Err(error) = std::thread::Builder::new()
                .name("agent-run".into())
                .spawn(move || followed.run())
            {
                eprintln!("[device-core] an agent's processes are not followed: {error}");
            }
        }

        Descent { root, shared }
    }
}

impl Drop for Descent {
    fn drop(&mut self) {
        self.shared
            .change(OVER, libc::EVFILT_USER, 0, libc::NOTE_TRIGGER);
    }
}

impl Shared {
    /// The numbers of the live ones and of the members of the groups they lead.
    fn ids(&self) -> HashSet<u64> {
        let live = self.live.lock().unwrap().clone();
        let members = live
            .keys()
            .flat_map(|pid| pids(PROC_PGRP_ONLY, *pid as u32))
            .filter_map(|pid| Some(unique(pid)?.id));

        live.values().map(|known| known.id).chain(members).collect()
    }

    /// Adds or triggers one event. `false` when the system refuses, for a process because it is gone.
    fn change(&self, ident: usize, filter: i16, flags: u16, fflags: u32) -> bool {
        let Some(queue) = &self.queue else {
            return false;
        };
        let change = libc::kevent {
            ident,
            filter,
            flags,
            fflags,
            data: 0,
            udata: std::ptr::null_mut(),
        };

        // SAFETY: one valid change is passed with its count, and no event is asked for.
        unsafe {
            libc::kevent(
                queue.as_raw_fd(),
                &change,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            ) == 0
        }
    }

    /// Follows `pid` and everything it has started so far. Whether there was anything new.
    fn follow(&self, pid: libc::pid_t) -> bool {
        let mut waiting = vec![pid];
        let mut new = false;

        while let Some(pid) = waiting.pop() {
            let Some(info) = unique(pid) else { continue };
            let known = Known {
                id: info.id,
                parent: false,
            };

            {
                let mut live = self.live.lock().unwrap();

                if live.get(&pid).is_some_and(|before| before.id == info.id) {
                    continue;
                }

                live.insert(pid, known);
            }

            new = true;

            let followed = self.change(
                pid as usize,
                libc::EVFILT_PROC,
                libc::EV_ADD | libc::EV_CLEAR,
                libc::NOTE_FORK | libc::NOTE_EXIT,
            );

            // It may have forked before it was followed.
            waiting.extend(pids(PROC_PPID_ONLY, pid as u32));

            if !followed {
                waiting.extend(self.left_by(pid));
            }
        }

        new
    }

    /// The children of `pid`, and the group it is in when one of ours leads that: a grandchild whose parent is gone already is still
    /// in there.
    fn below(&self, pid: libc::pid_t) -> Vec<libc::pid_t> {
        let mut below = pids(PROC_PPID_ONLY, pid as u32);
        // SAFETY: a plain syscall with an integer argument.
        let group = unsafe { libc::getpgid(pid) };

        if group == pid || (group > 0 && self.live.lock().unwrap().contains_key(&group)) {
            below.extend(pids(PROC_PGRP_ONLY, group as u32));
        }

        below
    }

    /// `pid` has forked. The kernel says so a moment before it lists the child, and a shell in the middle can be gone just as soon, so
    /// this looks until there is one.
    fn forked(&self, pid: libc::pid_t) {
        let started = Instant::now();

        loop {
            let mut new = false;

            for child in self.below(pid) {
                new |= self.follow(child);
            }

            if new || started.elapsed() > CHILD_PATIENCE {
                return;
            }

            std::hint::spin_loop();
        }
    }

    /// What `pid` left behind: those born to it, and those in the group it led. Only what descends from it can be in there, so that
    /// finds one whose parent came and went unseen, too.
    fn left_by(&self, pid: libc::pid_t) -> Vec<libc::pid_t> {
        let Some(known) = self.live.lock().unwrap().get(&pid).copied() else {
            return Vec::new();
        };
        let mut left = pids(PROC_PGRP_ONLY, pid as u32);

        left.retain(|member| *member != pid);

        if known.parent {
            left.extend(
                all()
                    .into_iter()
                    .filter(|(_, born_to)| *born_to == known.id)
                    .map(|(process, _)| process.pid),
            );
        }

        left
    }

    fn run(&self) {
        crate::thread_hardening::this_thread();
        // It sleeps but for a moment after each fork, and that moment decides whether a short-lived shell is seen on a busy machine.
        // SAFETY: a plain call on this thread.
        unsafe {
            libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0);
        }

        let Some(queue) = &self.queue else { return };
        // Processes to look at once more, and when.
        let mut again: Vec<(Instant, libc::pid_t)> = Vec::new();

        loop {
            let now = Instant::now();

            again.retain(|(due, pid)| {
                if *due > now {
                    return true;
                }

                for child in self.below(*pid) {
                    self.follow(child);
                }

                false
            });

            let wait = libc::timespec {
                tv_sec: 0,
                tv_nsec: CHILD_PATIENCE.as_nanos() as libc::c_long,
            };
            // SAFETY: an all-zero event is a valid out-parameter, passed with a count of one.
            let event = unsafe {
                let mut event: libc::kevent = std::mem::zeroed();
                let count = libc::kevent(
                    queue.as_raw_fd(),
                    std::ptr::null(),
                    0,
                    &mut event,
                    1,
                    if again.is_empty() {
                        std::ptr::null()
                    } else {
                        &wait
                    },
                );

                if count == 0 {
                    continue;
                }

                if count < 0 {
                    if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                        continue;
                    }

                    return;
                }

                event
            };

            if event.filter == libc::EVFILT_USER {
                return;
            }

            let pid = event.ident as libc::pid_t;

            if event.fflags & libc::NOTE_FORK != 0 {
                if let Some(known) = self.live.lock().unwrap().get_mut(&pid) {
                    known.parent = true;
                }

                self.forked(pid);
                // One event can stand for several forks, of which the last is not listed yet.
                again.push((Instant::now() + CHILD_PATIENCE, pid));
            }

            if event.fflags & libc::NOTE_EXIT != 0 {
                for child in self.left_by(pid) {
                    self.follow(child);
                }

                self.live.lock().unwrap().remove(&pid);
            }
        }
    }
}
