//! The desktop's side of a server reached over SSH: the `ssh` child, the pinned host keys, the passphrase
//! pipes and the frame client for `neore-host` (`host.rs`, `frame.rs`).
//!
//! It runs the user's own `ssh` and reads no `~/.ssh/config` (`-F`): every option that matters is on the command
//! line, and nothing a page supplies reaches the remote command. The only channel to the server is the ssh
//! child's stdin and stdout; no port is forwarded and nothing here listens.
//!
//! Host keys are pinned in a store of our own (`SshPaths::known_hosts`), never in the user's `known_hosts`.
//! Before ssh runs, the key the server presents is read without authenticating (`ssh-keyscan`) and compared with
//! the pin; ssh then enforces the same store with `StrictHostKeyChecking=yes`, so a key that changes between the
//! two is refused there.
//!
//! A key passphrase is asked through `SSH_ASKPASS`: a tiny script talks to this process over two named pipes in a
//! private directory, so the answer lives in memory and in ssh's own stdin, and in no file.

use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::frame::{chunk_of, read_frame, stream_chunk_of, CHUNK_TAG, STDERR_TAG};
use crate::host::PROTOCOL_VERSION;
use crate::launch::Reaped;
use crate::outbox::Outbox;

/// The `neore-host` version the desktop expects to find in `~/.neore/host/<version>/` (S4 uploads it).
pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");

/// How long a connection may take once nobody is being asked anything.
pub const CONNECT_PATIENCE: Duration = Duration::from_secs(6 * 60);

/// How long ending a master may take before its `ssh -O exit` is killed.
const EXIT_MASTER_PATIENCE: Duration = Duration::from_secs(5);

/// A Unix socket path holds 104 bytes on macOS. ssh appends a dot and 16 random characters to the control path
/// while it binds, and `%C` is 40 hex characters.
const CONTROL_PATH_MARGIN: usize = 1 + IDENTITY_TAG_LEN + 40 + 1 + 16 + 1;
/// `identity_tag`: `k`, eight hex characters and a dash, in front of `%C` when a key file is used.
const IDENTITY_TAG_LEN: usize = 10;
const SOCKET_PATH_LIMIT: usize = 104;

/// Key types worth pinning, best first. DSA is long dead.
const KEY_TYPES: [&str; 5] = [
    "ssh-ed25519",
    "ecdsa-sha2-nistp256",
    "ecdsa-sha2-nistp384",
    "ecdsa-sha2-nistp521",
    "ssh-rsa",
];

/// Whether Neore shares one connection between sessions (`ControlMaster`). It does not on Windows: whether Win32
/// OpenSSH could is not known yet (the CI step "Measure ssh ControlMaster (Windows)" records it), so a server there
/// gets one ssh process of its own and the window says so.
pub const MULTIPLEXING: bool = cfg!(unix);

#[cfg(unix)]
const NULL_DEVICE: &str = "/dev/null";
#[cfg(not(unix))]
const NULL_DEVICE: &str = "NUL";

/// Where a server is and how to log in. The page supplies it, so [`Target::validate`] runs before it is used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    /// Where the server was paired: its identity, whatever address a connection dials.
    pub address: String,
    /// The server's other addresses, set in the local window (`ssh_route.rs`).
    pub alternates: Vec<String>,
    pub forward_agent: bool,
    pub identity_file: Option<String>,
    pub port: u16,
    /// The one of `alternates` a connection dials instead of `address`.
    pub route: Option<String>,
    pub user: String,
}

impl Target {
    /// Rejects anything that could be read as an ssh option or break out of its argument.
    pub fn validate(&self) -> Result<(), String> {
        let address_ok = [self.address.as_str(), self.dial()].iter().all(|address| {
            (1..=253).contains(&address.len())
                && !address.starts_with(['-', '.'])
                && address
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b':'))
        });
        let user_ok = (1..=32).contains(&self.user.len())
            && !self.user.starts_with(['-', '.'])
            && self
                .user
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));

        if !address_ok {
            return Err("the server address is invalid".into());
        }

        if !user_ok {
            return Err("the user name is invalid".into());
        }

        if self.port == 0 {
            return Err("the port is invalid".into());
        }

        if let Some(file) = &self.identity_file {
            let path = Path::new(file);

            if file.len() > 1000
                || file.contains(['\0', '"', '\n', '\r', '%'])
                || !path.is_absolute()
            {
                return Err("the key file must be an absolute path".into());
            }
        }

        Ok(())
    }

    /// The address a connection dials.
    pub fn dial(&self) -> &str {
        self.route.as_deref().unwrap_or(&self.address)
    }

    /// The name known_hosts files this host under: the address, or `[address]:port` off port 22.
    pub fn host_spec(&self) -> String {
        if self.port == 22 {
            self.address.clone()
        } else {
            format!("[{}]:{}", self.address, self.port)
        }
    }

    fn label(&self) -> String {
        format!("{}@{}:{}", self.user, self.address, self.port)
    }
}

/// Where the SSH state lives, under the app's data dir.
#[derive(Clone, Debug)]
pub struct SshPaths {
    /// One private directory per connection holds its two passphrase pipes.
    pub askpass_dir: PathBuf,
    pub askpass_script: PathBuf,
    /// `ControlPath` is `<control_dir>/%C`.
    pub control_dir: PathBuf,
    /// The pinned host keys. Neore never writes the user's `~/.ssh/known_hosts`.
    pub known_hosts: PathBuf,
}

impl SshPaths {
    /// The layout under `data_dir`. The control sockets move to `<home>/.neore/cm` when the data dir is too deep
    /// for a Unix socket path (macOS's default is), never to `/tmp`.
    pub fn under(data_dir: &Path, home: Option<&Path>) -> Self {
        let root = data_dir.join("ssh");
        let preferred = root.join("cm");
        let fits = |dir: &Path| dir.as_os_str().len() + CONTROL_PATH_MARGIN <= SOCKET_PATH_LIMIT;
        let control_dir = match home.map(|home| home.join(".neore").join("cm")) {
            Some(short) if !fits(&preferred) => short,
            _ => preferred,
        };

        SshPaths {
            askpass_dir: root.join("askpass"),
            askpass_script: root.join("neore-askpass"),
            control_dir,
            known_hosts: root.join("known_hosts"),
        }
    }

    /// A name for this installation, drawn once and kept beside the pinned keys: it tells apart the agent sockets of
    /// two desktops that use one account on a server.
    pub fn desktop_tag(&self) -> io::Result<String> {
        // Two first connections must not each draw a tag and keep only one.
        static DRAWING: Mutex<()> = Mutex::new(());
        let _drawing = DRAWING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        let file = self
            .known_hosts
            .parent()
            .map_or_else(|| PathBuf::from("desktop-id"), |dir| dir.join("desktop-id"));

        if let Some(tag) = fs::read_to_string(&file)
            .ok()
            .map(|text| text.trim().to_owned())
            .filter(|tag| crate::launch::is_desktop_tag(tag))
        {
            return Ok(tag);
        }

        let tag = crate::install::desktop_tag();

        if let Some(dir) = file.parent() {
            private_dir(dir)?;
        }

        fs::write(&file, format!("{tag}\n"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            fs::set_permissions(&file, fs::Permissions::from_mode(0o600))?;
        }

        Ok(tag)
    }

    /// Creates the directories (0700) and checks the control path fits a socket.
    fn prepare(&self) -> Result<(), String> {
        if self.control_dir.as_os_str().len() + CONTROL_PATH_MARGIN > SOCKET_PATH_LIMIT
            && cfg!(unix)
        {
            return Err(format!(
                "the control socket folder is too deep for a Unix socket: {}",
                self.control_dir.display()
            ));
        }

        for dir in [
            self.known_hosts.parent(),
            Some(self.askpass_dir.as_path()),
            Some(self.control_dir.as_path()),
        ]
        .into_iter()
        .flatten()
        {
            private_dir(dir).map_err(|error| format!("{}: {error}", dir.display()))?;
        }

        Ok(())
    }
}

/// Creates `dir` and its parents, the last one owner-only.
fn private_dir(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
    }

    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)
    }
}

/// A short tag for what a master's socket must also tell apart, empty when there is nothing: the key file a target logs in
/// with, so two servers with one destination and different keys never share a multiplexed master (and its authenticated
/// session), and for a route the server it leads to. ssh checks no host key when it joins a master that is up, and `%C`
/// covers the dialled address alone: without the name, a session for one server would ride a master another server
/// opened at that address.
fn identity_tag(target: &Target) -> String {
    let file = target.identity_file.as_deref();
    let (kind, digest) = match (&target.route, file) {
        (None, None) => return String::new(),
        (None, Some(file)) => ('k', Sha256::digest(file.as_bytes())),
        (Some(_), file) => (
            'r',
            Sha256::digest(format!(
                "{}\0{}",
                target.host_spec(),
                file.unwrap_or_default()
            )),
        ),
    };

    format!(
        "{kind}{:02x}{:02x}{:02x}{:02x}-",
        digest[0], digest[1], digest[2], digest[3]
    )
}

/// Whether two targets use one master: what names its socket, and the agent forwarding it was opened with.
pub(crate) fn same_master(a: &Target, b: &Target) -> bool {
    a.dial() == b.dial()
        && a.port == b.port
        && a.user == b.user
        && a.forward_agent == b.forward_agent
        && identity_tag(a) == identity_tag(b)
}

/// A path as an ssh option value: quoted, because a path with a space (`Application Support`) would otherwise
/// end the value, and with `%` escaped, which ssh would read as a token.
fn quoted(path: &str, suffix: &str) -> String {
    format!("\"{}{suffix}\"", path.replace('%', "%%"))
}

/// What an ssh run is for. They share every hardening option and differ in a few.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Session {
    /// The host binary on the stdio pipe, riding (or becoming) the multiplexed master.
    Pipe,
    /// A person's shell on a terminal, riding a master that is already up and never becoming one.
    Terminal,
}

/// The options every ssh run of ours carries, then the control options, then the destination. The remote command
/// is the caller's, appended after the destination.
pub fn ssh_args(target: &Target, paths: &SshPaths) -> Vec<String> {
    build_args(target, paths, Session::Pipe)
}

