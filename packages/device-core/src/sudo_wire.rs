//! What passes between the app and the two programs of `sudo` for coding agents (`sudo.rs`, `sudo_client.rs`): one length and
//! JSON a message over a private Unix socket, and once the caller's standard input, output and error as descriptors.

use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::net::UnixStream;
use std::time::Instant;

use serde::{de::DeserializeOwned, Deserialize, Serialize};

/// The longest message: a command line at the systems' own limits fits.
const MAX_MESSAGE: usize = 1024 * 1024;

/// Standard input, output and error of the command that runs `sudo`.
pub type Stdio = [OwnedFd; 3];

/// What a caller sends: a command of an agent that wants `sudo args`. Comes with [`Stdio`].
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub session: String,
}

/// Sends the password, to the app's own process only and once that said it is [`Progress::Ready`]. Its bytes and nothing around
/// them: what turns text into JSON and back leaves copies behind.
pub fn write_password(to: &mut impl Write, password: &str) -> io::Result<()> {
    let length = u32::try_from(password.len()).map_err(|_| io::Error::other("too long"))?;

    to.write_all(&length.to_be_bytes())?;
    to.write_all(password.as_bytes())
}

pub fn read_password(from: &mut impl Read) -> io::Result<Wiped> {
    let mut length = [0u8; 4];

    from.read_exact(&mut length)?;
    read_bytes(from, length)
}

/// The app's answer to a [`Request`].
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Exit(i32),
    /// The command did not run, with why.
    Refused(String),
}

/// What the app starts its own process for: this command, once the password was accepted.
#[derive(Serialize, Deserialize)]
pub struct Execute {
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub sudo: String,
}

/// What that process says back.
#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Progress {
    /// Closed to other programs of this user, and waiting for the password ([`write_password`]).
    Ready,
    /// `sudo` lets the command run, which starts once the app says so ([`GO`]). `asked` is false when it did so without a look at the
    /// password: another way in came first, such as a finger or what it remembers for everybody.
    Verified {
        asked: bool,
    },
    /// `sudo` says the password is wrong.
    WrongPassword(String),
    Refused(String),
    Exit(i32),
}

pub const GO: u8 = b'g';

pub fn write_message(to: &mut impl Write, message: &impl Serialize) -> io::Result<()> {
    // Room for a password from the start: a buffer that grows leaves its old bytes behind.
    let mut body = Wiped(Vec::with_capacity(8 * 1024));

    serde_json::to_writer(&mut body.0, message)?;

    let length = u32::try_from(body.len()).map_err(|_| io::Error::other("too long"))?;

    if body.len() > MAX_MESSAGE {
        return Err(io::Error::other("the command line is too long"));
    }

    to.write_all(&length.to_be_bytes())?;
    to.write_all(&body)?;
    to.flush()
}

pub fn read_message<T: DeserializeOwned>(from: &mut impl Read) -> io::Result<T> {
    let mut length = [0u8; 4];

    from.read_exact(&mut length)?;
    read_body(from, length)
}

fn read_body<T: DeserializeOwned>(from: &mut impl Read, length: [u8; 4]) -> io::Result<T> {
    Ok(serde_json::from_slice(&read_bytes(from, length)?)?)
}

fn read_bytes(from: &mut impl Read, length: [u8; 4]) -> io::Result<Wiped> {
    let length = u32::from_be_bytes(length) as usize;

    if length > MAX_MESSAGE {
        return Err(io::Error::other("the message is too long"));
    }

    let mut body = Wiped(vec![0u8; length]);

    from.read_exact(&mut body)?;

    Ok(body)
}

/// Bytes that are overwritten when they are dropped: a message can hold the password.
pub struct Wiped(Vec<u8>);

impl std::ops::Deref for Wiped {
    type Target = Vec<u8>;

    fn deref(&self) -> &Vec<u8> {
        &self.0
    }
}

impl std::ops::DerefMut for Wiped {
    fn deref_mut(&mut self) -> &mut Vec<u8> {
        &mut self.0
    }
}

