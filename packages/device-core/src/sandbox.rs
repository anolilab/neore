//! The OS sandbox around `shell_run`: an approved command can change files only
//! in the shared folders (and its own private temp folder), can read the system
//! and toolchain folders it needs to run, and cannot see the rest of the home
//! folder.
//!
//! - **Linux:** Landlock, applied in the child between `fork` and `exec` together
//!   with `PR_SET_NO_NEW_PRIVS`. The ruleset is built in the parent; the child
//!   only makes a few syscalls. Best effort across ABIs (5.13+), but a kernel
//!   without Landlock is reported as unavailable, never silently skipped. With
//!   the network off, a seccomp-bpf filter is installed right after it: it
//!   makes `socket(2)` fail with `EPERM` for every family except `AF_UNIX` and
//!   `AF_NETLINK` (and refuses `io_uring_setup`, whose `IORING_OP_SOCKET` would
//!   sidestep it). If the filter cannot be installed the spawn fails. Only
//!   little-endian x86_64 and aarch64 have the filter: elsewhere a command
//!   without network is refused unless the user allowed unsandboxed shells, and
//!   then keeps its Landlock confinement ([`Policy::network_gap`]) with a prompt
//!   that says its network is not blocked.
//! - **macOS:** `sandbox-exec` with a generated SBPL profile. Every path reaches
//!   the profile as a `-D` parameter, never spliced into its text.
//! - **Windows:** a sandbox for the first-party agent's tools only (`winconfine/`: the operating system's process
//!   container where the machine has it, else an AppContainer with the approved folders granted by a journalled
//!   walk). Everything else (the chat-side tools, local MCP servers) has none: commands run in a kill-on-close
//!   Job Object (`shell.rs`) and are reported as unsandboxed.
//!
//! Network access has three tiers ([`NetworkTier`]). `Off` (the default for shell
//! commands) blocks it on macOS and Linux; on Linux that means no sockets except
//! local Unix and netlink ones. `On` leaves it alone. `Dependencies` ("common
//! dependencies only") lets a program reach the hosts in [`crate::egress`] and
//! nothing else: the program may connect only to a filtering proxy on the loopback
//! (`egress.rs`) that this process runs, and the proxy dials listed hosts. That is
//! enforced where the OS can name the one allowed destination, which today is macOS
//! (`sandbox-exec` allows `localhost:<port>`). Linux cannot: Landlock filters TCP
//! by port, not by address, so a rule for the proxy's port would also admit that
//! port on every other host, and seccomp cannot read the address. The tier is
//! therefore refused there ([`dependencies_support`]), never downgraded to `On`.
//! The user's "Require sandbox for shell commands and local MCP servers" setting (default on) refuses `shell_run` and local MCP
//! servers where [`support`] says unavailable (on Windows, for every caller but the first-party agent's tools, which ask
//! `winconfine::support`).

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::protect::{Protect, PROTECTED_GIT_ENTRIES, PROTECTED_RC_FILES};

/// How far a sandboxed program may reach into the network.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum NetworkTier {
    /// No network (macOS, Linux and the first-party agent's Windows confinement).
    #[default]
    Off,
    /// Only the package registries and source hosts of [`crate::egress::DEPENDENCY_HOSTS`].
    Dependencies,
    /// Everything.
    On,
}

impl NetworkTier {
    /// The tier of a yes/no network switch (a server has no tiers): everything, or nothing.
    pub fn from_allowed(allowed: bool) -> Self {
        if allowed {
            Self::On
        } else {
            Self::Off
        }
    }
}

/// Whether this computer can confine a shell command, probed per call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Support {
    /// Commands run confined; the text names the mechanism.
    Available(String),
    /// Commands would run with the user's full access; the text says why.
    Unavailable(String),
}

/// What a sandboxed command may reach.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Policy {
    /// Read, write, create, delete and execute: the shared folders, plus the
    /// run's private temp folder (added by `shell.rs`).
    pub writable: Vec<PathBuf>,
    /// Read and execute only: system and toolchain folders. Missing ones are skipped.
    pub readable: Vec<PathBuf>,
    /// Hidden except for `writable`/`readable` entries under it (macOS; on
    /// Linux everything not listed is hidden anyway).
    pub home: Option<PathBuf>,
    /// How far the command may reach into the network. `Off` is denied on macOS
    /// and, on Linux, by refusing every socket family but Unix and netlink
    /// (seccomp); `Dependencies` only on macOS. Windows enforces `Off` and `On` for the first-party agent's tools, and
    /// refuses `Dependencies`.
    pub network: NetworkTier,
    /// The loopback port of the filtering proxy a `Dependencies` program may
    /// connect to. Not part of the planned policy: the caller starts the proxy
    /// when it spawns the program and sets this on its own copy. Unset, the
    /// profile of a `Dependencies` policy is the one for `Off`.
    pub proxy_port: Option<u16>,
    /// Why `network: false` cannot be enforced (Linux on a CPU the seccomp
    /// filter does not cover). The command keeps its Landlock confinement and
    /// the prompt says the network is open.
    pub network_gap: Option<String>,
    /// Caller's choice, off by default (the chat-side tools never set it). macOS only: the profile denies
    /// libproc's view of processes outside this sandbox (`proc_pidpath`, `proc_pidinfo`, `lsof -p <other>`).
    /// **It does not hide another process's arguments or environment** (`sysctl kern.procargs2` is not governed
    /// by `process-info*`) **and not the process list** (`pgrep`, `kill -0`, `sysctl kern.proc` still work), so it
    /// is no cover for a secret in a parent's environment. Linux: no effect (Landlock already scopes other
    /// processes).
    pub hide_processes: bool,
    /// Caller's choice, off by default: paths inside the shared folders a command may not write ([`Protect`], which
    /// names the folders it covers). macOS only, by the profile. Landlock cannot carve an exception out of a
    /// writable folder, so on Linux the file tools refuse these paths (`fs.rs`) and a command can still write them
    /// ([`protect_gap`]).
    pub protect: Option<Protect>,
    /// Caller's choice, off by default (the chat-side tools never set it): the run's `git` reads an empty global
    /// configuration file in the run's temp folder, and no system one ([`crate::shell::git_config_env`]). The profile
    /// hides the home folder's contents, so without it `git` meets `~/.gitconfig` as a refusal instead of an absence
    /// and stops with "unable to access". Nothing of the person's own configuration (credentials, signing, an
    /// identity) is made readable.
    pub own_git_config: bool,
}

/// `name` as an SBPL/regex pattern that matches it in any letter case.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn case_blind(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphabetic() {
                format!("[{}{}]", c.to_ascii_lowercase(), c.to_ascii_uppercase())
            } else if c == '.' {
                "[.]".to_owned()
            } else {
                c.to_string()
            }
        })
        .collect()
}

/// Read-only system folders on Linux. `/run` is NOT listed whole: the user's
/// `/run/user/<uid>` can hold credentials (e.g. container registry auth).
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
const LINUX_SYSTEM_READ: &[&str] = &[
    "/bin",
    "/dev",
    "/etc",
    "/lib",
    "/lib32",
    "/lib64",
    "/libx32",
    "/nix",
    "/opt",
    "/proc",
    "/run/NetworkManager",
    "/run/current-system",
    "/run/resolvconf",
    "/run/systemd/resolve",
    "/sbin",
    "/snap",
    "/sys",
    "/usr",
];

/// Device files and shared memory a normal command writes to (`> /dev/null`).
/// Terminals (`/dev/tty*`, `/dev/pts/*`) are deliberately absent: a command that
/// can write to one can inject keys into the user's other sessions (TIOCSTI).
/// Landlock cannot restrict the ioctl itself, so withholding write is the control.
/// They stay readable through `/dev` in [`LINUX_SYSTEM_READ`].
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
const LINUX_DEVICE_WRITE: &[&str] = &[
    "/dev/full",
    "/dev/null",
    "/dev/ptmx",
    "/dev/random",
    "/dev/shm",
    "/dev/urandom",
    "/dev/zero",
];

/// Toolchain folders under the home folder, readable so `cargo`, `node`,
/// `python`… installed per user still run. Deliberately NOT whole `~/.cargo`
/// (credentials.toml), `~/.npmrc`, `~/.ssh`, `~/.config` or `~/.gitconfig`.
const HOME_TOOLCHAINS: &[&str] = &[
    ".asdf",
    ".bun",
    ".cargo/bin",
    ".deno",
    ".local/bin",
    ".local/lib",
    ".local/share/fnm",
    ".local/share/mise",
    ".local/share/pnpm",
    ".local/share/uv",
    ".nix-profile",
    ".nvm",
    ".pyenv",
    ".rbenv",
    ".rustup",
    ".sdkman",
    ".volta",
    "go/bin",
];