fn build_args(target: &Target, paths: &SshPaths, session: Session) -> Vec<String> {
    let terminal = session == Session::Terminal;
    let mut args: Vec<String> = Vec::new();
    let mut option = |text: String| {
        args.push("-o".into());
        args.push(text);
    };

    option("StrictHostKeyChecking=yes".into());
    option(format!(
        "UserKnownHostsFile={}",
        quoted(&paths.known_hosts.to_string_lossy(), "")
    ));
    option(format!("GlobalKnownHostsFile={NULL_DEVICE}"));
    // ssh would add keys the server announces to the store, which is the trust prompt's job alone.
    option("UpdateHostKeys=no".into());
    option("CheckHostIP=no".into());
    option("VerifyHostKeyDNS=no".into());
    option("PasswordAuthentication=no".into());
    option("KbdInteractiveAuthentication=no".into());
    // A shell somebody types into is not given the user's agent, whatever the server's opt-in for the pipe.
    option(format!(
        "ForwardAgent={}",
        if target.forward_agent && !terminal {
            "yes"
        } else {
            "no"
        }
    ));
    option("ForwardX11=no".into());

    // Another way to the same server: its key is looked up under the name it was paired and pinned by.
    if target.route.is_some() {
        option(format!("HostKeyAlias={}", target.host_spec()));
    }

    option("ClearAllForwardings=yes".into());
    option("PermitLocalCommand=no".into());
    option("ConnectTimeout=15".into());
    option("ServerAliveInterval=15".into());
    option("ServerAliveCountMax=3".into());
    option("LogLevel=ERROR".into());

    if terminal {
        // All asking happens in the device window, never on the terminal.
        option("BatchMode=yes".into());
        // ssh tries the control socket before it connects. With the master gone it would connect by itself, on
        // the agent's key, as a second connection nobody pinned a lifetime for; this command makes that fail.
        option("ProxyCommand=false".into());
    }

    if MULTIPLEXING {
        option(
            if terminal {
                "ControlMaster=no"
            } else {
                "ControlMaster=auto"
            }
            .into(),
        );
        // `%C` is ssh's own token (a hash of the connection), so it is added after the escaping. It does not
        // cover the key file, so a server using another key must not land on this master: the key file's own
        // tag goes in front.
        option(format!(
            "ControlPath={}",
            quoted(
                &paths.control_dir.to_string_lossy(),
                &format!("/{}%C", identity_tag(target))
            )
        ));
        option("ControlPersist=10m".into());
    }

    if let Some(file) = &target.identity_file {
        args.push("-i".into());
        args.push(file.clone());
        args.push("-o".into());
        args.push("IdentitiesOnly=yes".into());
    }

    // No user config, no system config: this run does what this list says. A terminal gets a tty, and no escape
    // character, because `~C` opens ssh's command line, where a person can add a forward (a listener).
    if terminal {
        args.extend(["-t".into(), "-e".into(), "none".into()]);
    } else {
        args.push("-T".into());
    }

    args.extend(["-F".into(), NULL_DEVICE.into()]);
    args.extend(["-p".into(), target.port.to_string()]);
    args.extend(["-l".into(), target.user.clone()]);
    args.push("--".into());
    args.push(target.dial().to_owned());

    args
}

/// The arguments of an interactive shell on the server through the master that is already up: the program is
/// `ssh`, the desktop puts it on a pseudo-terminal. No remote command, so the server starts the user's own login
/// shell and nothing is built into a command line. Fails when the master is not up, naming it plainly.
pub fn terminal_args(target: &Target, paths: &SshPaths) -> Result<Vec<String>, String> {
    if !cfg!(unix) {
        return Err(
            "a terminal on a server needs a multiplexed connection, which this platform lacks"
                .into(),
        );
    }

    target.validate()?;

    let up = control_within(&control_args(target, paths, "check"));

    if !up {
        return Err(format!("the connection to {} is not up", target.label()));
    }

    Ok(build_args(target, paths, Session::Terminal))
}

/// [`ssh_args`] for a control operation on the multiplexed master (`check`, `exit`) instead of a session: the
/// operation goes before the destination, which is where ssh stops reading options.
pub fn control_args(target: &Target, paths: &SshPaths, operation: &str) -> Vec<String> {
    let mut args = ssh_args(target, paths);
    let at = args.len() - 2;

    args.splice(at..at, ["-O".to_owned(), operation.to_owned()]);

    args
}

/// [`control_args`] that make a port the server serves to itself reachable from this computer, or end that: `forward` or
/// `cancel`. The listener is on this computer's own address only. Every other run clears its forwardings, so this is the
/// one place that says otherwise.
fn forward_args(
    target: &Target,
    paths: &SshPaths,
    operation: &str,
    local: u16,
    remote: u16,
) -> Vec<String> {
    let mut args = control_args(target, paths, operation);

    for arg in &mut args {
        if arg == "ClearAllForwardings=yes" {
            *arg = "ClearAllForwardings=no".into();
        }
    }

    let at = args.len() - 2;

    args.splice(
        at..at,
        [
            "-L".to_owned(),
            format!("127.0.0.1:{local}:localhost:{remote}"),
        ],
    );

    args
}

/// Whether something on the server answers behind a forward. `ssh` takes the connection here in any case, and drops it at once
/// when there is nothing, or the server allows no forwards. A server that waits for a request keeps it.
fn forward_answers(local: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect((Ipv4Addr::LOCALHOST, local)) else {
        return false;
    };

    if stream.set_read_timeout(Some(FORWARD_PROBE)).is_err() {
        return false;
    }

    match stream.read(&mut [0_u8; 1]) {
        Ok(read) => read > 0,
        Err(error) => matches!(
            error.kind(),
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
        ),
    }
}

/// Brings a port of the server's own to this computer, over the master that is already up, and answers the port here. Never the
/// same one: the server's page would share what a browser keeps for that port with a project of the person's own.
pub fn open_forward(target: &Target, paths: &SshPaths, remote: u16) -> Result<u16, String> {
    target.validate()?;

    if remote == 0 {
        return Err("that is not a port".into());
    }

    if !control_within(&control_args(target, paths, "check")) {
        return Err(format!("the connection to {} is not up", target.label()));
    }

    let local = (0..FORWARD_ATTEMPTS)
        .filter_map(|_| {
            // Free a moment ago: one that is taken in between makes ssh refuse, and the next is tried.
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .and_then(|listener| listener.local_addr())
                .map(|address| address.port())
                .ok()
        })
        .find(|local| {
            *local != remote
                && control_within(&forward_args(target, paths, "forward", *local, remote))
        })
        .ok_or_else(|| format!("the port could not be reached on {}", target.label()))?;

    if forward_answers(local) {
        Ok(local)
    } else {
        close_forward(target, paths, local, remote);

        Err(format!("nothing answers there on {}", target.label()))
    }
}

/// How long a connection may take to be dropped before it counts as taken: a way to the server and back.
const FORWARD_PROBE: Duration = Duration::from_millis(700);
const FORWARD_ATTEMPTS: usize = 3;

/// Ends a forward of [`open_forward`]. Without the master it is gone already.
pub fn close_forward(target: &Target, paths: &SshPaths, local: u16, remote: u16) {
    control_within(&forward_args(target, paths, "cancel", local, remote));
}

/// The `ssh` client, without the file of the AppImage the desktop app runs from: a `ProxyCommand` or `LocalCommand` in the person's own ssh
/// configuration is a program of theirs, and one that finds `APPIMAGE` takes the file for its own.
fn ssh_command() -> Command {
    let mut command = Command::new("ssh");

    command.env_remove(crate::shell::APP_IMAGE);

    command
}

/// Runs one control operation on a master and answers whether it succeeded, within a limit: a wedged master never answers,
/// and the thread supervising every kept server waits here.
fn control_within(args: &[String]) -> bool {
    if !MULTIPLEXING {
        return false;
    }

    let Ok(mut control) = ssh_command()
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline = Instant::now() + EXIT_MASTER_PATIENCE;

    loop {
        match control.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = control.kill();
                let _ = control.wait();

                return false;
            }
        }
    }
}

/// How long a route may take to let a session through, not counting the time the person is asked for a passphrase. ssh's own
/// limits end with the first byte of the other side's handshake, which something hostile can send one at a time.
const ROUTE_PATIENCE: Duration = Duration::from_secs(45);

/// A limit on waiting for the other side, which stands still while the person is asked something.
struct Patience {
    last: Instant,
    limit: Duration,
    waited: Duration,
}

impl Patience {
    fn new(limit: Duration) -> Self {
        Patience {
            last: Instant::now(),
            limit,
            waited: Duration::ZERO,
        }
    }

    /// Counts the time since the last call, unless the person was being asked, and says whether the limit is over.
    fn is_over(&mut self, asking: bool) -> bool {
        let now = Instant::now();

        if !asking {
            self.waited += now - self.last;
        }

        self.last = now;
        self.waited > self.limit
    }
}

/// Opens the way to a route before something long runs over it, within [`ROUTE_PATIENCE`]: a login and nothing else. Where
/// connections are shared, what follows joins the one this opened.
pub fn reach(
    target: &Target,
    paths: &SshPaths,
    interact: &Arc<dyn Interact>,
) -> Result<(), SshError> {
    target.validate().map_err(SshError::Other)?;
    paths.prepare().map_err(SshError::Other)?;

    let mut command = ssh_command();

    command
        .args(ssh_args(target, paths))
        .arg("exit 0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(unix)]
    let askpass = Askpass::start(paths, target.clone(), Arc::clone(interact))
        .map_err(|error| SshError::Other(format!("the passphrase channel failed: {error}")))?;

    #[cfg(unix)]
    command.envs(askpass.environment(paths));
    #[cfg(not(unix))]
    let _ = interact;

    let mut child = command
        .spawn()
        .map_err(|error| SshError::Other(format!("ssh could not run: {error}")))?;
    let mut patience = Patience::new(ROUTE_PATIENCE);

    loop {
        #[cfg(unix)]
        let asking = askpass.asking.load(Ordering::SeqCst);
        #[cfg(not(unix))]
        let asking = false;

        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(None) if !patience.is_over(asking) => thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();

                return Err(SshError::Unreachable(format!(
                    "could not connect to {} at another of its addresses",
                    target.label()
                )));
            }
        }
    }
}

/// The command the server's shell runs: a clean environment (no `SSH_AUTH_SOCK` unless forwarding is on, no
/// inherited variable of any kind) and the host binary, named `launch` (see `launch.rs`). `binary` is trusted text;
/// production passes [`default_binary`]. `launch` is a [`crate::launch::is_launch_id`]. With forwarding on, `desktop`
/// (a [`crate::launch::is_desktop_tag`]) names this computer, so the host links the agent socket under a name no other
/// desktop's launch shares.
pub fn remote_command(forward_agent: bool, binary: &str, launch: &str, desktop: &str) -> String {
    debug_assert!(crate::launch::is_launch_id(launch));
    debug_assert!(crate::launch::is_desktop_tag(desktop));

    let (agent, tag) = if forward_agent {
        (
            " SSH_AUTH_SOCK=\"$SSH_AUTH_SOCK\"",
            format!(" --desktop {desktop}"),
        )
    } else {
        ("", String::new())
    };

    format!(
        "exec env -i HOME=\"$HOME\" PATH=/usr/bin:/bin LANG=C.UTF-8{agent} {binary} --stdio --launch {launch}{tag}"
    )
}

pub fn default_binary() -> String {
    crate::install::Root::Home.binary(HOST_VERSION)
}

// ─── Host keys ───────────────────────────────────────────────────────────

/// One host key: its type (`ssh-ed25519`) and base64 blob.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostKey {
    pub blob: String,
    pub key_type: String,
}

impl HostKey {
    /// `SHA256:…`, the form `ssh-keygen -l` prints and a user compares.
    pub fn fingerprint(&self) -> String {
        match base64_decode(&self.blob) {
            Some(bytes) => format!("SHA256:{}", base64_encode_unpadded(&Sha256::digest(bytes))),
            None => "SHA256:(unreadable key)".to_owned(),
        }
    }

    /// `ED25519`, as ssh prints it beside a fingerprint.
    pub fn label(&self) -> String {
        match self.key_type.as_str() {
            "ssh-ed25519" => "ED25519".to_owned(),
            "ssh-rsa" => "RSA".to_owned(),
            "ecdsa-sha2-nistp256" | "ecdsa-sha2-nistp384" | "ecdsa-sha2-nistp521" => {
                "ECDSA".to_owned()
            }
            other => other.to_owned(),
        }
    }
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut buffer, mut bits) = (0u32, 0u32);

    for byte in text.trim_end_matches('=').bytes() {
        buffer = (buffer << 6) | BASE64.iter().position(|&c| c == byte)? as u32;
        bits += 6;

        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= (1 << bits) - 1;
        }
    }

    Some(out)
}

pub(crate) fn base64_encode_unpadded(bytes: &[u8]) -> String {
    crate::base64::encode(bytes)
        .trim_end_matches('=')
        .to_owned()
}

/// The keys `ssh-keyscan` reads from the server, without authenticating.
fn scan_keys(target: &Target) -> Result<Vec<HostKey>, SshError> {
    scan_keys_within(target, 10, Duration::from_secs(30))
}