impl Drop for Wiped {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

/// Overwrites `bytes` in a way the compiler keeps. (`zeroize` is not linked by the host, which uses this too.)
pub fn wipe(bytes: &mut [u8]) {
    for byte in bytes {
        // SAFETY: a valid, exclusive reference to one byte.
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
}

/// [`write_message`] with the descriptors of `files` beside its first bytes.
pub fn write_with_files(
    to: &mut UnixStream,
    message: &impl Serialize,
    files: &[impl AsRawFd; 3],
) -> io::Result<()> {
    let body = serde_json::to_vec(message)?;
    let length = u32::try_from(body.len()).map_err(|_| io::Error::other("too long"))?;

    if body.len() > MAX_MESSAGE {
        return Err(io::Error::other("the command line is too long"));
    }

    let descriptors = [
        files[0].as_raw_fd(),
        files[1].as_raw_fd(),
        files[2].as_raw_fd(),
    ];
    let mut head = length.to_be_bytes();
    let mut part = libc::iovec {
        iov_base: head.as_mut_ptr().cast(),
        iov_len: head.len(),
    };
    let mut control = Control::new();
    // SAFETY: an all-zero `msghdr` is a valid empty one.
    let mut header: libc::msghdr = unsafe { std::mem::zeroed() };

    header.msg_iov = &raw mut part;
    header.msg_iovlen = 1;
    header.msg_control = control.0.as_mut_ptr().cast();
    header.msg_controllen = control.0.len() as _;

    // SAFETY: the control buffer is aligned and large enough for one header with three descriptors (`Control`), so the
    // first header is inside it, and every pointer in `header` is to memory that outlives the call.
    let sent = unsafe {
        let first = libc::CMSG_FIRSTHDR(&raw const header);

        (*first).cmsg_level = libc::SOL_SOCKET;
        (*first).cmsg_type = libc::SCM_RIGHTS;
        (*first).cmsg_len = libc::CMSG_LEN(std::mem::size_of_val(&descriptors) as u32) as _;
        std::ptr::copy_nonoverlapping(
            descriptors.as_ptr().cast::<u8>(),
            libc::CMSG_DATA(first),
            std::mem::size_of_val(&descriptors),
        );
        header.msg_controllen = libc::CMSG_SPACE(std::mem::size_of_val(&descriptors) as u32) as _;

        libc::sendmsg(to.as_raw_fd(), &raw const header, 0)
    };

    if sent != head.len() as isize {
        return Err(if sent < 0 {
            io::Error::last_os_error()
        } else {
            io::Error::other("the first bytes were cut")
        });
    }

    to.write_all(&body)?;
    to.flush()
}

/// A stream that has said all it says by `until`, however slowly it says it.
struct Hurried<'a> {
    from: &'a mut UnixStream,
    until: Option<Instant>,
}

impl Hurried<'_> {
    /// Sets how long the next read may take.
    fn next(&self) -> io::Result<()> {
        let Some(until) = self.until else {
            return Ok(());
        };
        let left = until.saturating_duration_since(Instant::now());

        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }

        self.from.set_read_timeout(Some(left))
    }
}

impl Read for Hurried<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.next()?;
        self.from.read(buffer)
    }
}

/// The first message of a connection, with the three descriptors that came beside it, if any did. Every descriptor received
/// is closed when it is dropped, whatever is wrong with the message, and none is passed on to a child. The whole message has to
/// be there by `until`, when that is given.
pub fn read_with_files<T: DeserializeOwned>(
    from: &mut UnixStream,
    until: Option<Instant>,
) -> io::Result<(T, Option<Stdio>)> {
    let mut from = Hurried { from, until };

    from.next()?;

    let mut head = [0u8; 4];
    let mut part = libc::iovec {
        iov_base: head.as_mut_ptr().cast(),
        iov_len: head.len(),
    };
    let mut control = Control::new();
    // SAFETY: an all-zero `msghdr` is a valid empty one.
    let mut header: libc::msghdr = unsafe { std::mem::zeroed() };

    header.msg_iov = &raw mut part;
    header.msg_iovlen = 1;
    header.msg_control = control.0.as_mut_ptr().cast();
    header.msg_controllen = control.0.len() as _;

    // SAFETY: every pointer in `header` is to memory that outlives the call.
    let read = unsafe { libc::recvmsg(from.from.as_raw_fd(), &raw mut header, CLOSED_IN_CHILDREN) };

    if read < 0 {
        return Err(io::Error::last_os_error());
    }

    let mut received = Vec::new();

    let end = control.0.as_ptr() as usize + (header.msg_controllen as usize).min(control.0.len());

    // SAFETY: the headers are walked with the system's own macros over what `recvmsg` wrote, and a descriptor is read only
    // where it wrote one (`end`): a message that was cut still says its full length. Each is new to this process and owned by
    // nobody else.
    unsafe {
        let mut next = libc::CMSG_FIRSTHDR(&raw const header);

        while !next.is_null() {
            if (*next).cmsg_level == libc::SOL_SOCKET && (*next).cmsg_type == libc::SCM_RIGHTS {
                let first = libc::CMSG_DATA(next).cast::<libc::c_int>();
                let bytes = ((*next).cmsg_len as usize)
                    .saturating_sub(libc::CMSG_LEN(0) as usize)
                    .min(end.saturating_sub(first as usize));

                for index in 0..bytes / std::mem::size_of::<libc::c_int>() {
                    let descriptor = OwnedFd::from_raw_fd(first.add(index).read_unaligned());

                    libc::fcntl(descriptor.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC);
                    received.push(descriptor);
                }
            }

            next = libc::CMSG_NXTHDR(&raw const header, next);
        }
    }

    if header.msg_flags & libc::MSG_CTRUNC != 0 || received.len() > 3 {
        return Err(io::Error::other("too many descriptors"));
    }

    let read = read as usize;

    if read < head.len() {
        from.read_exact(&mut head[read..])?;
    }

    Ok((read_body(&mut from, head)?, received.try_into().ok()))
}

