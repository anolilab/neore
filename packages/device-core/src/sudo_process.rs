//! Who is at the other end of a socket, and where it comes from: the process, its parents and whether one runs as root, as the
//! system tells it and never as the process says.

use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;

/// A process as the system describes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Info {
    pub effective_uid: u32,
    pub parent: u32,
}

/// The most parents looked at: a command of an agent is a few processes below it.
const MAX_DEPTH: usize = 64;

/// Whether `pid` is `ancestor` or was started by it, however many processes lie between. One whose parent has ended belongs
/// to the system by now and is nobody's.
pub fn descends_from(pid: u32, ancestor: u32) -> bool {
    let mut at = pid;

    for _ in 0..MAX_DEPTH {
        if at == ancestor {
            return true;
        }

        match info(at) {
            Some(found) if found.parent > 1 => at = found.parent,
            _ => return false,
        }
    }

    false
}

#[cfg(target_os = "linux")]
pub fn info(pid: u32) -> Option<Info> {
    parse_status(&std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?)
}

/// `/proc/<pid>/status`: `Uid:` lists the real, effective, saved and filesystem ids.
#[cfg(any(target_os = "linux", test))]
fn parse_status(status: &str) -> Option<Info> {
    let field = |name: &str| {
        status
            .lines()
            .find_map(|line| line.strip_prefix(name))
            .map(str::trim)
    };

    Some(Info {
        effective_uid: field("Uid:")?.split_whitespace().nth(1)?.parse().ok()?,
        parent: field("PPid:")?.parse().ok()?,
    })
}

#[cfg(target_os = "macos")]
pub fn info(pid: u32) -> Option<Info> {
    /// `struct proc_bsdshortinfo` of `<sys/proc_info.h>`: the one flavour the system answers for another user's process.
    #[repr(C)]
    #[derive(Default)]
    struct ShortInfo {
        pid: u32,
        ppid: u32,
        pgid: u32,
        status: u32,
        comm: [u8; 16],
        flags: u32,
        uid: u32,
        gid: u32,
        ruid: u32,
        rgid: u32,
        svuid: u32,
        svgid: u32,
        rfu: u32,
    }

    const PROC_PIDT_SHORTBSDINFO: libc::c_int = 13;

    let mut short = ShortInfo::default();
    let size = std::mem::size_of::<ShortInfo>() as libc::c_int;
    // SAFETY: the buffer is a `repr(C)` struct of the size given, and outlives the call.
    let read = unsafe {
        libc::proc_pidinfo(
            i32::try_from(pid).ok()?,
            PROC_PIDT_SHORTBSDINFO,
            0,
            std::ptr::from_mut(&mut short).cast(),
            size,
        )
    };

    (read == size && short.pid == pid).then_some(Info {
        effective_uid: short.uid,
        parent: short.ppid,
    })
}

/// When a process of this user started, in the system's own count: with its id, what tells it from a later one of that id.
#[cfg(target_os = "linux")]
fn started(pid: u32) -> Option<u64> {
    parse_started(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
}

/// `/proc/<pid>/stat`: the start is the 22nd field, and the 2nd is a name that can hold spaces and brackets.
#[cfg(any(target_os = "linux", test))]
fn parse_started(stat: &str) -> Option<u64> {
    let (_, after) = stat.rsplit_once(')')?;

    after.split_whitespace().nth(19)?.parse().ok()
}

#[cfg(target_os = "macos")]
fn started(pid: u32) -> Option<u64> {
    // SAFETY: an all-zero `proc_bsdinfo` is a valid one: integers and arrays of them.
    let mut found: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: the buffer is of the size given, and outlives the call.
    let read = unsafe {
        libc::proc_pidinfo(
            i32::try_from(pid).ok()?,
            libc::PROC_PIDTBSDINFO,
            0,
            std::ptr::from_mut(&mut found).cast(),
            size,
        )
    };

    (read == size && found.pbi_pid == pid)
        .then(|| found.pbi_start_tvsec * 1_000_000 + found.pbi_start_tvusec)
}

/// The process at the other end of a connection. An id alone is given to another process once this one ends, so it is asked
/// again after everything that was read under it ([`Self::is_still_there`]).
pub struct Peer {
    /// Linux from 6.5 on: names this one process for good.
    #[cfg(target_os = "linux")]
    handle: Option<std::os::fd::OwnedFd>,
    pub pid: u32,
    started: u64,
}

impl Peer {
    /// Who connected `stream`, when it runs as this user. To be asked right after the connection was taken.
    pub fn of(stream: &UnixStream) -> Option<Self> {
        let pid = connected(stream)?;

        Some(Self {
            #[cfg(target_os = "linux")]
            handle: handle(stream),
            pid,
            started: started(pid)?,
        })
    }

    /// Whether the id is still that process's: then it was all the time since [`Self::of`].
    pub fn is_still_there(&self) -> bool {
        #[cfg(target_os = "linux")]
        if self.handle.as_ref().is_some_and(has_ended) {
            return false;
        }

        started(self.pid) == Some(self.started)
    }
}

#[cfg(target_os = "linux")]
fn handle(stream: &UnixStream) -> Option<std::os::fd::OwnedFd> {
    use std::os::fd::FromRawFd;

    /// `<asm-generic/socket.h>`, which `libc` does not have for every C library.
    const SO_PEERPIDFD: libc::c_int = 77;

    let mut descriptor: libc::c_int = -1;
    let mut size = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
    // SAFETY: the buffer is an integer of the size given, and outlives the call.
    let answered = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            SO_PEERPIDFD,
            std::ptr::from_mut(&mut descriptor).cast(),
            &raw mut size,
        )
    };

    // SAFETY: a new descriptor that nothing else owns.
    (answered == 0 && descriptor >= 0)
        .then(|| unsafe { std::os::fd::OwnedFd::from_raw_fd(descriptor) })
}