/// [`scan_keys`] with its own limits: how long the server may be silent, in seconds, and how long all of it may take. The
/// scanner has only the first, and a server that sends a byte now and then would hold it for ever.
pub(crate) fn scan_keys_within(
    target: &Target,
    seconds: u32,
    limit: Duration,
) -> Result<Vec<HostKey>, SshError> {
    let mut scanner = Command::new("ssh-keyscan")
        .args([
            "-T",
            &seconds.to_string(),
            "-p",
            &target.port.to_string(),
            "-t",
            "ed25519,ecdsa,rsa",
            "--",
        ])
        .arg(target.dial())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        // This computer cannot run the scanner: waiting will not change that.
        .map_err(|error| SshError::Other(format!("ssh-keyscan could not run: {error}")))?;
    let printed = drain(scanner.stdout.take().expect("piped stdout"));
    let deadline = Instant::now() + limit;

    while matches!(scanner.try_wait(), Ok(None)) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }

    let _ = scanner.kill();
    let _ = scanner.wait();
    let keys = parse_keys(
        &String::from_utf8_lossy(&printed.join().unwrap_or_default()),
        None,
    );

    if keys.is_empty() {
        return Err(SshError::Unreachable(format!(
            "{} presented no host key (is it reachable, and is it running an SSH server?)",
            target.label()
        )));
    }

    Ok(keys)
}

/// The keys in `text` (known_hosts lines: `names type blob`), those filed under `spec` when it is given.
fn parse_keys(text: &str, spec: Option<&str>) -> Vec<HostKey> {
    text.lines()
        .filter(|line| !line.starts_with('#'))
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let names = fields.next()?;
            let key_type = fields.next()?;
            let blob = fields.next()?;

            (KEY_TYPES.contains(&key_type)
                && spec.is_none_or(|spec| names.split(',').any(|name| name == spec)))
            .then(|| HostKey {
                blob: blob.to_owned(),
                key_type: key_type.to_owned(),
            })
        })
        .collect()
}

/// The keys pinned for `spec`.
pub fn pinned_keys(paths: &SshPaths, spec: &str) -> Vec<HostKey> {
    parse_keys(
        &fs::read_to_string(&paths.known_hosts).unwrap_or_default(),
        Some(spec),
    )
}

/// Serializes our own edits of the shared known-hosts file: a pin appends, a forget reads and replaces, and two
/// at once could restore a key that was just forgotten or lose one that was just trusted.
static KNOWN_HOSTS_EDIT: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn pin(paths: &SshPaths, spec: &str, key: &HostKey) -> io::Result<()> {
    let _edit = KNOWN_HOSTS_EDIT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    if let Some(dir) = paths.known_hosts.parent() {
        private_dir(dir)?;
    }

    let mut options = fs::OpenOptions::new();

    options.create(true).append(true);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;

        options.mode(0o600);
    }

    writeln!(
        options.open(&paths.known_hosts)?,
        "{spec} {} {}",
        key.key_type,
        key.blob
    )
}

/// Drops every pinned key of `spec`, so the next connection asks again. The user's way to accept a key that
/// changed on purpose.
pub fn forget_keys(paths: &SshPaths, spec: &str) -> io::Result<()> {
    let _edit = KNOWN_HOSTS_EDIT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let text = match fs::read_to_string(&paths.known_hosts) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    let kept: String = text
        .lines()
        .filter(|line| {
            line.split_whitespace()
                .next()
                .is_none_or(|names| !names.split(',').any(|name| name == spec))
        })
        .map(|line| format!("{line}\n"))
        .collect();
    let temporary = paths.known_hosts.with_extension("tmp");

    fs::write(&temporary, kept)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600))?;
    }

    fs::rename(temporary, &paths.known_hosts)
}

/// Why a connection did not happen, in the words the window shows.
#[derive(Debug)]
pub enum SshError {
    /// The pinned key and the presented one differ. Both fingerprints are carried.
    HostKeyChanged {
        pinned: Vec<String>,
        presented: Vec<String>,
        target: String,
    },
    /// The user did not trust the key on first use.
    HostKeyDeclined,
    /// The server's shell could not find `neore-host` (exit status 127): it is not installed there yet.
    HostMissing {
        target: String,
    },
    /// The host refused how it was started (exit status 2, its usage error): the binary there is older than
    /// this app expects although it sits under the same version.
    HostOutdated {
        target: String,
    },
    /// The server turned the login down, or would not take the key offered.
    LoginRefused(String),
    /// The server could not be reached or did not answer: worth another try later.
    Unreachable(String),
    Other(String),
}

impl SshError {
    /// Whether trying again later can help. A changed key, a refused login or a missing install need the person.
    pub fn retryable(&self) -> bool {
        matches!(self, SshError::Unreachable(_))
    }

    /// What ssh said when a connection failed: a refused login needs a key or an agent, anything else is the
    /// network's or the server's.
    fn from_connect_failure(message: String) -> Self {
        if message.contains("refused the login") {
            SshError::LoginRefused(message)
        } else {
            SshError::Unreachable(message)
        }
    }
}

impl fmt::Display for SshError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SshError::HostKeyChanged {
                pinned,
                presented,
                target,
            } => write!(
                f,
                "The host key of {target} changed. Pinned: {}. Presented now: {}. Nothing was sent. If the server was reinstalled, remove the pinned key in the server's settings and connect again.",
                pinned.join(", "),
                presented.join(", ")
            ),
            SshError::HostKeyDeclined => f.write_str("the server's host key was not trusted"),
            SshError::HostOutdated { target } => write!(
                f,
                "neore-host on {target} did not understand how it was started: the software there is out of date. Reinstall the host software from the server's settings (\"Install host software\")."
            ),
            SshError::HostMissing { target } => write!(
                f,
                "neore-host {HOST_VERSION} is not installed on {target}. Install it from the server's settings (\"Install host software\")."
            ),
            SshError::LoginRefused(message)
            | SshError::Other(message)
            | SshError::Unreachable(message) => f.write_str(message),
        }
    }
}

impl From<SshError> for String {
    fn from(error: SshError) -> Self {
        error.to_string()
    }
}

/// What the user is asked, answered by the engine's prompts or, in tests, by a script.
pub trait Interact: Send + Sync {
    /// First use: trust and pin this key?
    fn trust_key(&self, target: &Target, key: &HostKey) -> bool;
    /// A pinned server presents another key. The connection is refused; this only shows why.
    fn key_changed(&self, target: &Target, pinned: &[String], presented: &[String]);
    /// What ssh is prompting for (a key passphrase). `None` cancels.
    fn passphrase(&self, target: &Target, prompt: &str) -> Option<String>;
}

/// [`check_host_key`] for the paired address. A route was chosen because it presents a pinned key, and ssh enforces that
/// itself: asking here could show the person another machine's key, as a new one or a changed one, under the server's name.
fn require_host_key(
    target: &Target,
    paths: &SshPaths,
    interact: &dyn Interact,
) -> Result<(), SshError> {
    if target.route.is_some() {
        return Ok(());
    }

    check_host_key(target, paths, interact)
}

/// Pins the server's key after the user trusts it, or refuses a key that changed. Read before ssh runs; ssh then
/// enforces the same store itself.
pub(crate) fn check_host_key(
    target: &Target,
    paths: &SshPaths,
    interact: &dyn Interact,
) -> Result<(), SshError> {
    let spec = target.host_spec();
    let presented = scan_keys(target)?;
    let pinned = pinned_keys(paths, &spec);

    if pinned.is_empty() {
        let offered = KEY_TYPES
            .iter()
            .find_map(|key_type| presented.iter().find(|key| key.key_type == *key_type))
            .ok_or_else(|| SshError::Other("the server offered no usable host key".into()))?;

        if !interact.trust_key(target, offered) {
            return Err(SshError::HostKeyDeclined);
        }

        return pin(paths, &spec, offered)
            .map_err(|error| SshError::Other(format!("the host key could not be saved: {error}")));
    }

    if presented.iter().any(|key| pinned.contains(key)) {
        return Ok(());
    }

    let fingerprints = |keys: &[HostKey]| {
        keys.iter()
            .map(|key| format!("{} ({})", key.fingerprint(), key.label()))
            .collect::<Vec<_>>()
    };
    let (pinned, presented) = (fingerprints(&pinned), fingerprints(&presented));

    interact.key_changed(target, &pinned, &presented);

    Err(SshError::HostKeyChanged {
        pinned,
        presented,
        target: target.label(),
    })
}

// ─── Passphrases ─────────────────────────────────────────────────────────

/// The `SSH_ASKPASS` program. It asks the desktop through two pipes (`NEORE_ASKPASS_DIR`) and prints the answer
/// on stdout for ssh, nothing else: no file, no log, no argument.
#[cfg(unix)]
const ASKPASS_SCRIPT: &str = r#"#!/bin/sh
[ -n "$NEORE_ASKPASS_DIR" ] || exit 1
prompt=$(printf '%s' "$1" | tr '\n\r' '  ')
printf '%s\n' "$prompt" > "$NEORE_ASKPASS_DIR/req" || exit 1
{ IFS= read -r status && IFS= read -r answer; } < "$NEORE_ASKPASS_DIR/res" || exit 1
[ "$status" = ok ] || exit 1
printf '%s\n' "$answer"
"#;

/// One connection's passphrase channel. Dropping it stops the thread and removes the pipes.
#[cfg(unix)]
struct Askpass {
    /// A prompt is on screen now.
    asking: Arc<AtomicBool>,
    /// The person answered a prompt with no.
    declined: Arc<AtomicBool>,
    dir: PathBuf,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

#[cfg(unix)]
impl Askpass {
    fn start(paths: &SshPaths, target: Target, interact: Arc<dyn Interact>) -> io::Result<Self> {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        write_script(paths)?;

        let mut random = [0u8; 12];

        fs::File::open("/dev/urandom")?.read_exact(&mut random)?;

        let name: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let dir = paths.askpass_dir.join(name);

        private_dir(&dir)?;

        let open = |name: &str| -> io::Result<fs::File> {
            let path = dir.join(name);
            let c_path = CString::new(path.as_os_str().as_bytes())
                .map_err(|_| io::Error::other("path with a NUL"))?;

            // SAFETY: `c_path` is a valid NUL-terminated string for the whole call.
            if unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) } != 0 {
                return Err(io::Error::last_os_error());
            }

            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;

            // Read and write on one end: the pipe never reports end-of-file, whoever comes and goes.
            fs::OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(path)
        };
        let (requests, mut replies) = (open("req")?, open("res")?);
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&stop);
        let declined = Arc::new(AtomicBool::new(false));
        let said_no = Arc::clone(&declined);
        let asking = Arc::new(AtomicBool::new(false));
        let on_screen = Arc::clone(&asking);
        let thread = thread::spawn(move || {
            let mut requests = requests;
            let mut pending: Vec<u8> = Vec::new();

            while !stopped.load(Ordering::SeqCst) {
                let mut chunk = [0u8; 512];

                match requests.read(&mut chunk) {
                    Ok(read) if read > 0 => pending.extend_from_slice(&chunk[..read]),
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) if error.kind() != io::ErrorKind::WouldBlock => break,
                    _ => {}
                }

                if let Some(end) = pending.iter().position(|byte| *byte == b'\n') {
                    let prompt = String::from_utf8_lossy(&pending[..end]).into_owned();

                    pending.clear();
                    // Anything left from an earlier run that never read its answer.
                    while matches!(replies.read(&mut chunk), Ok(read) if read > 0) {}

                    on_screen.store(true, Ordering::SeqCst);

                    let answer = interact.passphrase(&target, &prompt);

                    on_screen.store(false, Ordering::SeqCst);

                    let reply = match answer {
                        Some(secret) if !secret.contains(['\n', '\r']) => {
                            format!("ok\n{secret}\n")
                        }
                        _ => {
                            said_no.store(true, Ordering::SeqCst);
                            "no\n\n".to_owned()
                        }
                    };

                    let _ = replies.write_all(reply.as_bytes());
                } else if pending.len() > 4096 {
                    pending.clear();
                } else {
                    thread::sleep(Duration::from_millis(20));
                }
            }
        });

        Ok(Askpass {
            asking,
            declined,
            dir,
            stop,
            thread: Some(thread),
        })
    }

    fn environment(&self, paths: &SshPaths) -> Vec<(&'static str, std::ffi::OsString)> {
        vec![
            ("SSH_ASKPASS", paths.askpass_script.clone().into_os_string()),
            ("SSH_ASKPASS_REQUIRE", "force".into()),
            ("NEORE_ASKPASS_DIR", self.dir.clone().into_os_string()),
        ]
    }
}