pub fn home() -> Option<PathBuf> {
    crate::config_dir::home(crate::config_dir::Platform::current(), |name| {
        std::env::var_os(name)
    })
}

impl Policy {
    /// The policy for commands in `roots` (canonical shared folders).
    pub fn for_roots(roots: &[PathBuf], home: Option<&Path>) -> Policy {
        let mut readable: Vec<PathBuf> = if cfg!(target_os = "linux") {
            LINUX_SYSTEM_READ.iter().map(PathBuf::from).collect()
        } else {
            Vec::new()
        };

        if let Some(home) = home {
            readable.extend(HOME_TOOLCHAINS.iter().map(|dir| home.join(dir)));
        }

        Policy {
            writable: roots.to_vec(),
            readable,
            home: home.map(Path::to_path_buf),
            network: NetworkTier::Off,
            proxy_port: None,
            network_gap: None,
            hide_processes: false,
            protect: None,
            own_git_config: false,
        }
    }
}

/// One Landlock rule: a folder (or file) and whether it is read-only.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LandlockRule {
    pub path: PathBuf,
    pub writable: bool,
}

/// The Landlock rules for `policy`: everything it lists, plus the device files.
/// Everything else — the home folder included — is unreachable.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub fn landlock_rules(policy: &Policy) -> Vec<LandlockRule> {
    let read = policy.readable.iter().map(|path| LandlockRule {
        path: path.clone(),
        writable: false,
    });
    let write = LINUX_DEVICE_WRITE
        .iter()
        .map(PathBuf::from)
        .chain(policy.writable.iter().cloned())
        .map(|path| LandlockRule {
            path,
            writable: true,
        });

    read.chain(write).collect()
}

/// The `sandbox-exec` profile and its `-D` parameters for `policy`. Later rules
/// win in SBPL, so each `deny` is followed by the exceptions to it.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn seatbelt_profile(policy: &Policy) -> (String, Vec<(String, String)>) {
    let mut params: Vec<(String, String)> = Vec::new();
    let mut param = |prefix: &str, path: &Path| {
        let name = format!("{prefix}_{}", params.len());

        params.push((name.clone(), path.to_string_lossy().into_owned()));
        format!("(subpath (param \"{name}\"))")
    };
    let writable: Vec<String> = policy
        .writable
        .iter()
        .map(|path| param("WRITE", path))
        .collect();
    let readable: Vec<String> = policy
        .readable
        .iter()
        .map(|path| param("READ", path))
        .collect();
    // A denylist over `allow default`, not full confinement: the escape routes
    // to other apps (`open`, `osascript`, `launchctl`), Apple events and the
    // launch-services lookup are closed; other binaries still run.
    let mut profile = String::from(
        "(version 1)\n(allow default)\n(deny file-write*)\n\
         (deny process-exec (literal \"/usr/bin/open\") (literal \"/usr/bin/osascript\") (literal \"/bin/launchctl\"))\n\
         (deny appleevent-send)\n\
         (deny mach-lookup (global-name \"com.apple.coreservices.launchservicesd\"))\n",
    );

    // `Dependencies` starts from the same denial as `Off` and re-allows exactly one destination, the loopback
    // port of this run's proxy (SBPL's `remote ip` takes only `*` or `localhost` as a host). Without a port it
    // stays denied.
    match policy.network {
        NetworkTier::On => {}
        NetworkTier::Off => profile.push_str("(deny network*)\n"),
        NetworkTier::Dependencies => {
            profile.push_str("(deny network*)\n");

            if let Some(port) = policy.proxy_port {
                params.push(("PROXY_PORT".to_owned(), port.to_string()));
                profile.push_str(
                    "(allow network-outbound (remote ip (string-append \"localhost:\" (param \"PROXY_PORT\"))))\n",
                );
            }
        }
    }

    // Opt-in (the agent's tool path); measured on macOS: the libproc calls about processes outside the sandbox fail,
    // `lsof -p <own pid>` and `git`, `node`, `python` keep working. `process-info-listpids` stays allowed because
    // `lsof` of the sandbox's own processes needs it. The process list and other processes' arguments and
    // environment stay readable: see [`Policy::hide_processes`].
    if policy.hide_processes {
        profile.push_str(
            "(deny process-info*)\n(allow process-info* (target same-sandbox))\n(allow process-info-listpids)\n",
        );
    }

    profile.push_str(
        "(allow file-write*\n    \
         (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/dtracehelper\")\n    \
         (regex #\"^/dev/fd/\")",
    );

    for rule in &writable {
        profile.push_str("\n    ");
        profile.push_str(rule);
    }

    profile.push_str(")\n");

    // After the write allowance: a later rule wins. Every write, create, rename and removal of a protected path is
    // denied, so a protected file cannot be replaced by a rename either, and `git init`, `git clone` and
    // `git worktree add` (which make a `.git`, its `hooks` and `config`) fail. Hard links and symlinks to a
    // protected path are refused by the same rules (measured). The folders a file could be swapped through, by moving
    // its folder away, are refused as well: those above a `Protect::files` entry, and a `.git`'s `modules/<name>` and
    // `worktrees/<name>` (which hold a submodule's and a worktree's own `config` and `hooks`).
    if let Some(protect) = &policy.protect {
        let git = case_blind(".git");
        let alternatives = |names: &[&str]| {
            names
                .iter()
                .map(|name| case_blind(name))
                .collect::<Vec<_>>()
                .join("|")
        };
        let entries = alternatives(PROTECTED_GIT_ENTRIES);
        let rc = alternatives(PROTECTED_RC_FILES);
        let (modules, worktrees) = (case_blind("modules"), case_blind("worktrees"));
        let mut denied = Vec::new();

        for (index, root) in protect.roots.iter().enumerate() {
            let name = format!("PROTECT_{index}");
            let start = format!("(regex (string-append \"^\" (regex-quote (param \"{name}\")) \"");

            params.push((name, root.to_string_lossy().into_owned()));
            denied.push(format!("{start}/(.*/)?{git}/({entries})(/|$)\"))"));
            denied.push(format!(
                "{start}/(.*/)?{git}/{modules}/(.*/)?({entries})(/|$)\"))"
            ));
            denied.push(format!(
                "{start}/(.*/)?{git}/{worktrees}/[^/]+/({entries})(/|$)\"))"
            ));
            denied.push(format!(
                "{start}/(.*/)?{git}/({modules}/(.*/)?{modules}|{modules}|{worktrees})/[^/]+$\"))"
            ));
            denied.push(format!("{start}/(.*/)?{git}$\"))"));
            denied.push(format!("{start}/({rc})$\"))"));
        }

        for (index, file) in protect.files.iter().enumerate() {
            let name = format!("PROTECT_FILE_{index}");

            params.push((name.clone(), file.to_string_lossy().into_owned()));
            denied.push(format!("(literal (param \"{name}\"))"));
        }

        for (index, folder) in protect.guarded_folders().iter().enumerate() {
            let name = format!("PROTECT_DIR_{index}");

            params.push((name.clone(), folder.to_string_lossy().into_owned()));
            denied.push(format!("(literal (param \"{name}\"))"));
        }

        if !denied.is_empty() {
            profile.push_str(&format!("(deny file-write* {})\n", denied.join(" ")));
        }
    }

    if let Some(home) = &policy.home {
        params.push(("HOME".to_owned(), home.to_string_lossy().into_owned()));
        // Contents hidden; names and sizes (stat) stay visible so path walks work.
        profile.push_str(
            "(deny file-read* (subpath (param \"HOME\")))\n\
             (allow file-read-metadata (subpath (param \"HOME\")))\n",
        );

        if !writable.is_empty() || !readable.is_empty() {
            profile.push_str("(allow file-read*");

            for rule in writable.iter().chain(&readable) {
                profile.push_str("\n    ");
                profile.push_str(rule);
            }

            profile.push_str(")\n");
        }
    }

    (profile, params)
}

/// Keeps what the sandbox needs alive until the child has been spawned.
#[derive(Default)]
pub struct Guard {
    #[cfg(target_os = "linux")]
    _ruleset: Option<std::os::fd::OwnedFd>,
}

#[cfg(target_os = "linux")]
mod linux {
    use std::os::fd::{AsRawFd, OwnedFd};
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    use landlock::{
        path_beneath_rules, Access, AccessFs, CompatLevel, Compatible, Ruleset, RulesetAttr,
        RulesetCreatedAttr, Scope, ABI,
    };

    use super::{landlock_rules, Guard, NetworkTier, Policy, DEPENDENCIES_UNSUPPORTED_LINUX};

    // The classic BPF opcodes the filter uses (`linux/bpf_common.h`).
    const BPF_LD_W_ABS: u16 = 0x20;
    const BPF_JMP_JEQ_K: u16 = 0x15;
    #[cfg(target_arch = "x86_64")]
    const BPF_JMP_JGE_K: u16 = 0x35;
    const BPF_RET_K: u16 = 0x06;

