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

/// The process that connected `stream`, when it runs as this user.
pub fn peer(stream: &UnixStream) -> Option<u32> {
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

        assert_eq!(peer(&one), Some(std::process::id()));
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