#[cfg(unix)]
impl Drop for Askpass {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);

        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }

        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[cfg(unix)]
fn next_temporary() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    COUNTER.fetch_add(1, Ordering::Relaxed)
}

#[cfg(unix)]
fn write_script(paths: &SshPaths) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    if fs::read_to_string(&paths.askpass_script).is_ok_and(|text| text == ASKPASS_SCRIPT) {
        return Ok(());
    }

    // A name of its own per installation: two connections starting together must not write and rename one file.
    let temporary = paths.askpass_script.with_extension(format!(
        "{}.{}.tmp",
        std::process::id(),
        next_temporary()
    ));

    fs::write(&temporary, ASKPASS_SCRIPT)?;
    fs::set_permissions(&temporary, fs::Permissions::from_mode(0o700))?;
    fs::rename(temporary, &paths.askpass_script)
}

// ─── The connection ──────────────────────────────────────────────────────

/// `neore-host`'s first frame.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    /// Whether the host runs coding agents (S7). A host installed before that does not say, and reads as `false`.
    #[serde(default)]
    pub agents: bool,
    pub platform: String,
    /// Whether the host refuses an agent in a project whose own agent settings the person has not trusted (`project_settings.rs`). A host
    /// installed before that reads as `false`.
    #[serde(default)]
    pub project_settings: bool,
    pub protocol: u32,
    pub sandbox: RemoteSandbox,
    pub version: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RemoteSandbox {
    pub available: bool,
    pub detail: String,
}

/// What the server reports for one action (`actions::Outcome` on the host's side).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteOutcome {
    pub error: Option<String>,
    pub exit_code: Option<i32>,
    pub output: Option<String>,
    pub status: String,
    #[serde(default)]
    pub truncated: bool,
}

type Reply = Result<Value, String>;
type Pending = Arc<Mutex<HashMap<u64, Waiter>>>;

/// A request in flight: where its response goes, and where the chunks of a streaming one go.
struct Waiter {
    /// Set for a coding agent: its output and its end go here instead of to `reply`.
    agent: Option<Arc<dyn AgentSink>>,
    chunks: Option<Chunks>,
    reply: Sender<Reply>,
}

/// A chunk frame for request `id` going to the host: an agent's stdin.
fn stream_frame(id: u64, bytes: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(crate::frame::CHUNK_HEADER_BYTES + bytes.len());

    frame.push(CHUNK_TAG);
    frame.extend_from_slice(&id.to_be_bytes());
    frame.extend_from_slice(bytes);
    frame
}

/// The coding agents running over the connections, by the handle the main process chose: the connection and the
/// request that started each.
pub type RunningAgents = Arc<Mutex<HashMap<u64, (Arc<dyn HostLink>, u64)>>>;

/// How a coding agent on a server ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentExit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
}

/// Where a coding agent's output goes. Called on the connection's reader thread, so it must not block: it hands the
/// bytes on and returns.
pub trait AgentSink: Send + Sync {
    /// The agent's stdout (`stderr` false) or stderr, in order.
    fn output(&self, stderr: bool, bytes: &[u8]);
    /// The agent is gone, after every byte of its output; `Err` is the connection or the host failing instead.
    fn ended(&self, result: Result<AgentExit, String>);
}

/// Tells the agents still running over a connection that it is gone, and wakes the other requests waiting.
fn fail_pending(pending: &Pending) {
    let waiters: Vec<Waiter> = pending
        .lock()
        .unwrap()
        .drain()
        .map(|(_, waiter)| waiter)
        .collect();

    for waiter in waiters {
        if let Some(agent) = waiter.agent {
            agent.ended(Err("the connection to the server was lost".into()));
        }
    }
}

fn exit_of(result: &Value) -> AgentExit {
    AgentExit {
        code: result["code"]
            .as_i64()
            .and_then(|code| i32::try_from(code).ok()),
        signal: result["signal"]
            .as_i64()
            .and_then(|code| i32::try_from(code).ok()),
    }
}

/// The chunks of a download between the reader of the connection and whoever writes them out. The reader never
/// waits for the writer, because it also carries every other request's answer: it hands a chunk over and goes on.
/// A writer that falls more than [`MAX_BACKLOG`] bytes behind has the download ended instead.
#[derive(Clone)]
struct Chunks {
    /// Bytes handed over and not yet written.
    backlog: Arc<AtomicUsize>,
    /// Set by the reader when it dropped a chunk for want of room.
    overflowed: Arc<AtomicBool>,
    sender: Sender<Vec<u8>>,
}

/// Bytes of a download that may wait for the disk at once.
const MAX_BACKLOG: usize = 64 * 1024 * 1024;
/// Bytes of an agent's input waiting for ssh's stdin before a write is refused; requests and cancels have more room.
const OUTBOX_BYTES: usize = 8 * 1024 * 1024;
/// How long a download may go without a byte before it is given up.
pub const DOWNLOAD_IDLE: Duration = Duration::from_secs(60);

/// What the engine needs of a connection to a server: the seam that lets its tests stand in for ssh.
pub trait HostLink: Send + Sync {
    /// Ends this session only. Other sessions to the same server share its master and are left running.
    fn close(&self);
    /// Ends the multiplexed master of this server and with it every session on it: for when none is wanted.
    fn exit_master(&self);
    /// The id this session started `neore-host` under, when it did.
    fn launch_id(&self) -> Option<&str> {
        None
    }
    /// Whether the master under a closed session may be wedged (the network went away) and should not be reused.
    /// A host that merely ended leaves a healthy master, which the next session shares. Asked after [`Self::close`].
    fn master_suspect(&self) -> bool {
        false
    }
    /// Asks the host to stop the launches `ids` that this computer started earlier and left running, leaving every
    /// other host process alone.
    fn reap(&self, _ids: &[String]) -> Result<Reaped, String> {
        Ok(Reaped::default())
    }
    fn hello(&self) -> &Hello;
    fn is_alive(&self) -> bool;
    /// Where the session goes; `None` for a stand-in that goes nowhere.
    fn target(&self) -> Option<&Target>;
    /// Runs one approved action (`host::RunParams` as JSON) and waits at most `wait` for its answer.
    fn run(&self, params: &Value, wait: Duration) -> Result<RemoteOutcome, String>;
    /// One page of a folder (`host::FilesParams` as JSON), as the server lists it.
    fn list_files(&self, _params: &Value, _wait: Duration) -> Result<Value, String> {
        Err("this connection cannot list files".into())
    }
    /// The folders inside an absolute path on the server (`browse`, `host::BrowseParams` as JSON).
    fn browse(&self, _params: &Value, _wait: Duration) -> Result<Value, String> {
        Err("this connection cannot browse folders".into())
    }
    /// The files of a project on the server that tell coding agents to run something (`project_settings`, `host::ProjectSettingsParams` as JSON).
    fn project_settings(&self, _params: &Value, _wait: Duration) -> Result<Value, String> {
        Err("this connection cannot look at a project".into())
    }
    /// Creates an absolute folder on the server (`mkdir`, `host::MakeDirParams` as JSON).
    fn make_dir(&self, _params: &Value, _wait: Duration) -> Result<Value, String> {
        Err("this connection cannot create folders".into())
    }
    /// Deletes Neore's own agent's saved sessions on the server (`forget_sessions`, `host::ForgetSessionsParams` as JSON):
    /// answers `{ removed }`. A host that predates the request answers "unknown op".
    fn forget_sessions(&self, _params: &Value, _wait: Duration) -> Result<Value, String> {
        Err("this connection cannot delete saved sessions".into())
    }
    /// Starts a coding agent on the server (`agent_host::AgentParams` as JSON). Its output and its end go to `sink`;
    /// the returned handle names it for [`Self::agent_write`] and [`Self::agent_stop`].
    fn agent_start(&self, _params: &Value, _sink: Arc<dyn AgentSink>) -> Result<u64, String> {
        Err("this connection cannot run coding agents".into())
    }
    /// Sends bytes to the agent's stdin; no bytes close it.
    fn agent_write(&self, _handle: u64, _bytes: &[u8]) -> Result<(), String> {
        Err("this connection cannot run coding agents".into())
    }
    /// Asks the host to stop the agent's whole process group (a polite signal, then a kill). Not waited for: the sink
    /// is told when it has ended.
    fn agent_stop(&self, _handle: u64) {}
    /// Writes the tar of a folder (`host::FilesParams` as JSON) to `out` as it arrives, giving up after `idle`
    /// without a byte. What the server held is the answer; `out` is not an archive if this fails.
    fn download(
        &self,
        _params: &Value,
        _out: &mut dyn Write,
        _idle: Duration,
    ) -> Result<Value, String> {
        Err("this connection cannot download files".into())
    }
}

/// A live `neore-host --stdio` behind an `ssh` child.
pub struct HostConnection {
    alive: Arc<AtomicBool>,
    child: Mutex<Child>,
    exit_master: Vec<String>,
    hello: Hello,
    launch_id: String,
    /// The ssh child's exit code, read once when the session is closed: `i64::MIN` while unknown.
    exit_code: AtomicI64,
    next_id: AtomicU64,
    /// Everything this side writes to ssh's stdin goes through here, in order. Nothing waits on the pipe: a server that
    /// stops reading must not freeze the Electron main process (which calls in synchronously) or its quit.
    outbox: Outbox,
    pending: Pending,
    stderr: Arc<Mutex<String>>,
    target: Target,
}

impl HostConnection {
    /// Pins the key (asking on first use), starts ssh and waits for the host's handshake. `binary` is the remote
    /// path of the host, normally [`default_binary`].
    pub fn connect(
        target: &Target,
        paths: &SshPaths,
        binary: &str,
        interact: &Arc<dyn Interact>,
    ) -> Result<HostConnection, SshError> {
        Self::connect_within(target, paths, binary, interact, CONNECT_PATIENCE)
    }

    /// [`Self::connect`], giving up (and killing the ssh child) after `patience` once nobody is being asked
    /// anything: a reconnect in the background must not hold the server for minutes.
    pub fn connect_within(
        target: &Target,
        paths: &SshPaths,
        binary: &str,
        interact: &Arc<dyn Interact>,
        patience: Duration,
    ) -> Result<HostConnection, SshError> {
        target.validate().map_err(SshError::Other)?;
        paths.prepare().map_err(SshError::Other)?;

        // Chosen anew for each connection: a reconnect after the office network went away takes another way. A caller that
        // chose already (an upgrade) keeps its choice.
        if target.route.is_none() {
            let routed = crate::ssh_route::choose(target, paths);

            if routed.route.is_some() {
                let shared = control_within(&control_args(&routed, paths, "check"));
                let opened = Self::open(&routed, paths, binary, interact, patience);

                // A login that got through before the attempt failed: nobody else would end its master. One that was up
                // before belongs to another session.
                if opened.is_err() && !shared {
                    control_within(&control_args(&routed, paths, "exit"));
                }

                match opened {
                    // The way there was the trouble: the server may refuse this network, or something else answers here.
                    Err(SshError::LoginRefused(_) | SshError::Unreachable(_)) => {}
                    settled => return settled,
                }
            }
        }

        Self::open(target, paths, binary, interact, patience)
    }