    // `struct seccomp_data` offsets: `nr`, `arch`, then `args[0]`. Argument 0
    // is read as its low 32-bit word, which sits first only on little endian,
    // so `network_filter` refuses every other byte order at runtime.
    const OFFSET_NR: u32 = 0;
    const OFFSET_ARCH: u32 = 4;
    const OFFSET_ARG0: u32 = 16;

    #[cfg(target_arch = "x86_64")]
    const AUDIT_ARCH: u32 = 0xC000_003E;
    #[cfg(target_arch = "aarch64")]
    const AUDIT_ARCH: u32 = 0xC000_00B7;

    /// x32 syscalls report the x86_64 arch with this bit set in the number.
    #[cfg(target_arch = "x86_64")]
    const X32_SYSCALL_BIT: u32 = 0x4000_0000;

    /// Where a filter instruction goes next.
    #[derive(Clone, Copy)]
    enum To {
        Next,
        Allow,
        Deny,
        Kill,
    }

    fn statement(code: u16, k: u32) -> (u16, u32, To, To) {
        (code, k, To::Next, To::Next)
    }

    fn branch(code: u16, k: u32, yes: To, no: To) -> (u16, u32, To, To) {
        (code, k, yes, no)
    }

    /// The seccomp-bpf program for a command that may not use the network:
    /// `socket(2)` fails with `EPERM` for every family except `AF_UNIX` and
    /// `AF_NETLINK` (both local to the kernel), `io_uring_setup` fails with
    /// `EPERM`, every other syscall is allowed, and a process of another
    /// architecture (32-bit compat, x32) is killed. Fails when this architecture
    /// has no filter, so an unsupported machine never runs a command unconfined.
    pub fn network_filter() -> Result<Vec<libc::sock_filter>, String> {
        #[cfg(not(all(
            any(target_arch = "x86_64", target_arch = "aarch64"),
            target_endian = "little"
        )))]
        {
            Err(
                "the network sandbox supports only little-endian x86_64 and aarch64 Linux"
                    .to_owned(),
            )
        }

        #[cfg(all(
            any(target_arch = "x86_64", target_arch = "aarch64"),
            target_endian = "little"
        ))]
        {
            let mut program = vec![
                statement(BPF_LD_W_ABS, OFFSET_ARCH),
                branch(BPF_JMP_JEQ_K, AUDIT_ARCH, To::Next, To::Kill),
                statement(BPF_LD_W_ABS, OFFSET_NR),
            ];

            #[cfg(target_arch = "x86_64")]
            program.push(branch(BPF_JMP_JGE_K, X32_SYSCALL_BIT, To::Kill, To::Next));

            program.extend([
                branch(
                    BPF_JMP_JEQ_K,
                    libc::SYS_io_uring_setup as u32,
                    To::Deny,
                    To::Next,
                ),
                branch(BPF_JMP_JEQ_K, libc::SYS_socket as u32, To::Next, To::Allow),
                statement(BPF_LD_W_ABS, OFFSET_ARG0),
                branch(BPF_JMP_JEQ_K, libc::AF_UNIX as u32, To::Allow, To::Next),
                branch(BPF_JMP_JEQ_K, libc::AF_NETLINK as u32, To::Allow, To::Deny),
            ]);

            let allow = program.len();
            let target = |from: usize, to: To| -> u8 {
                let index = match to {
                    To::Next => from + 1,
                    To::Allow => allow,
                    To::Deny => allow + 1,
                    To::Kill => allow + 2,
                };

                u8::try_from(index - from - 1).expect("filter jumps stay short")
            };
            let mut filter: Vec<libc::sock_filter> = program
                .iter()
                .enumerate()
                .map(|(from, &(code, k, yes, no))| libc::sock_filter {
                    code,
                    jt: target(from, yes),
                    jf: target(from, no),
                    k,
                })
                .collect();
            let ret = |k: u32| libc::sock_filter {
                code: BPF_RET_K,
                jt: 0,
                jf: 0,
                k,
            };

            filter.push(ret(libc::SECCOMP_RET_ALLOW));
            filter.push(ret(libc::SECCOMP_RET_ERRNO | libc::EPERM as u32));
            filter.push(ret(libc::SECCOMP_RET_KILL_PROCESS));

            Ok(filter)
        }
    }

    /// Installs `filter` on the calling thread. Only `prctl`: safe between
    /// `fork` and `exec`.
    ///
    /// # Safety
    /// The caller must be the process that is about to `exec` (or a test child),
    /// since the filter cannot be removed.
    pub unsafe fn install_filter(filter: &[libc::sock_filter]) -> std::io::Result<()> {
        let program = libc::sock_fprog {
            len: filter.len() as libc::c_ushort,
            filter: filter.as_ptr().cast_mut(),
        };

        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err(std::io::Error::last_os_error());
        }

        if libc::prctl(
            libc::PR_SET_SECCOMP,
            libc::SECCOMP_MODE_FILTER as libc::c_ulong,
            std::ptr::addr_of!(program),
        ) != 0
        {
            return Err(std::io::Error::last_os_error());
        }

        Ok(())
    }

    /// Closes every socket this process would hand to the child, except those
    /// `exec` closes anyway. The network filter refuses only NEW sockets, and
    /// Landlock leaves open descriptors alone, so a connected socket (a service
    /// link, a D-Bus or display connection) would still move data in the
    /// sandbox. Pipes and files are left alone, which keeps the close-on-exec
    /// pipe `std` reports an `exec` failure through. An error means the sweep
    /// did not finish, so the spawn must fail. Only `open`, `getdents64`,
    /// `fstat`, `fcntl` and `close`: safe between `fork` and `exec`, no allocation.
    unsafe fn close_inherited_sockets() -> std::io::Result<()> {
        let dir = libc::open(
            c"/proc/self/fd".as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        );

        if dir < 0 {
            return Err(std::io::Error::last_os_error());
        }

        let result = close_sockets_listed_by(dir);

        libc::close(dir);

        result
    }

    /// Reads the descriptor listing `dir` and closes sockets as it goes, so the
    /// cost follows the number of open descriptors, not the highest number. The
    /// listing is read by position, so closing an entry already seen does not
    /// skip another; `dir` stays open until the caller closes it.
    unsafe fn close_sockets_listed_by(dir: libc::c_int) -> std::io::Result<()> {
        // u64 elements keep the buffer aligned for `dirent64`.
        let mut entries = [0u64; 512];

        loop {
            let read = libc::syscall(
                libc::SYS_getdents64,
                dir,
                entries.as_mut_ptr(),
                std::mem::size_of_val(&entries),
            );

            if read < 0 {
                return Err(std::io::Error::last_os_error());
            }

            if read == 0 {
                return Ok(());
            }

            let base = entries.as_ptr().cast::<u8>();
            let mut offset = 0;

            while offset < read as usize {
                let entry = base.add(offset).cast::<libc::dirent64>();
                let name = std::ptr::addr_of!((*entry).d_name).cast::<u8>();
                let mut fd: libc::c_int = 0;
                let mut numeric = *name != 0;
                let mut index = 0;

                while *name.add(index) != 0 {
                    let byte = *name.add(index);

                    if byte.is_ascii_digit() {
                        fd = fd
                            .saturating_mul(10)
                            .saturating_add(libc::c_int::from(byte - b'0'));
                    } else {
                        numeric = false;
                    }

                    index += 1;
                }

                if numeric && fd > 2 && fd != dir {
                    close_if_inheritable_socket(fd)?;
                }

                offset += usize::from((*entry).d_reclen);
            }
        }
    }

    unsafe fn close_if_inheritable_socket(fd: libc::c_int) -> std::io::Result<()> {
        let mut stat: libc::stat = std::mem::zeroed();

        if libc::fstat(fd, &mut stat) != 0 {
            let error = std::io::Error::last_os_error();

            return if error.raw_os_error() == Some(libc::EBADF) {
                Ok(())
            } else {
                Err(error)
            };
        }

        if stat.st_mode & libc::S_IFMT != libc::S_IFSOCK {
            return Ok(());
        }

        let flags = libc::fcntl(fd, libc::F_GETFD);

        if flags < 0 {
            return Err(std::io::Error::last_os_error());
        }

        if flags & libc::FD_CLOEXEC == 0 && libc::close(fd) != 0 {
            return Err(std::io::Error::last_os_error());
        }

        Ok(())
    }

    /// The kernel's Landlock ABI version, 0 when it has none.
    pub fn abi() -> i64 {
        const LANDLOCK_CREATE_RULESET_VERSION: libc::c_uint = 1;

        // SAFETY: the documented version query; no pointer is dereferenced.
        let version = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                std::ptr::null::<libc::c_void>(),
                0usize,
                LANDLOCK_CREATE_RULESET_VERSION,
            )
        };

        version.max(0)
    }

    fn ruleset(policy: &Policy) -> Result<OwnedFd, String> {
        // The newest ABI this code was written and tested against; older
        // kernels get the subset they support (best effort).
        let target = ABI::V5;
        let rules = landlock_rules(policy);
        let read: Vec<_> = rules
            .iter()
            .filter(|rule| !rule.writable)
            .map(|rule| &rule.path)
            .collect();
        let write: Vec<_> = rules
            .iter()
            .filter(|rule| rule.writable)
            .map(|rule| &rule.path)
            .collect();
        let created = Ruleset::default()
            .set_compatibility(CompatLevel::BestEffort)
            .handle_access(AccessFs::from_all(target))
            .and_then(|ruleset| ruleset.scope(Scope::from_all(ABI::V6)))
            .and_then(|ruleset| ruleset.create())
            .and_then(|ruleset| {
                ruleset.add_rules(path_beneath_rules(read, AccessFs::from_read(target)))
            })
            .and_then(|ruleset| {
                ruleset.add_rules(path_beneath_rules(write, AccessFs::from_all(target)))
            })
            .map_err(|error| format!("could not build the sandbox: {error}"))?;

        Option::<OwnedFd>::from(created)
            .ok_or_else(|| "this kernel does not support Landlock".to_owned())
    }

    /// Confines `command`'s child with Landlock and, when the policy has no
    /// network, a seccomp filter on network sockets. Either way the child first
    /// drops the sockets it inherited. Fails closed: if the child cannot
    /// restrict itself, it never execs and the spawn errors.
    pub fn confine(command: &mut Command, policy: &Policy) -> Result<Guard, String> {
        let ruleset = ruleset(policy)?;
        let fd = ruleset.as_raw_fd();
        let filter = match policy.network {
            NetworkTier::On => None,
            NetworkTier::Off if policy.network_gap.is_some() => None,
            NetworkTier::Off => Some(network_filter()?),
            // Never planned on Linux (`dependencies_support`); refused here too so no path can run it unfiltered.
            NetworkTier::Dependencies => return Err(DEPENDENCIES_UNSUPPORTED_LINUX.to_owned()),
        };

        // SAFETY: only async-signal-safe syscalls between fork and exec (the
        // filter is built here, in the parent); `fd` stays open in the parent
        // (the guard) until the spawn has returned.
        unsafe {
            command.pre_exec(move || {
                // Before Landlock: its rules need not allow /proc.
                close_inherited_sockets()?;

                if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }

                if libc::syscall(libc::SYS_landlock_restrict_self, fd, 0u32) != 0 {
                    return Err(std::io::Error::last_os_error());
                }

                match &filter {
                    Some(filter) => install_filter(filter),
                    None => Ok(()),
                }
            });
        }

        Ok(Guard {
            _ruleset: Some(ruleset),
        })
    }
}