#[cfg(target_os = "linux")]
const CLOSED_IN_CHILDREN: libc::c_int = libc::MSG_CMSG_CLOEXEC;
/// macOS has no such flag: [`read_with_files`] sets it on each descriptor right after.
#[cfg(not(target_os = "linux"))]
const CLOSED_IN_CHILDREN: libc::c_int = 0;

/// Room for as many descriptors as either system lets anybody send at once (253 on Linux, about 500 on macOS), aligned as a header
/// must be. Three are wanted, and the rest are closed: macOS gives a process every descriptor of a message that was cut, and
/// one it cannot see it could never close.
#[repr(align(8))]
struct Control([u8; 4096]);

impl Control {
    fn new() -> Self {
        Self([0; 4096])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    #[test]
    fn hands_over_a_message_with_the_three_descriptors() {
        let (mut one, mut two) = UnixStream::pair().unwrap();
        let (mut reader, writer) = std::io::pipe().unwrap();
        let null = || File::open("/dev/null").unwrap();
        let files = [null(), File::from(OwnedFd::from(writer)), null()];
        let request = Request {
            args: vec!["id".into(), "ä\n".into()],
            cwd: "/".into(),
            env: BTreeMap::new(),
            session: "s".into(),
        };

        write_with_files(&mut one, &request, &files).unwrap();
        drop(files);

        let (got, received) = read_with_files::<Request>(&mut two, None).unwrap();

        assert_eq!(got.args, ["id", "ä\n"]);

        let [_, output, _] = received.unwrap();
        let mut output = File::from(output);

        output.write_all(b"through").unwrap();
        drop(output);

        let mut text = String::new();

        reader.read_to_string(&mut text).unwrap();
        assert_eq!(text, "through");
    }

    /// More descriptors than the three end the connection, and every one that arrived is closed with it.
    #[test]
    fn too_many_descriptors_are_refused_and_not_kept() {
        for count in [4, 14, 250] {
            refuses_and_closes(count);
        }
    }

    fn refuses_and_closes(count: usize) {
        let (one, mut two) = UnixStream::pair().unwrap();
        let (reader, writer) = std::io::pipe().unwrap();
        let descriptors = vec![writer.as_raw_fd(); count];
        let mut control = [0u64; 512];
        let mut head = [0u8; 4];
        let mut part = libc::iovec {
            iov_base: head.as_mut_ptr().cast(),
            iov_len: head.len(),
        };
        let size = std::mem::size_of_val(descriptors.as_slice());

        // SAFETY: as in `write_with_files`, with a buffer that holds them all.
        unsafe {
            let mut header: libc::msghdr = std::mem::zeroed();

            header.msg_iov = &raw mut part;
            header.msg_iovlen = 1;
            header.msg_control = control.as_mut_ptr().cast();
            header.msg_controllen = libc::CMSG_SPACE(size as u32) as _;

            let first = libc::CMSG_FIRSTHDR(&raw const header);

            (*first).cmsg_level = libc::SOL_SOCKET;
            (*first).cmsg_type = libc::SCM_RIGHTS;
            (*first).cmsg_len = libc::CMSG_LEN(size as u32) as _;
            std::ptr::copy_nonoverlapping(
                descriptors.as_ptr().cast::<u8>(),
                libc::CMSG_DATA(first),
                size,
            );
            assert_eq!(libc::sendmsg(one.as_raw_fd(), &raw const header, 0), 4);
        }

        assert!(read_with_files::<Request>(&mut two, None).is_err());
        drop(writer);

        // The pipe ends only when no copy of its other side is left open here.
        let mut text = String::new();
        let mut reader = File::from(OwnedFd::from(reader));

        assert_eq!(reader.read_to_string(&mut text).unwrap(), 0);
    }

    #[test]
    fn a_message_without_descriptors_says_so_and_a_long_one_is_refused() {
        let (mut one, mut two) = UnixStream::pair().unwrap();

        write_message(&mut one, &"x").unwrap();
        assert!(read_with_files::<String>(&mut two, None)
            .unwrap()
            .1
            .is_none());

        one.write_all(&u32::MAX.to_be_bytes()).unwrap();
        assert!(read_with_files::<String>(&mut two, None).is_err());
    }

    /// A caller that sends a byte now and then never runs into a limit on each read.
    #[test]
    fn a_message_said_slowly_ends_at_its_time() {
        let (mut one, mut two) = UnixStream::pair().unwrap();
        let slow = std::thread::spawn(move || {
            let _ = one.write_all(&1000u32.to_be_bytes());

            while one.write_all(b" ").is_ok() {
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        });
        let started = Instant::now();
        let until = started + std::time::Duration::from_millis(200);

        assert!(read_with_files::<String>(&mut two, Some(until)).is_err());
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        drop(two);
        slow.join().unwrap();
    }
}