    /// One attempt at the address `target` dials.
    fn open(
        target: &Target,
        paths: &SshPaths,
        binary: &str,
        interact: &Arc<dyn Interact>,
        patience: Duration,
    ) -> Result<HostConnection, SshError> {
        require_host_key(target, paths, interact.as_ref())?;

        let launch_id = crate::install::launch_id();
        let desktop_tag = paths.desktop_tag().map_err(|error| {
            SshError::Other(format!("the install id could not be read: {error}"))
        })?;
        let mut command = ssh_command();

        command
            .args(ssh_args(target, paths))
            .arg(remote_command(
                target.forward_agent,
                binary,
                &launch_id,
                &desktop_tag,
            ))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(unix)]
        let askpass = Askpass::start(paths, target.clone(), Arc::clone(interact))
            .map_err(|error| SshError::Other(format!("the passphrase channel failed: {error}")))?;

        #[cfg(unix)]
        command.envs(askpass.environment(paths));

        let mut child = command
            .spawn()
            .map_err(|error| SshError::Other(format!("ssh could not run: {error}")))?;
        let stdin = child.stdin.take().expect("piped stdin");
        let (outbox, _writer) = Outbox::new(stdin, OUTBOX_BYTES);
        let mut stdout = child.stdout.take().expect("piped stdout");
        let mut stderr_pipe = child.stderr.take().expect("piped stderr");
        let stderr = Arc::new(Mutex::new(String::new()));
        let log = Arc::clone(&stderr);

        thread::spawn(move || {
            let mut chunk = [0u8; 1024];

            while let Ok(read) = stderr_pipe.read(&mut chunk) {
                if read == 0 {
                    break;
                }

                let mut tail = log.lock().unwrap();

                tail.push_str(&String::from_utf8_lossy(&chunk[..read]));

                if tail.len() > 4096 {
                    let keep = tail.len() - 4096;
                    let cut = (keep..tail.len())
                        .find(|i| tail.is_char_boundary(*i))
                        .unwrap_or(0);

                    tail.drain(..cut);
                }
            }
        });

        let alive = Arc::new(AtomicBool::new(true));
        let pending: Pending = Arc::default();
        let (hello_sender, hello_receiver) = channel::<Result<Hello, String>>();
        let reader = (Arc::clone(&alive), Arc::clone(&pending));

        thread::spawn(move || {
            let (alive, pending) = reader;
            let hello = read_frame(&mut stdout)
                .map_err(|error| error.to_string())
                .and_then(|frame| frame.ok_or_else(|| "the connection closed".to_owned()))
                .and_then(|frame| {
                    serde_json::from_slice::<Value>(&frame).map_err(|error| error.to_string())
                })
                .and_then(|value| {
                    if value["kind"] == "hello" {
                        serde_json::from_value::<Hello>(value).map_err(|error| error.to_string())
                    } else {
                        Err("the host did not start with a handshake".into())
                    }
                });
            let started = hello.is_ok();

            let _ = hello_sender.send(hello);

            if started {
                while let Ok(Some(frame)) = read_frame(&mut stdout) {
                    route(&pending, &frame);
                }
            }

            alive.store(false, Ordering::SeqCst);
            // Dropping the senders wakes every request still waiting; a coding agent is told it is gone.
            fail_pending(&pending);
        });

        let started = Instant::now();
        let mut route_patience = Patience::new(ROUTE_PATIENCE);
        let hello = loop {
            #[cfg(unix)]
            let asking = askpass.asking.load(Ordering::SeqCst);
            #[cfg(not(unix))]
            let asking = false;
            let stalled = route_patience.is_over(asking) && target.route.is_some();

            match hello_receiver.recv_timeout(Duration::from_millis(100)) {
                Ok(Ok(hello)) => break Ok(hello),
                Ok(Err(reason)) => break Err(reason),
                Err(_) if stalled || started.elapsed() > patience => {
                    break Err("the server did not answer in time".to_owned());
                }
                Err(_) => {
                    if let Ok(Some(_)) = child.try_wait() {
                        // The reader is about to report the same thing; give it a moment.
                        if let Ok(result) = hello_receiver.recv_timeout(Duration::from_secs(2)) {
                            break result;
                        }

                        break Err("ssh ended".to_owned());
                    }
                }
            }
        };

        #[cfg(unix)]
        let declined = askpass.declined.load(Ordering::SeqCst);
        #[cfg(not(unix))]
        let declined = false;

        #[cfg(unix)]
        drop(askpass);

        let hello = match hello {
            Ok(hello) if hello.protocol == PROTOCOL_VERSION => hello,
            Ok(hello) => {
                let _ = child.kill();
                let _ = child.wait();

                return Err(SshError::Other(format!(
                    "the host speaks protocol {} and this app speaks {PROTOCOL_VERSION}",
                    hello.protocol
                )));
            }
            Err(reason) => {
                let code = exit_code_within(&mut child);

                let _ = child.kill();
                let _ = child.wait();

                match code {
                    Some(127) => {
                        return Err(SshError::HostMissing {
                            target: target.label(),
                        })
                    }
                    Some(2) => {
                        return Err(SshError::HostOutdated {
                            target: target.label(),
                        })
                    }
                    _ => {}
                }

                let message = explain(target, &reason, &stderr);

                // The person cancelled the passphrase: that is their answer, not a reason to try another way.
                return Err(if declined {
                    SshError::Other(message)
                } else {
                    SshError::from_connect_failure(message)
                });
            }
        };

        Ok(HostConnection {
            alive,
            child: Mutex::new(child),
            exit_master: control_args(target, paths, "exit"),
            hello,
            launch_id,
            exit_code: AtomicI64::new(i64::MIN),
            next_id: AtomicU64::new(1),
            outbox,
            pending,
            stderr,
            target: target.clone(),
        })
    }

    /// The tail of what ssh and the host printed on stderr.
    pub fn log_tail(&self) -> String {
        self.stderr.lock().unwrap().clone()
    }

    pub fn target(&self) -> &Target {
        &self.target
    }

    /// Sends one request. Its response arrives on the receiver; with `chunks` the bytes it streams arrive there first.
    fn send(
        &self,
        op: &str,
        params: &Value,
        chunks: Option<Chunks>,
    ) -> Result<(u64, Receiver<Reply>), String> {
        self.send_with(op, params, chunks, None)
    }

    fn send_with(
        &self,
        op: &str,
        params: &Value,
        chunks: Option<Chunks>,
        agent: Option<Arc<dyn AgentSink>>,
    ) -> Result<(u64, Receiver<Reply>), String> {
        if !self.is_alive() {
            return Err("the connection to the server was lost".into());
        }

        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (sender, receiver) = channel();
        let frame = json!({ "kind": "request", "id": id, "op": op, "params": params });

        self.pending.lock().unwrap().insert(
            id,
            Waiter {
                agent,
                chunks,
                reply: sender,
            },
        );

        let sent = serde_json::to_vec(&frame)
            .map_err(|error| error.to_string())
            .and_then(|bytes| self.queue(&bytes, true));

        if let Err(error) = sent {
            self.pending.lock().unwrap().remove(&id);

            return Err(format!("the request could not be sent: {error}"));
        }

        Ok((id, receiver))
    }

    /// Queues a frame for the server without waiting. A pipe that has not drained for [`OUTBOX_BYTES`] more than the
    /// data allowance is a connection that stalled: it is closed (the host stops every agent when its pipe ends), so a
    /// stop never waits on it and nothing is left half-sent. `urgent` frames (requests, cancels) have room beyond
    /// what an agent's input may use.
    fn queue(&self, frame: &[u8], urgent: bool) -> Result<(), String> {
        let queued = if urgent {
            self.outbox.offer_urgent(frame)
        } else {
            self.outbox.offer(frame)
        };

        queued.map_err(|error| {
            if urgent && error.kind() == io::ErrorKind::WouldBlock {
                self.close();

                return "the connection to the server stopped taking data and was closed"
                    .to_owned();
            }

            if error.kind() == io::ErrorKind::WouldBlock {
                return "the server is not keeping up with what is sent to it".to_owned();
            }

            error.to_string()
        })
    }

    /// Waits at most `wait` for the response to request `id`.
    fn await_reply(&self, id: u64, receiver: &Receiver<Reply>, wait: Duration) -> Reply {
        match receiver.recv_timeout(wait) {
            Ok(reply) => reply,
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);

                Err(if self.is_alive() {
                    "the server did not answer in time".to_owned()
                } else {
                    "the connection to the server was lost".to_owned()
                })
            }
        }
    }

    /// Sends one request and waits at most `wait` for its answer.
    fn request(&self, op: &str, params: &Value, wait: Duration) -> Result<Value, String> {
        let (id, receiver) = self.send(op, params, None)?;

        self.await_reply(id, &receiver, wait)
    }

    /// Asks the server to stop request `target`. Its answer is not waited for: nobody is listening for it.
    fn cancel(&self, target: u64) {
        let _ = self.send("cancel", &json!({ "target": target }), None);
    }
}