/// A process's descriptor can be read once the process has ended.
#[cfg(target_os = "linux")]
fn has_ended(handle: &std::os::fd::OwnedFd) -> bool {
    let mut poll = libc::pollfd {
        fd: handle.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };

    // SAFETY: one valid `pollfd`, which outlives the call.
    unsafe { libc::poll(&raw mut poll, 1, 0) != 0 }
}

/// The id of the process that connected `stream`, when it runs as this user.
fn connected(stream: &UnixStream) -> Option<u32> {
    let fd = stream.as_raw_fd();
    // SAFETY: takes nothing and cannot fail.
    let own_uid = unsafe { libc::geteuid() };

    #[cfg(target_os = "linux")]
    {
        let mut credentials = libc::ucred {
            pid: 0,
            uid: 0,
            gid: 0,
        };
        let mut size = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        // SAFETY: the buffer is a `ucred` of the size given, and outlives the call.
        let answered = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                std::ptr::from_mut(&mut credentials).cast(),
                &raw mut size,
            )
        };

        (answered == 0 && credentials.uid == own_uid)
            .then(|| u32::try_from(credentials.pid).ok())
            .flatten()
            .filter(|pid| *pid > 0)
    }

    #[cfg(target_os = "macos")]
    {
        let (mut uid, mut gid) = (0, 0);

        // SAFETY: both pointers are to live integers of the right type.
        if unsafe { libc::getpeereid(fd, &raw mut uid, &raw mut gid) } != 0 || uid != own_uid {
            return None;
        }

        let mut pid: libc::pid_t = 0;
        let mut size = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
        // SAFETY: the buffer is a `pid_t` of the size given, and outlives the call.
        let answered = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_LOCAL,
                libc::LOCAL_PEERPID,
                std::ptr::from_mut(&mut pid).cast(),
                &raw mut size,
            )
        };

        (answered == 0)
            .then(|| u32::try_from(pid).ok())
            .flatten()
            .filter(|pid| *pid > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describes_a_process_and_its_parents() {
        let own = std::process::id();
        let parent = std::os::unix::process::parent_id();

        assert_eq!(info(own).map(|info| info.parent), Some(parent));
        // Root's own first process.
        assert_eq!(info(1).map(|info| info.effective_uid), Some(0));
        assert!(descends_from(own, own) && descends_from(own, parent));
        assert!(!descends_from(parent, own));
    }

    #[test]
    fn a_process_whose_parent_ended_descends_from_nobody() {
        let mut shell = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 30 >/dev/null 2>&1 & echo $!"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();

        std::io::BufRead::read_line(
            &mut std::io::BufReader::new(shell.stdout.take().unwrap()),
            &mut line,
        )
        .unwrap();
        shell.wait().unwrap();

        let left: u32 = line.trim().parse().unwrap();

        assert!(!descends_from(left, std::process::id()));
        std::process::Command::new("/bin/kill")
            .arg(left.to_string())
            .status()
            .unwrap();
    }

    #[test]
    fn names_the_process_at_the_other_end() {
        let (one, _other) = UnixStream::pair().unwrap();
        let mut peer = Peer::of(&one).unwrap();

        assert_eq!(peer.pid, std::process::id());
        assert!(peer.is_still_there());

        // Another process of that id.
        peer.started += 1;
        assert!(!peer.is_still_there());
    }

    #[test]
    fn a_process_that_ended_is_not_there() {
        let mut sleeping = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let peer = Peer {
            #[cfg(target_os = "linux")]
            handle: None,
            pid: sleeping.id(),
            started: started(sleeping.id()).unwrap(),
        };

        assert!(peer.is_still_there());
        sleeping.kill().unwrap();
        sleeping.wait().unwrap();
        assert!(!peer.is_still_there());
    }

    #[test]
    fn reads_a_start_behind_any_name() {
        let stat = format!("42 (a) b (c) S 7 {} 9001 5", ["0"; 17].join(" "));

        assert_eq!(parse_started(&stat), Some(9001));
        assert_eq!(parse_started("42 (a"), None);
    }

    #[test]
    fn reads_the_effective_user_not_the_real_one() {
        let status = "Name:\tsudo\nPid:\t42\nPPid:\t7\nUid:\t1000\t0\t0\t0\nGid:\t1000\t0\t0\t0\n";

        assert_eq!(
            parse_status(status),
            Some(Info {
                effective_uid: 0,
                parent: 7
            })
        );
        assert!(parse_status("Name:\tsudo\n").is_none());
    }
}