#[cfg(target_os = "linux")]
pub use linux::confine;

#[cfg(all(target_os = "linux", test))]
pub use linux::{install_filter, network_filter};

/// The Linux verdict from its two prerequisites: Landlock, and the procfs
/// directory the child's socket sweep lists (without it every spawn would fail).
#[cfg(any(target_os = "linux", test))]
fn linux_support(abi: i64, procfs: bool) -> Support {
    if abi == 0 {
        Support::Unavailable(
            "this Linux kernel has no Landlock (needs 5.13+ with Landlock enabled)".into(),
        )
    } else if !procfs {
        Support::Unavailable(
            "the sandbox needs /proc/self/fd, and procfs is not available here".into(),
        )
    } else {
        Support::Available(format!("Landlock ABI {abi}"))
    }
}

/// Why there is no sandbox where there is none. Windows says so in its own words: only the first-party agent's tools have
/// one (`winconfine/`), and not on every machine. The phrase before the bracket is the one the desktop's diagnostics
/// recognise.
pub const NO_SANDBOX: &str = if cfg!(windows) {
    "there is no shell sandbox on this operating system (on Windows only Neore's own agent has one, and it is not available here)"
} else {
    "there is no shell sandbox on this operating system"
};

/// Whether `shell_run` can be sandboxed on this computer right now.
pub fn support() -> Support {
    #[cfg(target_os = "linux")]
    {
        linux_support(linux::abi(), std::fs::read_dir("/proc/self/fd").is_ok())
    }

    #[cfg(target_os = "macos")]
    {
        if Path::new(SANDBOX_EXEC).exists() {
            Support::Available("macOS sandbox-exec".into())
        } else {
            Support::Unavailable(format!("{SANDBOX_EXEC} is missing"))
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        Support::Unavailable(NO_SANDBOX.into())
    }
}

#[cfg(target_os = "macos")]
pub const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// Why a command without network cannot get its seccomp filter on this
/// architecture, which leaves it Landlock only.
#[cfg(target_os = "linux")]
fn network_gap(network: NetworkTier) -> Option<String> {
    match network {
        NetworkTier::Off => linux::network_filter().err(),
        NetworkTier::Dependencies | NetworkTier::On => None,
    }
}

#[cfg(not(target_os = "linux"))]
fn network_gap(_network: NetworkTier) -> Option<String> {
    None
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const DEPENDENCIES_UNSUPPORTED_LINUX: &str =
    "Linux cannot limit a program's network to chosen hosts (Landlock filters TCP by port only, \
     so the filter's port would be open to every host, and seccomp cannot read the destination)";

/// Whether the "common dependencies only" tier can be enforced on this computer: `Err` says why not.
pub fn dependencies_support() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        match support() {
            Support::Available(_) => Ok(()),
            Support::Unavailable(reason) => Err(reason),
        }
    }

    #[cfg(target_os = "linux")]
    {
        Err(DEPENDENCIES_UNSUPPORTED_LINUX.to_owned())
    }

    #[cfg(windows)]
    {
        Err("the Windows confinement has no filter for single hosts, so the network is either off or on".to_owned())
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        Err("there is no sandbox on this operating system".to_owned())
    }
}

/// What a sandboxed program is, for the words around a refusal and the prompt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Subject {
    Shell,
    Mcp,
}

impl Subject {
    fn plural(self) -> &'static str {
        match self {
            Subject::Shell => "shell commands",
            Subject::Mcp => "local MCP servers",
        }
    }

    /// Where the user changes the network tier.
    fn network_setting(self) -> &'static str {
        match self {
            Subject::Shell => "\"Network for shell commands\" in this computer's device settings",
            Subject::Mcp => "the server's network setting in this computer's device settings",
        }
    }
}

/// The name of the setting that makes a sandbox a requirement, as the person reads it.
const REQUIRE_SANDBOX_SETTING: &str = "Require sandbox for shell commands and local MCP servers";

/// Whether changing files may go ahead where `support` says whether there is a sandbox: it may where there is one, and where
/// the person turned the requirement off. (The first-party agent's file tools ask this on a platform with no sandbox, as its
/// command tool does through [`policy_for_call`]; the confinement of a file tool itself is the path check.)
pub fn require_for_files(support: &Support, allow_unsandboxed: bool) -> Result<(), String> {
    match support {
        Support::Available(_) => Ok(()),
        Support::Unavailable(_) if allow_unsandboxed => Ok(()),
        Support::Unavailable(reason) => Err(format!(
            "changing files is refused: {reason}, and \"{REQUIRE_SANDBOX_SETTING}\" is on. To let this agent change files and run commands without a sandbox, turn that setting off in this computer's device settings."
        )),
    }
}

/// Decides how a `shell_run` call runs: `Ok(Some)` sandboxed, `Ok(None)`
/// unsandboxed because the user allowed that, `Err` refused.
pub fn policy_for_call(
    support: &Support,
    allow_unsandboxed: bool,
    network: NetworkTier,
    roots: &[PathBuf],
    home: Option<&Path>,
) -> Result<Option<Policy>, String> {
    plan_call(
        Subject::Shell,
        support,
        allow_unsandboxed,
        network,
        (network_gap(network), dependencies_support()),
        roots,
        home,
    )
}

/// [`policy_for_call`] for a local MCP server: the same sandbox, the same refusal where there is none.
pub fn policy_for_mcp(
    support: &Support,
    allow_unsandboxed: bool,
    network: NetworkTier,
    roots: &[PathBuf],
    home: Option<&Path>,
) -> Result<Option<Policy>, String> {
    plan_call(
        Subject::Mcp,
        support,
        allow_unsandboxed,
        network,
        (network_gap(network), dependencies_support()),
        roots,
        home,
    )
}