impl HostLink for HostConnection {
    fn hello(&self) -> &Hello {
        &self.hello
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn run(&self, params: &Value, wait: Duration) -> Result<RemoteOutcome, String> {
        let result = self.request("run", params, wait)?;

        serde_json::from_value::<RemoteOutcome>(result)
            .map_err(|error| format!("the host's answer was not understood: {error}"))
    }

    fn list_files(&self, params: &Value, wait: Duration) -> Result<Value, String> {
        self.request("list", params, wait)
    }

    fn browse(&self, params: &Value, wait: Duration) -> Result<Value, String> {
        self.request("browse", params, wait)
    }

    fn project_settings(&self, params: &Value, wait: Duration) -> Result<Value, String> {
        self.request("project_settings", params, wait)
    }

    fn make_dir(&self, params: &Value, wait: Duration) -> Result<Value, String> {
        self.request("mkdir", params, wait)
    }

    fn forget_sessions(&self, params: &Value, wait: Duration) -> Result<Value, String> {
        self.request("forget_sessions", params, wait)
    }

    fn download(
        &self,
        params: &Value,
        out: &mut dyn Write,
        idle: Duration,
    ) -> Result<Value, String> {
        let (sender, incoming) = channel();
        let chunks = Chunks {
            backlog: Arc::default(),
            overflowed: Arc::default(),
            sender,
        };
        let (backlog, overflowed) = (Arc::clone(&chunks.backlog), Arc::clone(&chunks.overflowed));
        let (id, reply) = self.send("tar", params, Some(chunks))?;
        let mut failure = None;

        loop {
            if overflowed.load(Ordering::SeqCst) {
                self.pending.lock().unwrap().remove(&id);
                self.cancel(id);

                return Err("the disk cannot keep up with the server".into());
            }

            match incoming.recv_timeout(idle) {
                Ok(bytes) if failure.is_none() => {
                    backlog.fetch_sub(bytes.len(), Ordering::SeqCst);

                    if let Err(error) = out.write_all(&bytes) {
                        failure = Some(format!("the file could not be written: {error}"));

                        self.cancel(id);
                    }
                }
                // The server is stopping; what is still on the way is dropped.
                Ok(bytes) => {
                    backlog.fetch_sub(bytes.len(), Ordering::SeqCst);
                }
                // The response arrived (or the connection ended): every chunk before it was queued.
                Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => {
                    self.pending.lock().unwrap().remove(&id);
                    self.cancel(id);

                    return Err(failure.unwrap_or_else(|| "the server stopped sending".to_owned()));
                }
            }
        }

        let answer = self.await_reply(id, &reply, Duration::from_secs(30));

        match failure {
            Some(failure) => Err(failure),
            None => answer,
        }
    }

    fn agent_start(&self, params: &Value, sink: Arc<dyn AgentSink>) -> Result<u64, String> {
        if !self.hello.agents {
            return Err("the host software on this server does not run coding agents yet: install it again from the server's settings".into());
        }

        let (id, _) = self.send_with("agent", params, None, Some(sink))?;

        Ok(id)
    }

    fn agent_write(&self, handle: u64, bytes: &[u8]) -> Result<(), String> {
        if !self.is_alive() {
            return Err("the connection to the server was lost".into());
        }

        // A frame is capped well under the stream: a long prompt goes in several. The end of the input is tiny and
        // urgent like a cancel; the bytes are what a stalled server must refuse.
        if bytes.is_empty() {
            return self.queue(&stream_frame(handle, &[]), true);
        }

        for piece in bytes.chunks(256 * 1024) {
            self.queue(&stream_frame(handle, piece), false)?;
        }

        Ok(())
    }

    fn agent_stop(&self, handle: u64) {
        self.cancel(handle);
    }

    fn launch_id(&self) -> Option<&str> {
        Some(&self.launch_id)
    }

    fn master_suspect(&self) -> bool {
        let code = self.exit_code.load(Ordering::SeqCst);

        code == i64::MIN || code == 255
    }

    fn reap(&self, ids: &[String]) -> Result<Reaped, String> {
        let result = self.request("reap", &json!({ "launches": ids }), Duration::from_secs(30))?;

        serde_json::from_value::<Reaped>(result)
            .map_err(|error| format!("the host's answer was not understood: {error}"))
    }

    fn close(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.outbox.close();

        let mut child = self.child.lock().unwrap();

        // What ssh ended with, if it already did: 255 is its own failure (the connection died), anything else the
        // host's. Once killed, the code says nothing.
        if let Ok(Some(status)) = child.try_wait() {
            self.exit_code
                .store(status.code().map_or(i64::MIN, i64::from), Ordering::SeqCst);
        }

        let _ = child.kill();
        let _ = child.wait();
    }

    fn target(&self) -> Option<&Target> {
        Some(&self.target)
    }

    fn exit_master(&self) {
        control_within(&self.exit_master);
    }
}

impl Drop for HostConnection {
    fn drop(&mut self) {
        self.close();
    }
}

/// Hands a response frame to the request waiting for it, and a chunk to the download it belongs to; events and
/// strays are dropped.
fn route(pending: &Pending, frame: &[u8]) {
    // A coding agent's output, in order, straight to its sink.
    if let Some((tag, id, bytes)) = stream_chunk_of(frame) {
        let agent = pending
            .lock()
            .unwrap()
            .get(&id)
            .and_then(|waiter| waiter.agent.clone());

        if let Some(agent) = agent {
            agent.output(tag == STDERR_TAG, bytes);

            return;
        }

        if tag != CHUNK_TAG {
            return;
        }
    }

    if let Some((id, bytes)) = chunk_of(frame) {
        let chunks = pending
            .lock()
            .unwrap()
            .get(&id)
            .and_then(|waiter| waiter.chunks.clone());

        if let Some(chunks) = chunks {
            if chunks.backlog.fetch_add(bytes.len(), Ordering::SeqCst) + bytes.len() > MAX_BACKLOG {
                chunks.backlog.fetch_sub(bytes.len(), Ordering::SeqCst);
                chunks.overflowed.store(true, Ordering::SeqCst);
            } else {
                let _ = chunks.sender.send(bytes.to_vec());
            }
        }

        return;
    }

    let Ok(value) = serde_json::from_slice::<Value>(frame) else {
        return;
    };

    if value["kind"] != "response" {
        return;
    }

    let Some(waiter) = value["id"]
        .as_u64()
        .and_then(|id| pending.lock().unwrap().remove(&id))
    else {
        return;
    };
    let reply = if value["ok"] == true {
        Ok(value["result"].clone())
    } else {
        Err(value["error"]
            .as_str()
            .unwrap_or("the host refused the request")
            .to_owned())
    };

    if let Some(agent) = waiter.agent {
        agent.ended(reply.map(|result| exit_of(&result)));

        return;
    }

    let _ = waiter.reply.send(reply);
}

/// How `child` ended, if it does within a moment: a shell reports a command it cannot find as 127, and the host
/// reports a command line it does not understand as 2.
fn exit_code_within(child: &mut Child) -> Option<i32> {
    for _ in 0..20 {
        if let Ok(Some(status)) = child.try_wait() {
            return status.code();
        }

        thread::sleep(Duration::from_millis(100));
    }

    None
}

/// The most of a remote command's stdout or stderr that is kept; a server cannot make this computer hold more.
const EXEC_OUTPUT_LIMIT: u64 = 1 << 20;

/// Reads `stream` to its end, keeping its first [`EXEC_OUTPUT_LIMIT`] bytes. The rest is read and dropped, so a
/// chatty server never blocks on a full pipe.
fn drain(mut stream: impl Read + Send + 'static) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut bytes = Vec::new();

        let _ = (&mut stream)
            .take(EXEC_OUTPUT_LIMIT)
            .read_to_end(&mut bytes);
        let _ = io::copy(&mut stream, &mut io::sink());

        bytes
    })
}

/// What one remote command printed.
pub struct Exec {
    pub stdout: String,
}

/// Runs `command` on the server with `input` on its stdin, over the same options, pinned key and master as a host
/// session: the key is checked first, and a passphrase is asked through the helper. A non-zero exit is an error
/// carrying what ssh and the command said. An `input` that fails kills the ssh child, which is what a dropped
/// upload looks like to the server.
pub fn exec(
    target: &Target,
    paths: &SshPaths,
    interact: &Arc<dyn Interact>,
    command: &str,
    input: &mut dyn Read,
) -> Result<Exec, SshError> {
    target.validate().map_err(SshError::Other)?;
    paths.prepare().map_err(SshError::Other)?;
    require_host_key(target, paths, interact.as_ref())?;

    let mut process = ssh_command();

    process
        .args(ssh_args(target, paths))
        .arg(command)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    let askpass = Askpass::start(paths, target.clone(), Arc::clone(interact))
        .map_err(|error| SshError::Other(format!("the passphrase channel failed: {error}")))?;

    #[cfg(unix)]
    process.envs(askpass.environment(paths));

    let mut child = process
        .spawn()
        .map_err(|error| SshError::Other(format!("ssh could not run: {error}")))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    // Drained while the input is still going: a server that answers more than a pipe holds before it has read all
    // of its stdin would otherwise block on its write while this blocks on the write of the input.
    let stdout = drain(child.stdout.take().expect("piped stdout"));
    let stderr = drain(child.stderr.take().expect("piped stderr"));

    // The server may stop reading (a failed `mkdir`, say): its stderr then says why, and that is the error.
    match io::copy(input, &mut stdin) {
        Err(error) if error.kind() != io::ErrorKind::BrokenPipe => {
            let _ = child.kill();
            let _ = child.wait();

            return Err(SshError::Other(format!("the upload stopped: {error}")));
        }
        _ => {}
    }

    drop(stdin);

    let status = child
        .wait()
        .map_err(|error| SshError::Other(format!("ssh failed: {error}")))?;
    let (stdout, stderr) = (
        stdout.join().unwrap_or_default(),
        stderr.join().unwrap_or_default(),
    );

    #[cfg(unix)]
    drop(askpass);

    if status.success() {
        return Ok(Exec {
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
        });
    }

    Err(SshError::Other(exec_failure(
        target,
        status.code(),
        String::from_utf8_lossy(&stderr).trim(),
    )))
}

/// What a failed remote command means to the reader. Only ssh itself exits 255, and only then is a "Permission
/// denied" a refused login; from the command it is a file the account may not write.
fn exec_failure(target: &Target, code: Option<i32>, said: &str) -> String {
    if code == Some(255) && target.route.is_some() {
        return explain(target, said, &Mutex::new(said.to_owned()));
    }

    if code == Some(255) && refused_login(said) {
        explain(target, said, &Mutex::new(said.to_owned()))
    } else if said.is_empty() {
        match code {
            Some(code) => format!(
                "the command on {} failed (exit status: {code})",
                target.label()
            ),
            None => format!("the command on {} was killed", target.label()),
        }
    } else {
        format!("on {}: {said}", target.label())
    }
}

/// Whether ssh's own message says the server turned the login down, however it words it.
fn refused_login(said: &str) -> bool {
    [
        "Permission denied",
        "Too many authentication failures",
        "No supported authentication methods",
    ]
    .iter()
    .any(|phrase| said.contains(phrase))
}