/// `gaps` are what this computer cannot enforce, passed in so a test can pose a computer it is not:
/// why `Off` cannot be fully enforced, and whether `Dependencies` can.
fn plan_call(
    subject: Subject,
    support: &Support,
    allow_unsandboxed: bool,
    network: NetworkTier,
    (network_gap, dependencies): (Option<String>, Result<(), String>),
    roots: &[PathBuf],
    home: Option<&Path>,
) -> Result<Option<Policy>, String> {
    let what = subject.plural();
    let setting = REQUIRE_SANDBOX_SETTING;

    match support {
        Support::Available(_) => match (network_gap, dependencies) {
            (Some(reason), _) if !allow_unsandboxed => Err(format!(
                "{what} must run sandboxed, and {reason}. To run them anyway, turn off \"{setting}\" in this \
                 computer's device settings."
            )),
            // Refused, never downgraded: "dependencies only" must not quietly become "everything".
            (_, Err(reason)) if network == NetworkTier::Dependencies => Err(format!(
                "\"Common dependencies only\" is not available on this computer: {reason}. Choose Off or On in {}.",
                subject.network_setting()
            )),
            (network_gap, _) => Ok(Some(Policy {
                network,
                network_gap,
                ..Policy::for_roots(roots, home)
            })),
        },
        // No sandbox means no proxy: "dependencies only" is refused rather than run with the whole network.
        Support::Unavailable(reason) if allow_unsandboxed && network == NetworkTier::Dependencies => Err(format!(
            "\"Common dependencies only\" needs the sandbox, and {reason}. Choose Off or On in {}.",
            subject.network_setting()
        )),
        Support::Unavailable(_) if allow_unsandboxed => Ok(None),
        Support::Unavailable(reason) => Err(format!(
            "{what} must run sandboxed, and {reason}. To run them without a sandbox, \
             turn off \"{setting}\" in this computer's device settings."
        )),
    }
}

/// The refusal of a command that was planned for a sandbox and whose sandbox cannot be set up when it starts (Windows: the
/// confinement), where the person has not allowed commands without one.
pub(crate) fn confinement_refusal(reason: &str) -> String {
    format!(
        "this command must run sandboxed, and the sandbox could not be set up: {reason}. To run commands without a sandbox, turn off \"{REQUIRE_SANDBOX_SETTING}\" in this computer's device settings."
    )
}

/// What a command says first when it ran without the sandbox it was planned for, because the person turned the requirement off.
pub(crate) fn confinement_fallback_note(reason: &str) -> String {
    format!(
        "[This command ran WITHOUT a sandbox: the sandbox could not be set up ({reason}), and \"{REQUIRE_SANDBOX_SETTING}\" is off.]"
    )
}

/// What a sandboxed command can and cannot do, as the prompt says it. Each
/// platform states only what its mechanism enforces (see the module docs).
#[cfg(target_os = "macos")]
const SANDBOX_LIMITS: &str = "it can change files only in the shared folders, cannot see the rest of \
     your home folder, cannot run open, osascript or launchctl from their standard locations, and cannot send Apple \
     events. Other \
     programs can still run, it can READ files outside the shared folders, and local services \
     (Mach IPC) are not restricted.";

#[cfg(target_os = "linux")]
const SANDBOX_LIMITS: &str =
    "it can change files only in the shared folders and reads only system \
     and toolchain folders besides them. Local IPC (D-Bus, SSH and GPG agents, other sockets) is \
     NOT isolated.";

#[cfg(windows)]
const SANDBOX_LIMITS: &str =
    "it can change files only in the shared folders and its own private temp folder, cannot read your home \
     folder or anything else of yours outside the shared folders, and cannot open your other programs. The \
     system's own files stay readable. Files in the shared folders that have several names (hard links) or are \
     links to another place cannot be used by it. Local services that every sandboxed program may use (named \
     pipes and COM servers that allow app containers) are NOT isolated.";

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
const SANDBOX_LIMITS: &str =
    "it can change files only in the shared folders and reads only system \
     and toolchain folders besides them. Local IPC (D-Bus, SSH and GPG agents, other sockets) and \
     network access are NOT isolated.";

/// The network clause of the sandbox line. Empty where the mechanism does not
/// enforce it: [`SANDBOX_LIMITS`] already says so.
#[cfg(target_os = "macos")]
fn network_sentence(policy: &Policy, subject: Subject) -> String {
    match policy.network {
        NetworkTier::On => " Network access is allowed by this computer's device settings.".to_owned(),
        NetworkTier::Dependencies => DEPENDENCIES_SENTENCE.to_owned(),
        NetworkTier::Off => format!(
            " Network access is blocked. Allow \"Common dependencies only\" or everything in {} to change that.",
            subject.network_setting()
        ),
    }
}

#[cfg(target_os = "linux")]
fn network_sentence(policy: &Policy, subject: Subject) -> String {
    match policy.network {
        NetworkTier::On => " Network access is allowed by this computer's device settings.".to_owned(),
        // Unreachable from a planned policy (`dependencies_support` refuses it); worded in case one is described anyway.
        NetworkTier::Dependencies => DEPENDENCIES_SENTENCE.to_owned(),
        NetworkTier::Off => format!(
            " Network sockets are blocked; local Unix and netlink sockets are not. Allow everything in {} to change that.",
            subject.network_setting()
        ),
    }
}

#[cfg(windows)]
fn network_sentence(policy: &Policy, subject: Subject) -> String {
    match policy.network {
        NetworkTier::On => {
            " Network access is allowed by this computer's device settings.".to_owned()
        }
        // Unreachable from a planned policy (`dependencies_support` refuses it); worded in case one is described anyway.
        NetworkTier::Dependencies => DEPENDENCIES_SENTENCE.to_owned(),
        NetworkTier::Off => format!(
            " Network access is blocked. Allow everything in {} to change that.",
            subject.network_setting()
        ),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn network_sentence(_policy: &Policy, _subject: Subject) -> String {
    String::new()
}

/// The prompt's words for the "common dependencies only" tier.
#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", windows, test)),
    allow(dead_code)
)]
const DEPENDENCIES_SENTENCE: &str = " Network access is limited to common package registries and source hosts \
    (npm, PyPI, crates.io, Go modules, RubyGems, GitHub), over HTTPS only, through a local filter that checks \
    that each connection's TLS server name is the listed host it was opened for. The filter cannot read the \
    encrypted traffic: those hosts can still receive any data the program sends them, for example a push to a \
    repository or a package publish, and a host that also serves other sites could be asked for them. A program \
    that does not use HTTPS through the filter, or that hides the server name, has no network.";

/// What a caller's protected paths do not cover for a shell command, to put in its prompt: `None` when the macOS
/// profile enforces them, or when none were asked for. Elsewhere only the file tools refuse them (Landlock cannot
/// carve an exception out of a writable folder, and an unsandboxed command has no confinement at all).
pub fn protect_gap(policy: Option<&Policy>, requested: bool) -> Option<&'static str> {
    match policy {
        _ if !requested => None,
        None => Some(
            "Protected paths (git hooks and configuration, shell start-up files) are not enforced for this command: \
             it runs without a sandbox. Only edits through the file tools refuse them.",
        ),
        Some(_) if cfg!(target_os = "macos") => None,
        Some(_) => Some(
            "Protected paths (git hooks and configuration, shell start-up files) are not enforced for shell commands \
             on this operating system, whose sandbox cannot carve exceptions out of a writable folder. Only edits \
             through the file tools refuse them.",
        ),
    }
}

/// The line the approval prompt shows about a sandboxed shell command.
pub fn describe(support: &Support, policy: Option<&Policy>) -> String {
    describe_for(Subject::Shell, support, policy)
}

/// [`describe`] for either kind of program.
pub fn describe_for(subject: Subject, support: &Support, policy: Option<&Policy>) -> String {
    match (support, policy) {
        (Support::Available(mechanism), Some(policy)) => {
            let network = match &policy.network_gap {
                Some(reason) => format!(
                    " Network access is NOT blocked, although it is off in this computer's device settings: {reason}."
                ),
                None => network_sentence(policy, subject),
            };
            let private = match subject {
                Subject::Shell => "",
                Subject::Mcp => {
                    " Its package caches live in a private folder of its own, which it may also write."
                }
            };

            format!("Sandboxed ({mechanism}): {SANDBOX_LIMITS}{private}{network}")
        }
        (Support::Unavailable(reason), _) => {
            format!("NOT sandboxed ({reason}): it runs with your full access to this computer.")
        }
        (Support::Available(_), None) => {
            "NOT sandboxed: it runs with your full access to this computer.".to_owned()
        }
    }
}

/// A command for `program` and `args` confined by `policy`: `sandbox-exec` around it on macOS, Landlock (and the
/// network filter) in the child on Linux. The caller sets environment, directory and pipes. Fails where there is
/// no sandbox; a policy is never run unconfined.
pub fn sandboxed_command(
    policy: &Policy,
    program: &str,
    args: &[&str],
) -> Result<(Command, Guard), String> {
    #[cfg(target_os = "macos")]
    {
        let (profile, params) = seatbelt_profile(policy);
        let mut command = Command::new(SANDBOX_EXEC);

        command.arg("-p").arg(profile);

        for (name, value) in params {
            command.arg("-D").arg(format!("{name}={value}"));
        }

        command.arg(program).args(args);

        Ok((command, Guard::default()))
    }

    #[cfg(target_os = "linux")]
    {
        let mut command = Command::new(program);

        command.args(args);

        let guard = linux::confine(&mut command, policy)?;

        Ok((command, guard))
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (policy, program, args);

        Err(NO_SANDBOX.to_owned())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn changing_files_without_a_sandbox_is_refused_until_the_requirement_is_off() {
        let none = Support::Unavailable(NO_SANDBOX.into());
        let some = Support::Available("a sandbox".into());

        let refusal = require_for_files(&none, false).unwrap_err();

        assert!(
            refusal.contains(NO_SANDBOX) && refusal.contains(REQUIRE_SANDBOX_SETTING),
            "{refusal}"
        );
        assert!(require_for_files(&none, true).is_ok());
        assert!(require_for_files(&some, false).is_ok());
        assert!(require_for_files(&some, true).is_ok());
    }

    #[test]
    fn the_refusal_where_there_is_no_sandbox_names_windows_on_windows_and_keeps_the_phrase_the_desktop_reads(
    ) {
        // The desktop's diagnostics recognise this phrase; it must stay in the text.
        assert!(super::NO_SANDBOX.starts_with("there is no shell sandbox on this operating system"));
        assert_eq!(
            super::NO_SANDBOX.contains("on Windows only Neore's own agent has one"),
            cfg!(windows)
        );
    }

    use super::*;

    #[test]
    fn linux_without_procfs_is_unavailable() {
        match linux_support(5, false) {
            Support::Unavailable(reason) => assert!(reason.contains("/proc/self/fd")),
            other => panic!("expected Unavailable, got {other:?}"),
        }

        assert_eq!(
            linux_support(5, true),
            Support::Available("Landlock ABI 5".into())
        );
        assert!(matches!(linux_support(0, true), Support::Unavailable(_)));
    }

    fn policy() -> Policy {
        Policy {
            writable: vec![PathBuf::from("/home/me/project")],
            readable: vec![PathBuf::from("/usr"), PathBuf::from("/home/me/.rustup")],
            home: Some(PathBuf::from("/home/me")),
            network: NetworkTier::Off,
            proxy_port: None,
            network_gap: None,
            hide_processes: false,
            protect: None,
            own_git_config: false,
        }
    }

    #[test]
    fn the_policy_writes_only_the_roots_and_never_reads_the_whole_home() {
        let roots = vec![PathBuf::from("/home/me/project")];
        let policy = Policy::for_roots(&roots, Some(Path::new("/home/me")));

        assert_eq!(policy.writable, roots);
        assert!(!policy.readable.contains(&PathBuf::from("/home/me")));
        assert!(!policy.readable.contains(&PathBuf::from("/home/me/.cargo")));
        assert!(!policy.readable.contains(&PathBuf::from("/home/me/.ssh")));
        assert!(!policy.readable.contains(&PathBuf::from("/run")));
        assert!(policy
            .readable
            .contains(&PathBuf::from("/home/me/.cargo/bin")));
    }

    #[test]
    fn landlock_grants_writes_to_the_roots_and_devices_only() {
        let rules = landlock_rules(&policy());
        let writable: Vec<_> = rules
            .iter()
            .filter(|rule| rule.writable)
            .map(|rule| rule.path.clone())
            .collect();

        assert!(writable.contains(&PathBuf::from("/home/me/project")));
        assert!(writable.contains(&PathBuf::from("/dev/null")));
        assert!(!writable.contains(&PathBuf::from("/usr")));
        assert!(!writable
            .iter()
            .any(|path| path == Path::new("/home/me") || path == Path::new("/dev")));
        assert!(rules.contains(&LandlockRule {
            path: PathBuf::from("/usr"),
            writable: false,
        }));
        assert!(!rules.iter().any(|rule| rule.path == Path::new("/home/me")));
    }

    #[test]
    fn no_policy_grants_writes_to_terminals() {
        let rules = landlock_rules(&policy());
        let terminal = |path: &Path| {
            let text = path.to_string_lossy();
            text.starts_with("/dev/tty") || text.starts_with("/dev/pts")
        };

        assert!(!rules
            .iter()
            .any(|rule| rule.writable && terminal(&rule.path)));

        let (profile, _) = seatbelt_profile(&policy());
        assert!(!profile.contains("/dev/tty"));
        assert!(!profile.contains("/dev/pts"));
    }

    #[test]
    fn the_seatbelt_profile_passes_every_path_as_a_parameter() {
        let tricky = Policy {
            writable: vec![PathBuf::from("/tmp/a\") (allow default")],
            ..policy()
        };
        let (profile, params) = seatbelt_profile(&tricky);

        assert!(!profile.contains("/tmp/a"));
        assert!(!profile.contains("/home/me"));
        assert!(params.contains(&("WRITE_0".to_owned(), "/tmp/a\") (allow default".to_owned())));
        assert!(params.contains(&("HOME".to_owned(), "/home/me".to_owned())));
    }

    #[test]
    fn the_seatbelt_profile_denies_writes_and_home_reads_before_the_exceptions() {
        let (profile, params) = seatbelt_profile(&policy());
        let deny_write = profile.find("(deny file-write*)").unwrap();
        let allow_write = profile.find("(allow file-write*").unwrap();
        let deny_home = profile
            .find("(deny file-read* (subpath (param \"HOME\")))")
            .unwrap();
        let allow_read = profile.find("(allow file-read*\n").unwrap();

        assert!(profile.starts_with("(version 1)\n(allow default)\n"));
        assert!(deny_write < allow_write && allow_write < deny_home && deny_home < allow_read);
        assert!(profile[allow_write..deny_home].contains("(subpath (param \"WRITE_0\"))"));
        assert!(!profile[allow_write..deny_home].contains("READ_"));
        assert!(profile[allow_read..].contains("(subpath (param \"WRITE_0\"))"));
        assert!(profile[allow_read..].contains("(subpath (param \"READ_1\"))"));
        assert_eq!(params.len(), 4);
        assert_eq!(profile.matches('(').count(), profile.matches(')').count());
    }

    #[test]
    fn refuses_unsandboxed_unless_allowed() {
        let roots = vec![PathBuf::from("/srv/p")];
        let missing = Support::Unavailable("no Landlock".into());

        assert!(
            policy_for_call(&missing, false, NetworkTier::Off, &roots, None)
                .unwrap_err()
                .contains("no Landlock")
        );
        assert_eq!(
            policy_for_call(&missing, true, NetworkTier::Off, &roots, None),
            Ok(None)
        );
        assert_eq!(
            policy_for_call(
                &Support::Available("x".into()),
                false,
                NetworkTier::Off,
                &roots,
                None
            )
            .unwrap()
            .unwrap()
            .writable,
            roots
        );
    }

    #[test]
    fn network_is_blocked_unless_the_user_allows_it() {
        let roots = vec![PathBuf::from("/srv/p")];
        let available = Support::Available("x".into());
        let blocked = policy_for_call(&available, false, NetworkTier::Off, &roots, None)
            .unwrap()
            .unwrap();
        let allowed = policy_for_call(&available, false, NetworkTier::On, &roots, None)
            .unwrap()
            .unwrap();

        assert_eq!(blocked.network, NetworkTier::Off);
        assert_eq!(allowed.network, NetworkTier::On);
    }

    #[test]
    fn a_missing_network_filter_keeps_the_filesystem_sandbox_and_says_so() {
        let roots = vec![PathBuf::from("/srv/p")];
        let available = Support::Available("Landlock ABI 5".into());
        let gap = Some("no filter for riscv64".to_owned());
        let plan = |allow_unsandboxed, network, gap: Option<String>| {
            plan_call(
                Subject::Shell,
                &available,
                allow_unsandboxed,
                network,
                (gap, Ok(())),
                &roots,
                None,
            )
        };
        let policy = plan(true, NetworkTier::Off, gap.clone()).unwrap().unwrap();
        let note = describe(&available, Some(&policy));

        assert_eq!(policy.writable, roots);
        assert_eq!(policy.network, NetworkTier::Off);
        assert_eq!(policy.network_gap, gap);
        assert!(note.starts_with("Sandboxed (Landlock ABI 5)"));
        assert!(note.contains("Network access is NOT blocked"));
        assert!(note.contains("no filter for riscv64"));
        assert!(plan(false, NetworkTier::Off, gap)
            .unwrap_err()
            .contains("no filter for riscv64"));
        assert!(plan(false, NetworkTier::On, None).is_ok());
        assert_eq!(
            plan(false, NetworkTier::Off, None)
                .unwrap()
                .unwrap()
                .network_gap,
            None
        );
    }

    #[test]
    fn the_dependencies_tier_is_refused_where_it_cannot_be_enforced_never_downgraded() {
        let roots = vec![PathBuf::from("/srv/p")];
        let available = Support::Available("x".into());
        let plan = |subject, allow_unsandboxed, dependencies: Result<(), String>| {
            plan_call(
                subject,
                &available,
                allow_unsandboxed,
                NetworkTier::Dependencies,
                (None, dependencies),
                &roots,
                None,
            )
        };
        let no = || Err("no per-host filter here".to_owned());

        for allow_unsandboxed in [false, true] {
            let error = plan(Subject::Mcp, allow_unsandboxed, no()).unwrap_err();

            assert!(error.contains("no per-host filter here"));
            assert!(error.contains("Choose Off or On"));
            assert!(error.contains("the server's network setting"));
        }

        assert!(plan(Subject::Shell, false, no())
            .unwrap_err()
            .contains("Network for shell commands"));
        assert_eq!(
            plan(Subject::Mcp, false, Ok(())).unwrap().unwrap().network,
            NetworkTier::Dependencies
        );
        // The other tiers do not care whether the third is available.
        assert!(plan_call(
            Subject::Mcp,
            &available,
            false,
            NetworkTier::On,
            (None, no()),
            &roots,
            None
        )
        .is_ok());
    }

    #[test]
    fn the_refusal_for_a_missing_sandbox_names_the_subject_and_the_setting() {
        let roots = vec![PathBuf::from("/srv/p")];
        let missing = Support::Unavailable("no Landlock".into());
        let error = policy_for_mcp(&missing, false, NetworkTier::Off, &roots, None).unwrap_err();

        assert!(error.starts_with("local MCP servers must run sandboxed"));
        assert!(error.contains("no Landlock"));
        assert!(error.contains("Require sandbox for shell commands and local MCP servers"));
        // Without a sandbox there is no proxy, so "dependencies only" is refused even where unsandboxed runs are
        // allowed: it must never quietly become "everything".
        assert!(
            policy_for_mcp(&missing, true, NetworkTier::Dependencies, &roots, None)
                .unwrap_err()
                .contains("Common dependencies only")
        );
        assert!(
            policy_for_call(&missing, true, NetworkTier::Dependencies, &roots, None)
                .unwrap_err()
                .contains("Common dependencies only")
        );
        assert_eq!(
            policy_for_mcp(&missing, true, NetworkTier::Off, &roots, None),
            Ok(None)
        );
        assert!(
            policy_for_call(&missing, false, NetworkTier::Off, &roots, None)
                .unwrap_err()
                .starts_with("shell commands must run sandboxed")
        );
    }

    /// The profile of a default policy, pinned: the opt-in confinement options (`hide_processes`, `protect`) must
    /// leave it byte for byte as the chat-side tools have always had it. Built from explicit fields, not
    /// `for_roots`, which lists more read folders on Linux.
    #[test]
    fn the_seatbelt_profile_of_a_default_policy_is_pinned() {
        let (profile, params) = seatbelt_profile(&Policy {
            writable: vec![PathBuf::from("/r")],
            readable: vec![PathBuf::from("/usr"), PathBuf::from("/h/.cargo/bin")],
            home: Some(PathBuf::from("/h")),
            network: NetworkTier::Off,
            proxy_port: None,
            network_gap: None,
            hide_processes: false,
            protect: None,
            own_git_config: false,
        });

        assert_eq!(
            profile,
            "(version 1)\n(allow default)\n(deny file-write*)\n\
             (deny process-exec (literal \"/usr/bin/open\") (literal \"/usr/bin/osascript\") (literal \"/bin/launchctl\"))\n\
             (deny appleevent-send)\n\
             (deny mach-lookup (global-name \"com.apple.coreservices.launchservicesd\"))\n\
             (deny network*)\n\
             (allow file-write*\n    \
             (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/dtracehelper\")\n    \
             (regex #\"^/dev/fd/\")\n    \
             (subpath (param \"WRITE_0\")))\n\
             (deny file-read* (subpath (param \"HOME\")))\n\
             (allow file-read-metadata (subpath (param \"HOME\")))\n\
             (allow file-read*\n    \
             (subpath (param \"WRITE_0\"))\n    \
             (subpath (param \"READ_1\"))\n    \
             (subpath (param \"READ_2\")))\n"
        );
        assert_eq!(
            params,
            vec![
                ("WRITE_0".to_owned(), "/r".to_owned()),
                ("READ_1".to_owned(), "/usr".to_owned()),
                ("READ_2".to_owned(), "/h/.cargo/bin".to_owned()),
                ("HOME".to_owned(), "/h".to_owned()),
            ]
        );
    }

    /// Both options are opt-in: a policy built the way every existing caller builds it has neither.
    #[test]
    fn a_default_policy_hides_no_process_and_protects_no_path() {
        let policy = Policy::for_roots(&[PathBuf::from("/r")], None);

        assert!(!policy.hide_processes);
        assert_eq!(policy.protect, None);

        let (profile, _) = seatbelt_profile(&policy);

        assert!(!profile.contains("process-info"));
        assert!(!profile.contains("PROTECT"));
    }

    #[test]
    fn hiding_processes_adds_only_the_process_info_rules() {
        let plain = Policy::for_roots(&[PathBuf::from("/r")], None);
        let (before, _) = seatbelt_profile(&plain);
        let (after, _) = seatbelt_profile(&Policy {
            hide_processes: true,
            ..plain
        });

        assert!(after.contains(
            "(deny process-info*)\n(allow process-info* (target same-sandbox))\n(allow process-info-listpids)\n"
        ));
        assert_eq!(
            after.replace(
                "(deny process-info*)\n(allow process-info* (target same-sandbox))\n(allow process-info-listpids)\n",
                ""
            ),
            before
        );
    }

    fn protecting(roots: &[&str], files: &[&str]) -> Policy {
        Policy {
            protect: Some(Protect {
                files: files.iter().map(PathBuf::from).collect(),
                roots: roots.iter().map(PathBuf::from).collect(),
            }),
            ..Policy::for_roots(&roots.iter().map(PathBuf::from).collect::<Vec<_>>(), None)
        }
    }

    #[test]
    fn protect_makes_the_profile_deny_the_same_names_after_the_write_allowance() {
        let (profile, params) =
            seatbelt_profile(&protecting(&["/r"], &["/r/.agent/deep/settings.json"]));
        let allowance = profile.find("(allow file-write*").unwrap();
        let denial = profile.find("(deny file-write* (regex").unwrap();

        assert!(denial > allowance, "a later rule wins in SBPL");
        assert!(profile.contains("(literal (param \"PROTECT_FILE_0\"))"));
        // The folders a file could be swapped through, and a submodule's and a worktree's own folders.
        assert!(profile.contains("(literal (param \"PROTECT_DIR_0\"))"));
        assert!(profile.contains("(literal (param \"PROTECT_DIR_1\"))"));
        assert!(profile.contains("/[^/]+$\")"));
        assert!(params.contains(&("PROTECT_0".to_owned(), "/r".to_owned())));
        assert!(params.contains(&(
            "PROTECT_FILE_0".to_owned(),
            "/r/.agent/deep/settings.json".to_owned()
        )));
        assert!(params.contains(&("PROTECT_DIR_0".to_owned(), "/r/.agent/deep".to_owned())));
        assert!(params.contains(&("PROTECT_DIR_1".to_owned(), "/r/.agent".to_owned())));
        assert_eq!(profile.matches('(').count(), profile.matches(')').count());
        // A path is never spliced into the text.
        assert!(!profile.contains("/r/.agent"));

        // The profile is built from the very lists the predicate reads, so neither can name more than the other.
        for name in PROTECTED_GIT_ENTRIES.iter().chain(PROTECTED_RC_FILES) {
            assert!(profile.contains(&case_blind(name)), "{name}");
        }

        for shape in [
            "/(.*/)?[.][gG][iI][tT]/(",
            "/(.*/)?[.][gG][iI][tT]/[mM][oO][dD][uU][lL][eE][sS]/(.*/)?(",
            "/(.*/)?[.][gG][iI][tT]/[wW][oO][rR][kK][tT][rR][eE][eE][sS]/[^/]+/(",
            "/(.*/)?[.][gG][iI][tT]$",
        ] {
            assert!(profile.contains(shape), "{shape}");
        }
    }

    /// The profile protects the roots the policy names, not the private temp folder `shell.rs` adds to `writable`,
    /// and every root it names, nested ones included.
    #[test]
    fn protect_covers_exactly_the_roots_it_names() {
        let (profile, params) = seatbelt_profile(&Policy {
            writable: vec![PathBuf::from("/r"), PathBuf::from("/tmp/run")],
            protect: Some(Protect {
                roots: vec![PathBuf::from("/r"), PathBuf::from("/r/sub")],
                ..Protect::default()
            }),
            ..Policy::for_roots(&[], None)
        });

        assert!(params.contains(&("PROTECT_0".to_owned(), "/r".to_owned())));
        assert!(params.contains(&("PROTECT_1".to_owned(), "/r/sub".to_owned())));
        assert!(!params.iter().any(|(name, _)| name == "PROTECT_2"));
        assert!(profile.contains("WRITE_1"));
    }

    #[test]
    fn a_policy_that_names_no_root_protects_nothing_by_name() {
        let (profile, _) = seatbelt_profile(&Policy {
            protect: Some(Protect::default()),
            ..Policy::for_roots(&[PathBuf::from("/r")], None)
        });

        assert!(!profile.contains("PROTECT"));
    }

    #[test]
    fn a_gap_is_named_where_the_profile_does_not_enforce_protected_paths() {
        let policy = Policy::for_roots(&[PathBuf::from("/r")], None);

        assert_eq!(protect_gap(Some(&policy), false), None);
        assert_eq!(protect_gap(None, false), None);
        // No sandbox: nothing enforces them for a shell command.
        assert!(protect_gap(None, true)
            .unwrap()
            .contains("without a sandbox"));
        // With one, the macOS profile does and Landlock cannot.
        assert_eq!(
            protect_gap(Some(&policy), true).is_none(),
            cfg!(target_os = "macos")
        );
    }

    #[test]
    fn the_seatbelt_profile_denies_the_network_unless_allowed() {
        let (blocked, _) = seatbelt_profile(&policy());
        let (allowed, _) = seatbelt_profile(&Policy {
            network: NetworkTier::On,
            ..policy()
        });

        assert!(blocked.contains("(deny network*)"));
        assert!(!allowed.contains("network"));
        assert_eq!(blocked.matches('(').count(), blocked.matches(')').count());
    }

    #[test]
    fn the_dependencies_profile_allows_only_the_proxy_port_on_the_loopback() {
        let tier = |proxy_port| Policy {
            network: NetworkTier::Dependencies,
            proxy_port,
            ..policy()
        };
        let (profile, params) = seatbelt_profile(&tier(Some(4242)));
        let deny = profile.find("(deny network*)").unwrap();
        let allow = profile.find("(allow network-outbound").unwrap();

        assert!(deny < allow);
        assert!(
            profile.contains("(remote ip (string-append \"localhost:\" (param \"PROXY_PORT\")))")
        );
        assert!(params.contains(&("PROXY_PORT".to_owned(), "4242".to_owned())));
        // The port is a parameter, never spliced into the profile text.
        assert!(!profile.contains("4242"));
        assert_eq!(profile.matches('(').count(), profile.matches(')').count());

        // No proxy yet: as closed as Off.
        let (closed, params) = seatbelt_profile(&tier(None));
        let (off, _) = seatbelt_profile(&policy());

        assert_eq!(closed, off);
        assert!(!params.iter().any(|(name, _)| name == "PROXY_PORT"));
    }

    #[test]
    fn describes_the_sandbox_for_the_prompt() {
        let available = Support::Available("Landlock ABI 5".into());
        let missing = Support::Unavailable("no Landlock".into());

        assert!(describe(&available, Some(&policy())).starts_with("Sandboxed (Landlock ABI 5)"));
        #[cfg(not(target_os = "macos"))]
        assert!(describe(&available, Some(&policy())).contains("NOT isolated"));
        #[cfg(target_os = "macos")]
        assert!(describe(&available, Some(&policy()))
            .contains("cannot run open, osascript or launchctl from their standard locations"));
        #[cfg(target_os = "macos")]
        assert!(describe(&available, Some(&policy())).contains("Network access is blocked"));
        #[cfg(target_os = "linux")]
        assert!(describe(&available, Some(&policy()))
            .contains("Network sockets are blocked; local Unix and netlink sockets are not"));
        #[cfg(target_os = "linux")]
        assert!(!describe(&available, Some(&policy())).contains("network access are NOT"));
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        assert!(describe(
            &available,
            Some(&Policy {
                network: NetworkTier::On,
                ..policy()
            })
        )
        .contains("Network access is allowed"));
        #[cfg(target_os = "macos")]
        assert!(describe(
            &available,
            Some(&Policy {
                network: NetworkTier::Dependencies,
                ..policy()
            })
        )
        .contains("limited to common package registries and source hosts"));
        assert!(describe_for(Subject::Mcp, &available, Some(&policy())).contains("private folder"));
        assert!(describe(&missing, None).starts_with("NOT sandboxed (no Landlock)"));
    }

    #[test]
    fn the_dependencies_sentence_says_what_the_filter_checks_and_what_it_cannot() {
        for said in [
            "TLS server name",
            "HTTPS only",
            "can still receive any data",
            "hides the server name",
        ] {
            assert!(DEPENDENCIES_SENTENCE.contains(said), "{said}");
        }

        // It must not promise more than the filter does.
        assert!(!DEPENDENCIES_SENTENCE.contains("nothing else"));
    }

    /// What a forked child sees from `socket(2)` after `filter` (if any) is
    /// installed: bit 0 AF_INET failed with EPERM, bit 1 AF_INET6 failed with
    /// EPERM, bit 2 AF_UNIX succeeded, bit 3 AF_INET succeeded, bit 4 AF_PACKET
    /// failed with EPERM, bit 5 AF_VSOCK failed with EPERM. The child allocates
    /// nothing and only `_exit`s, so forking the test process is safe.
    #[cfg(target_os = "linux")]
    fn probe_sockets(filter: Option<&[libc::sock_filter]>) -> i32 {
        // SAFETY: the child makes only raw syscalls and exits without unwinding.
        unsafe {
            let pid = libc::fork();

            assert!(pid >= 0, "fork failed");

            if pid == 0 {
                if let Some(filter) = filter {
                    if install_filter(filter).is_err() {
                        libc::_exit(100);
                    }
                }

                let denied = |domain: libc::c_int| {
                    let fd = libc::socket(domain, libc::SOCK_STREAM, 0);

                    if fd >= 0 {
                        libc::close(fd);
                        return false;
                    }

                    *libc::__errno_location() == libc::EPERM
                };
                let opens = |domain: libc::c_int| {
                    let fd = libc::socket(domain, libc::SOCK_STREAM, 0);

                    if fd >= 0 {
                        libc::close(fd);
                    }

                    fd >= 0
                };
                let bits = i32::from(denied(libc::AF_INET))
                    | i32::from(denied(libc::AF_INET6)) << 1
                    | i32::from(opens(libc::AF_UNIX)) << 2
                    | i32::from(opens(libc::AF_INET)) << 3
                    | i32::from(denied(libc::AF_PACKET)) << 4
                    | i32::from(denied(libc::AF_VSOCK)) << 5;

                libc::_exit(bits);
            }

            let mut status = 0;

            assert_eq!(libc::waitpid(pid, &mut status, 0), pid);
            assert!(libc::WIFEXITED(status), "child ended abnormally: {status}");

            libc::WEXITSTATUS(status)
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_network_filter_refuses_ip_sockets_and_keeps_unix_sockets() {
        let Ok(filter) = network_filter() else {
            return;
        };

        assert_eq!(probe_sockets(Some(&filter)), 0b11_0111);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn without_the_filter_unix_sockets_open() {
        // IP sockets are not asserted here: a runner may already deny them to the
        // test process, and the filter test above is what pins the IP verdicts.
        let bits = probe_sockets(None);

        assert_eq!(bits & 0b0100, 0b0100, "control run: {bits:#06b}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_network_filter_ends_in_its_three_verdicts_and_jumps_stay_inside() {
        let Ok(filter) = network_filter() else {
            return;
        };
        let len = filter.len();

        assert_eq!(filter[len - 3].k, libc::SECCOMP_RET_ALLOW);
        assert_eq!(
            filter[len - 2].k,
            libc::SECCOMP_RET_ERRNO | libc::EPERM as u32
        );
        assert_eq!(filter[len - 1].k, libc::SECCOMP_RET_KILL_PROCESS);

        for (index, instruction) in filter[..len - 3].iter().enumerate() {
            assert!(index + 1 + usize::from(instruction.jt) < len);
            assert!(index + 1 + usize::from(instruction.jf) < len);
        }
    }
}