/// What the user needs to read when a connection failed, from what ssh said.
fn explain(target: &Target, reason: &str, stderr: &Mutex<String>) -> String {
    // The reader sees the stream end a moment before the stderr thread has everything.
    thread::sleep(Duration::from_millis(100));

    let said = stderr.lock().unwrap().trim().to_owned();
    let said = if said.is_empty() {
        reason.to_owned()
    } else {
        said
    };

    let refused = refused_login(&said);
    // ssh names the address it dialled, by name or by number, and this text reaches the app's page and its status: where the
    // person's other networks are stays in the local window.
    let said = if target.route.is_some() {
        "at another of its addresses".to_owned()
    } else {
        said
    };

    if refused {
        return format!(
            "{} refused the login ({said}). Passwords and one-time codes are not supported yet: use a key or an SSH agent.",
            target.label()
        );
    }

    format!("could not connect to {}: {said}", target.label())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    /// A `ProxyCommand` of the person's own is started by ssh and would inherit the app's AppImage file.
    #[test]
    fn the_ssh_client_does_not_inherit_the_file_of_the_appimage() {
        let command = ssh_command();
        let removed = command
            .get_envs()
            .any(|(name, value)| name == crate::shell::APP_IMAGE && value.is_none());

        assert!(removed, "APPIMAGE is passed on to ssh");

        // Every start of the client goes through `ssh_command`: a direct one would bring the variable back.
        let source = include_str!("ssh.rs");
        let direct = format!("Command::new(\"{}\")", "ssh");

        assert_eq!(
            source.matches(&direct).count(),
            1,
            "ssh is started directly"
        );
    }

    fn target() -> Target {
        Target {
            address: "build.example.com".into(),
            alternates: Vec::new(),
            route: None,
            forward_agent: false,
            identity_file: None,
            port: 22,
            user: "deploy".into(),
        }
    }

    /// An absolute path on the platform the tests run on: `/x` is relative on Windows.
    const ABSOLUTE_KEY: &str = if cfg!(windows) {
        "C:\\Users\\me\\.ssh\\id"
    } else {
        "/home/me/.ssh/id"
    };

    fn paths() -> SshPaths {
        SshPaths::under(Path::new("/data"), None)
    }

    #[test]
    fn patience_stands_still_while_the_person_is_asked() {
        let mut patience = Patience::new(Duration::from_secs(45));

        patience.last = Instant::now() - Duration::from_secs(40);
        assert!(!patience.is_over(false));
        patience.last = Instant::now() - Duration::from_secs(60);
        assert!(!patience.is_over(true));
        patience.last = Instant::now() - Duration::from_secs(6);
        assert!(patience.is_over(false));
    }

    #[cfg(unix)]
    #[test]
    fn a_route_has_a_master_of_its_own_for_each_server_it_leads_to() {
        let control_path = |target: &Target| {
            ssh_args(target, &paths())
                .into_iter()
                .find(|argument| argument.starts_with("ControlPath="))
        };
        let office = |address: &str| Target {
            address: address.into(),
            route: Some("192.168.1.20".into()),
            ..target()
        };
        let paired_there = Target {
            address: "192.168.1.20".into(),
            ..target()
        };
        let (a, b) = (office("build.example.com"), office("other.example.com"));

        // ssh checks no key when it joins a master, so these three must never meet at one socket.
        assert_ne!(control_path(&a), control_path(&b));
        assert_ne!(control_path(&a), control_path(&paired_there));
        assert!(!same_master(&a, &b) && !same_master(&a, &paired_there));
        // A list of other addresses names no socket: two sessions to one address share it whatever is listed.
        assert!(same_master(
            &a,
            &Target {
                alternates: vec!["192.168.1.20".into()],
                ..a.clone()
            }
        ));

        let args = ssh_args(&a, &paths());

        assert!(args.contains(&format!("HostKeyAlias={}", target().host_spec())));
        assert_eq!(args.last().map(String::as_str), Some("192.168.1.20"));
    }

    #[test]
    fn a_failed_route_is_reported_without_its_address() {
        let routed = Target {
            route: Some("192.168.1.20".into()),
            ..target()
        };

        for said in [
            "ssh: connect to host 192.168.1.20 port 22: Connection refused",
            "deploy@192.168.1.20: Permission denied (publickey).",
        ] {
            assert!(!exec_failure(&routed, Some(255), said).contains("192.168"));
            assert!(
                !explain(&routed, "ssh ended", &Mutex::new(said.to_owned())).contains("192.168")
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn servers_with_one_destination_and_two_keys_do_not_share_a_master() {
        let control_path = |identity: Option<&str>| {
            let mut one = target();

            one.identity_file = identity.map(str::to_owned);

            option_values(&ssh_args(&one, &paths()))
                .into_iter()
                .find(|option| option.starts_with("ControlPath="))
                .map(str::to_owned)
                .unwrap()
        };
        let first = control_path(Some("/home/me/.ssh/one"));
        let second = control_path(Some("/home/me/.ssh/two"));

        assert_ne!(first, second);
        assert_ne!(first, control_path(None));
        assert_eq!(first, control_path(Some("/home/me/.ssh/one")));
    }

    #[test]
    fn a_permission_error_from_a_remote_command_is_not_called_a_refused_login() {
        let said = "mkdir: cannot create directory '/home/me/.neore': Permission denied";
        let message = exec_failure(&target(), Some(1), said);

        assert!(message.contains(said), "{message}");
        assert!(!message.contains("refused the login"), "{message}");

        let login = exec_failure(
            &target(),
            Some(255),
            "deploy@build.example.com: Permission denied (publickey).",
        );

        assert!(login.contains("refused the login"), "{login}");
    }

    #[test]
    fn every_wording_of_a_refused_login_is_called_one() {
        for said in [
            "Too many authentication failures",
            "No supported authentication methods available (server sent: publickey)",
        ] {
            let message = explain(&target(), said, &Mutex::new(said.to_owned()));

            assert!(message.contains("refused the login"), "{message}");
            assert!(!SshError::from_connect_failure(message).retryable());
        }
    }

    #[test]
    fn every_authentication_failure_stops_the_reconnecting() {
        for said in [
            "Permission denied (publickey).",
            "Received disconnect from 10.0.0.1 port 22:2: Too many authentication failures",
            "No supported authentication methods available (server sent: publickey)",
        ] {
            let message = explain(&target(), "", &Mutex::new(said.to_owned()));

            assert!(
                !SshError::from_connect_failure(message).retryable(),
                "{said}"
            );
        }

        let down = explain(
            &target(),
            "",
            &Mutex::new("Connection timed out".to_owned()),
        );

        assert!(SshError::from_connect_failure(down).retryable());
    }

    #[test]
    fn a_remote_command_keeps_only_the_start_of_what_it_prints() {
        let long = vec![b'x'; EXEC_OUTPUT_LIMIT as usize + 4096];
        let kept = drain(io::Cursor::new(long)).join().unwrap();

        assert_eq!(kept.len(), EXEC_OUTPUT_LIMIT as usize);
    }

    fn option_values(args: &[String]) -> Vec<&str> {
        args.windows(2)
            .filter(|pair| pair[0] == "-o")
            .map(|pair| pair[1].as_str())
            .collect()
    }

    #[test]
    fn ssh_runs_with_every_option_the_plan_names_and_no_config() {
        let args = ssh_args(&target(), &paths());
        let options = option_values(&args);
        let known_hosts = format!(
            "UserKnownHostsFile=\"{}\"",
            Path::new("/data").join("ssh").join("known_hosts").display()
        );
        let global_hosts = format!("GlobalKnownHostsFile={NULL_DEVICE}");

        for expected in [
            "StrictHostKeyChecking=yes",
            known_hosts.as_str(),
            global_hosts.as_str(),
            "UpdateHostKeys=no",
            "CheckHostIP=no",
            "PasswordAuthentication=no",
            "KbdInteractiveAuthentication=no",
            "ForwardAgent=no",
            "ClearAllForwardings=yes",
        ] {
            assert!(
                options.contains(&expected),
                "{expected} is missing: {options:?}"
            );
        }

        #[cfg(unix)]
        for expected in [
            "ControlMaster=auto",
            "ControlPath=\"/data/ssh/cm/%C\"",
            "ControlPersist=10m",
        ] {
            assert!(options.contains(&expected), "{expected} is missing");
        }

        // Without a tty, without the user's or the system's config, and no option can be read from the data.
        assert!(args.windows(2).any(|pair| pair == ["-F", NULL_DEVICE]));
        assert!(args.contains(&"-T".to_owned()));
        assert!(!options.iter().any(|option| option.starts_with("BatchMode")));
        assert_eq!(&args[args.len() - 2..], ["--", "build.example.com"]);
        assert!(args.windows(2).any(|pair| pair == ["-l", "deploy"]));
    }

    #[test]
    fn a_terminal_is_a_tty_that_cannot_open_a_connection_or_a_listener() {
        let mut target = target();

        target.forward_agent = true;

        let args = build_args(&target, &paths(), Session::Terminal);
        let options = option_values(&args);
        let known_hosts = format!(
            "UserKnownHostsFile=\"{}\"",
            Path::new("/data").join("ssh").join("known_hosts").display()
        );
        let global_hosts = format!("GlobalKnownHostsFile={NULL_DEVICE}");

        for expected in [
            "StrictHostKeyChecking=yes",
            known_hosts.as_str(),
            global_hosts.as_str(),
            "ClearAllForwardings=yes",
            "PasswordAuthentication=no",
            // Nothing is asked on a terminal, and the agent is not handed to a server's shell.
            "BatchMode=yes",
            "ForwardAgent=no",
            // Fails closed when the master is gone, instead of connecting by itself.
            "ProxyCommand=false",
        ] {
            assert!(
                options.contains(&expected),
                "{expected} is missing: {options:?}"
            );
        }

        #[cfg(unix)]
        {
            assert!(options.contains(&"ControlMaster=no"));
            assert!(!options.contains(&"ControlMaster=auto"));
        }

        // A tty, no escape character (`~C` would open ssh's command line and its forwards), no remote command.
        assert!(args.contains(&"-t".to_owned()));
        assert!(!args.contains(&"-T".to_owned()));
        assert!(args.windows(2).any(|pair| pair == ["-e", "none"]));
        assert!(args.windows(2).any(|pair| pair == ["-F", NULL_DEVICE]));
        assert_eq!(&args[args.len() - 2..], ["--", "build.example.com"]);
    }

    #[test]
    fn a_forward_listens_on_this_computer_only_and_is_the_one_run_that_keeps_it() {
        let args = forward_args(&target(), &paths(), "forward", 40_000, 5173);

        assert_eq!(
            &args[args.len() - 6..],
            [
                "-O",
                "forward",
                "-L",
                "127.0.0.1:40000:localhost:5173",
                "--",
                "build.example.com"
            ]
        );
        assert!(args.contains(&"ClearAllForwardings=no".to_owned()));
        assert!(!args.contains(&"ClearAllForwardings=yes".to_owned()));
        assert!(ssh_args(&target(), &paths()).contains(&"ClearAllForwardings=yes".to_owned()));
    }

    #[test]
    fn a_control_operation_goes_before_the_destination() {
        let args = control_args(&target(), &paths(), "exit");

        assert_eq!(
            &args[args.len() - 4..],
            ["-O", "exit", "--", "build.example.com"]
        );
    }

    #[test]
    fn a_key_file_is_the_only_identity_and_forwarding_is_opt_in() {
        let mut target = target();

        target.identity_file = Some("/home/me/.ssh/neore".into());
        target.forward_agent = true;

        let args = ssh_args(&target, &paths());

        assert!(args
            .windows(2)
            .any(|pair| pair == ["-i", "/home/me/.ssh/neore"]));
        assert!(option_values(&args).contains(&"IdentitiesOnly=yes"));
        assert!(option_values(&args).contains(&"ForwardAgent=yes"));
    }

    #[test]
    fn a_path_with_a_space_stays_one_option_value() {
        let paths = SshPaths::under(
            Path::new("/Users/me/Library/Application Support/Neore"),
            None,
        );
        let args = ssh_args(&target(), &paths);

        let known_hosts = format!(
            "UserKnownHostsFile=\"{}\"",
            Path::new("/Users/me/Library/Application Support/Neore")
                .join("ssh")
                .join("known_hosts")
                .display()
        );

        assert!(option_values(&args).contains(&known_hosts.as_str()));
    }

    #[test]
    fn the_remote_command_starts_from_an_empty_environment() {
        let launch = "0123456789abcdef0123456789abcdef";
        let desktop = "0123456789abcdef";
        let command = remote_command(false, &default_binary(), launch, desktop);

        assert_eq!(
            command,
            format!("exec env -i HOME=\"$HOME\" PATH=/usr/bin:/bin LANG=C.UTF-8 \"$HOME/.neore/host/{HOST_VERSION}/neore-host\" --stdio --launch {launch}")
        );
        assert!(!command.contains("SSH_AUTH_SOCK"));

        let forwarding = remote_command(true, "x", launch, desktop);

        assert!(forwarding.contains("SSH_AUTH_SOCK=\"$SSH_AUTH_SOCK\""));
        assert!(forwarding.ends_with(&format!("--launch {launch} --desktop {desktop}")));
    }

    #[test]
    fn nothing_that_reads_as_an_option_is_accepted() {
        let with = |change: fn(&mut Target)| {
            let mut target = target();

            change(&mut target);
            target.validate()
        };

        assert!(with(|_| {}).is_ok());
        assert!(with(|t| t.address = "-oProxyCommand=touch".into()).is_err());
        assert!(with(|t| t.address = "a b".into()).is_err());
        assert!(with(|t| t.address = "host;rm".into()).is_err());
        assert!(with(|t| t.address = "user@host".into()).is_err());
        assert!(with(|t| t.address = "::1".into()).is_ok());
        assert!(with(|t| t.user = "-oProxyCommand=x".into()).is_err());
        assert!(with(|t| t.user = "a b".into()).is_err());
        assert!(with(|t| t.port = 0).is_err());
        assert!(with(|t| t.identity_file = Some("relative/key".into())).is_err());
        assert!(with(|t| t.identity_file = Some("/k\"ey".into())).is_err());
        assert!(with(|t| t.identity_file = Some(ABSOLUTE_KEY.into())).is_ok());
    }

    #[test]
    fn a_non_default_port_is_filed_the_way_known_hosts_files_it() {
        let mut target = target();

        assert_eq!(target.host_spec(), "build.example.com");
        target.port = 2222;
        assert_eq!(target.host_spec(), "[build.example.com]:2222");
    }

    #[test]
    fn control_sockets_stay_out_of_tmp_and_inside_the_socket_limit() {
        let deep = Path::new("/Users/someone/Library/Application Support/Neore Desktop Preview");
        let home = Path::new("/Users/someone");
        let moved = SshPaths::under(deep, Some(home));

        assert_eq!(moved.control_dir, home.join(".neore").join("cm"));
        assert!(moved.control_dir.as_os_str().len() + CONTROL_PATH_MARGIN <= SOCKET_PATH_LIMIT);
        assert_eq!(
            SshPaths::under(Path::new("/data"), Some(home)).control_dir,
            Path::new("/data").join("ssh").join("cm")
        );
    }

    /// The fingerprint of an ed25519 key, as `ssh-keygen -lf` printed it.
    #[test]
    fn a_fingerprint_is_the_sha256_of_the_key_in_ssh_keygens_form() {
        let key = HostKey {
            blob: "AAAAC3NzaC1lZDI1NTE5AAAAIEP+YmaNKEEP9QIxWrDvG/5Np6vN9WsgVWIYBUUjdBTH".into(),
            key_type: "ssh-ed25519".into(),
        };

        assert_eq!(
            key.fingerprint(),
            "SHA256:S7+fpMdBp5qAGC8UrcuUdntN8bLq3B4WWB2/s7u50MM"
        );
        assert_eq!(key.label(), "ED25519");
    }

    #[test]
    fn pinned_keys_are_read_for_the_host_they_were_filed_under() {
        let text = "# comment\nhost-a ssh-ed25519 AAAA\n[host-b]:2222,10.0.0.2 ssh-rsa BBBB\nhost-a ssh-dss CCCC\n";

        assert_eq!(
            parse_keys(text, Some("host-a")),
            vec![HostKey {
                blob: "AAAA".into(),
                key_type: "ssh-ed25519".into()
            }]
        );
        assert_eq!(parse_keys(text, Some("[host-b]:2222")).len(), 1);
        assert!(parse_keys(text, Some("host-c")).is_empty());
        assert_eq!(parse_keys(text, None).len(), 2);
    }

    #[test]
    fn every_ecdsa_curve_ssh_scans_for_can_be_pinned() {
        let text = "h ecdsa-sha2-nistp256 A\nh ecdsa-sha2-nistp384 B\nh ecdsa-sha2-nistp521 C\n";
        let keys = parse_keys(text, Some("h"));

        assert_eq!(keys.len(), 3);
        assert!(keys.iter().all(|key| key.label() == "ECDSA"));
    }

    #[test]
    fn a_pin_is_owner_only_and_forgetting_it_leaves_the_others() {
        let dir = TestDir::at("ssh-pin");
        let paths = SshPaths::under(&dir, None);
        let key = |blob: &str| HostKey {
            blob: blob.into(),
            key_type: "ssh-ed25519".into(),
        };

        pin(&paths, "host-a", &key("AAAA")).unwrap();
        pin(&paths, "host-b", &key("BBBB")).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            assert_eq!(
                fs::metadata(&paths.known_hosts)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(paths.known_hosts.parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }

        forget_keys(&paths, "host-a").unwrap();

        assert!(pinned_keys(&paths, "host-a").is_empty());
        assert_eq!(pinned_keys(&paths, "host-b"), vec![key("BBBB")]);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_changed_key_error_carries_both_fingerprints() {
        let message = SshError::HostKeyChanged {
            pinned: vec!["SHA256:old (ED25519)".into()],
            presented: vec!["SHA256:new (ED25519)".into()],
            target: "deploy@build:22".into(),
        }
        .to_string();

        assert!(message.contains("SHA256:old") && message.contains("SHA256:new"));
    }

    #[test]
    fn a_response_frame_reaches_the_request_it_answers() {
        let pending: Pending = Arc::default();
        let (sender, receiver) = channel();

        pending.lock().unwrap().insert(
            7,
            Waiter {
                agent: None,
                chunks: None,
                reply: sender,
            },
        );
        route(&pending, br#"{"kind":"event","name":"x","data":{}}"#);
        route(
            &pending,
            br#"{"kind":"response","id":8,"ok":true,"result":{"status":"completed"}}"#,
        );
        route(
            &pending,
            br#"{"kind":"response","id":7,"ok":true,"result":{"status":"completed","output":"hi","truncated":false}}"#,
        );

        let outcome = receiver.try_recv().unwrap().unwrap();

        assert_eq!(
            (outcome["status"].as_str(), outcome["output"].as_str()),
            (Some("completed"), Some("hi"))
        );
        assert!(pending.lock().unwrap().is_empty());
    }

    #[derive(Default)]
    struct Heard {
        ended: Mutex<Vec<Result<AgentExit, String>>>,
        heard: Mutex<Vec<(bool, Vec<u8>)>>,
    }

    impl AgentSink for Heard {
        fn output(&self, stderr: bool, bytes: &[u8]) {
            self.heard.lock().unwrap().push((stderr, bytes.to_vec()));
        }

        fn ended(&self, result: Result<AgentExit, String>) {
            self.ended.lock().unwrap().push(result);
        }
    }

    #[test]
    fn an_agents_output_and_end_reach_its_sink_in_order_and_a_lost_connection_ends_it() {
        let pending: Pending = Arc::default();
        let heard = Arc::new(Heard::default());
        let (reply, _) = channel();

        pending.lock().unwrap().insert(
            5,
            Waiter {
                agent: Some(Arc::clone(&heard) as Arc<dyn AgentSink>),
                chunks: None,
                reply,
            },
        );

        let frame = |tag: u8, id: u64, bytes: &[u8]| {
            let mut frame = vec![tag];

            frame.extend_from_slice(&id.to_be_bytes());
            frame.extend_from_slice(bytes);
            frame
        };

        route(&pending, &frame(CHUNK_TAG, 5, b"out"));
        route(&pending, &frame(STDERR_TAG, 5, b"err"));
        // Another request's chunks and an unknown id are dropped.
        route(&pending, &frame(CHUNK_TAG, 6, b"stray"));
        route(
            &pending,
            br#"{"kind":"response","id":5,"ok":true,"result":{"code":3,"signal":null}}"#,
        );

        assert_eq!(
            heard.heard.lock().unwrap().as_slice(),
            [(false, b"out".to_vec()), (true, b"err".to_vec())]
        );
        assert_eq!(
            heard.ended.lock().unwrap().as_slice(),
            [Ok(AgentExit {
                code: Some(3),
                signal: None
            })]
        );
        assert!(pending.lock().unwrap().is_empty());

        // An agent still running when the connection dies is told, once.
        let lost = Arc::new(Heard::default());
        let (reply, _) = channel();

        pending.lock().unwrap().insert(
            9,
            Waiter {
                agent: Some(Arc::clone(&lost) as Arc<dyn AgentSink>),
                chunks: None,
                reply,
            },
        );
        fail_pending(&pending);

        assert_eq!(
            lost.ended.lock().unwrap().as_slice(),
            [Err("the connection to the server was lost".to_owned())]
        );
        assert!(pending.lock().unwrap().is_empty());
    }

    fn chunk_frame(id: u64, bytes: usize) -> Vec<u8> {
        let mut frame = vec![crate::frame::CHUNK_TAG];

        frame.extend_from_slice(&id.to_be_bytes());
        frame.resize(frame.len() + bytes, 0);

        frame
    }

    /// The reader of the connection carries every other request's answer: a download nobody is draining must
    /// neither stop it nor make it wait.
    #[test]
    fn chunks_nobody_drains_never_hold_up_the_reader_and_a_late_writer_is_told() {
        let pending: Pending = Arc::default();
        let (sender, incoming) = channel();
        let (reply, _) = channel();
        let chunks = Chunks {
            backlog: Arc::default(),
            overflowed: Arc::default(),
            sender,
        };

        pending.lock().unwrap().insert(
            3,
            Waiter {
                agent: None,
                chunks: Some(chunks.clone()),
                reply,
            },
        );

        for _ in 0..40 {
            route(&pending, &chunk_frame(3, 256 * 1024));
        }

        assert!(!chunks.overflowed.load(Ordering::SeqCst));
        assert_eq!(incoming.try_iter().count(), 40);

        // The ten MiB above are still counted as waiting (nothing wrote them), so the cap is reached.
        for _ in 0..(MAX_BACKLOG / (1024 * 1024) + 1) {
            route(&pending, &chunk_frame(3, 1024 * 1024));
        }

        assert!(chunks.overflowed.load(Ordering::SeqCst));
        assert!(chunks.backlog.load(Ordering::SeqCst) <= MAX_BACKLOG);
    }

    /// A stdin the far side never reads.
    struct Stalled(std::sync::mpsc::Receiver<()>);

    impl Write for Stalled {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            let _ = self.0.recv();

            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[cfg(unix)]
    fn over_a_stalled_pipe() -> (HostConnection, std::sync::mpsc::Sender<()>) {
        let (release, stalled) = channel();
        let (outbox, _writer) = Outbox::new(Stalled(stalled), OUTBOX_BYTES);
        let child = Command::new("sleep")
            .arg("60")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let connection = HostConnection {
            alive: Arc::new(AtomicBool::new(true)),
            child: Mutex::new(child),
            exit_master: Vec::new(),
            hello: Hello {
                agents: true,
                platform: "linux".into(),
                project_settings: true,
                protocol: PROTOCOL_VERSION,
                sandbox: RemoteSandbox {
                    available: true,
                    detail: String::new(),
                },
                version: "test".into(),
            },
            launch_id: "test".into(),
            exit_code: AtomicI64::new(i64::MIN),
            next_id: AtomicU64::new(1),
            outbox,
            pending: Arc::default(),
            stderr: Arc::default(),
            target: target(),
        };

        (connection, release)
    }

    /// The Electron main process calls in synchronously: a server that stopped reading must not hold the call.
    #[cfg(unix)]
    #[test]
    fn stopping_an_agent_never_waits_on_a_pipe_the_server_stopped_reading() {
        let (connection, release) = over_a_stalled_pipe();
        let started = Instant::now();

        // Fill what the input may use; the writer thread is stuck on the first frame.
        let mut refused = false;

        for _ in 0..64 {
            if connection.agent_write(9, &vec![0u8; 1024 * 1024]).is_err() {
                refused = true;

                break;
            }
        }

        assert!(refused, "the input is bounded and refuses past it");
        // A stop still queues behind the full buffer, and returns at once.
        connection.agent_stop(9);
        assert!(
            connection.is_alive(),
            "room beyond the data allowance remains"
        );
        assert!(started.elapsed() < Duration::from_secs(2));

        drop(release);
        connection.close();
    }

    #[cfg(unix)]
    #[test]
    fn a_connection_whose_pipe_is_stalled_past_even_a_cancel_is_closed() {
        let (connection, release) = over_a_stalled_pipe();
        let started = Instant::now();

        for _ in 0..64 {
            if connection.agent_write(9, &vec![0u8; 1024 * 1024]).is_err() {
                break;
            }
        }

        // Cancels fill the headroom; the one that does not fit ends the connection.
        for target in 0..1_000_000u64 {
            if !connection.is_alive() {
                break;
            }

            connection.cancel(target);
        }

        assert!(!connection.is_alive());
        assert!(started.elapsed() < Duration::from_secs(5));
        drop(release);
    }
}
