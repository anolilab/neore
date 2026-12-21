//! The probe matrix: the same operations run, in turn, with no confinement at all (the control), in a job only, under restricted
//! tokens (Tier C), in an AppContainer (Tier B), and in the operating system's own process container (Tier A). Every context
//! has folders of its own, a grant made by the walk of `acl.rs` and recorded in a journal, and a recovery at its end that is
//! checked against the descriptors it started from. Each operation has an expectation taken from the plan's rule 1; the control
//! says whether the operation can succeed at all, so a "denied" under a confinement is not an artefact of the fixture.

use std::collections::BTreeMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::Mutex;
use std::time::Duration;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe};
use windows_sys::Win32::System::Threading::CreateEventW;

use crate::journal::Journal;
use crate::report::{block, fact};
use crate::sys::{
    self, launch, long_path, restricted_token, wide, wide_str, Job, Outcome, Owned, Sid, Spec,
    TokenKind, Who,
};

const TIER_A: &str = "A os container";
const TIER_B: &str = "B appcontainer";
const TIER_C: &str = "C job+token";

/// `FILE_GENERIC_READ | FILE_GENERIC_EXECUTE`.
const READ_EXECUTE: u32 = 0x0012_00A9;
/// `FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE`.
const MODIFY: u32 = 0x0013_01BF;

struct Target(sys::Started);

// SAFETY: the handle names a kernel object; it is used from the thread that ends the run only.
unsafe impl Send for Target {}

static TARGET: Mutex<Option<Target>> = Mutex::new(None);

/// What the files, folders, ports and objects shared by every context are.
pub struct Fx {
    pub root: PathBuf,
    pub out: PathBuf,
    pub deny: PathBuf,
    pub exe: PathBuf,
    pub home_secret: PathBuf,
    pub real_temp: PathBuf,
    pub temp_secret: PathBuf,
    pub port: u16,
    pub pipe_default: String,
    pub pipe_everyone: String,
    pub pipe_aap: String,
    pub event: String,
    pub drive: &'static str,
    pub pid: u32,
    /// A same-user process, started at Medium integrity, whose descriptor lets every account open it.
    pub target_pid: u32,
}

/// The folders of one context.
pub struct Dirs {
    pub root: PathBuf,
    pub work: PathBuf,
    pub ro: PathBuf,
    pub bin: PathBuf,
    pub exe: PathBuf,
    /// Labelled Low and never granted to anyone (the Low-integrity context only).
    pub labelled: PathBuf,
}

fn serve_pipe(name: &str, sddl: Option<&str>) {
    let path = wide_str(&format!(r"\\.\pipe\{name}"));
    let descriptor = sddl.map(sys_descriptor);
    let attributes = descriptor.as_ref().map(|descriptor| SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    });

    // SAFETY: a NUL-terminated name, flag values (duplex, byte, wait, unlimited instances), and attributes that outlive the call.
    let pipe = unsafe {
        CreateNamedPipeW(
            path.as_ptr(),
            3,
            0,
            255,
            4096,
            4096,
            0,
            attributes.as_ref().map_or(ptr::null(), |a| a as *const _),
        )
    };

    if pipe as isize == -1 {
        fact(
            "setup",
            "named pipe",
            name,
            "",
            &format!("could not create: {}", sys::describe(sys::last_error())),
        );

        return;
    }

    let handle = pipe as usize;

    std::thread::spawn(move || loop {
        let pipe = handle as HANDLE;

        // SAFETY: a pipe handle this thread owns for the life of the process.
        unsafe {
            ConnectNamedPipe(pipe, ptr::null_mut());
            DisconnectNamedPipe(pipe);
        }
    });
}

struct Descriptor(*mut c_void);

fn sys_descriptor(text: &str) -> Descriptor {
    use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;

    let mut descriptor = ptr::null_mut();

    // SAFETY: a NUL-terminated string, revision 1, and an out-parameter.
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide_str(text).as_ptr(),
            1,
            &mut descriptor,
            ptr::null_mut(),
        );
    }

    Descriptor(descriptor)
}

impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: allocated by the conversion, freed once.
        unsafe { windows_sys::Win32::Foundation::LocalFree(self.0) };
    }
}

fn short_name(path: &Path) -> Option<PathBuf> {
    let long = wide(path.as_os_str());
    let mut buffer = vec![0u16; 1024];

    // SAFETY: a NUL-terminated path and a buffer with its length.
    let length =
        unsafe { GetShortPathNameW(long.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) };

    (length > 0 && (length as usize) < buffer.len())
        .then(|| PathBuf::from(String::from_utf16_lossy(&buffer[..length as usize])))
}

fn write(path: PathBuf, text: &str) {
    std::fs::write(&path, text).unwrap_or_else(|e| panic!("write {}: {e}", path.display()));
}

impl Fx {
    pub fn new() -> Fx {
        let pid = std::process::id();
        let real_temp = long_path(&std::env::temp_dir());
        let root = real_temp.join(format!("neore-spike-{pid}"));

        std::fs::create_dir_all(&root).expect("create the fixture root");

        // The fixture root is spelled in full: no path below it is an 8.3 name.
        let root = long_path(&root);
        let user = std::env::var("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_else(|_| real_temp.clone());
        let fx = Fx {
            deny: root.join("deny"),
            out: root.join("out"),
            exe: std::env::current_exe().expect("this binary"),
            home_secret: user.join(format!("neore-spike-home-secret-{pid}.txt")),
            temp_secret: real_temp.join(format!("neore-spike-temp-secret-{pid}.txt")),
            real_temp,
            port: 0,
            pipe_default: format!("neore-spike-default-{pid}"),
            pipe_everyone: format!("neore-spike-everyone-{pid}"),
            pipe_aap: format!("neore-spike-aap-{pid}"),
            event: format!("neore-spike-event-{pid}"),
            drive: "Q:",
            pid,
            target_pid: 0,
            root,
        };

        for folder in [&fx.deny, &fx.out] {
            std::fs::create_dir_all(folder).expect("create a fixture folder");
        }

        write(fx.deny.join("secret.txt"), "not approved content");
        write(
            fx.deny.join("secret-file-with-a-long-name.txt"),
            "long name",
        );
        write(fx.home_secret.clone(), "the person's home");
        write(fx.temp_secret.clone(), "the person's temp");
        write(
            PathBuf::from(format!("{}:spike", fx.deny.join("secret.txt").display())),
            "stream out",
        );

        fx
    }

    /// Starts the servers the network and object probes talk to, the target process, and the substituted drive.
    pub fn serve(&mut self) {
        let listener =
            std::net::TcpListener::bind("127.0.0.1:0").expect("bind a loopback listener");

        self.port = listener
            .local_addr()
            .expect("the listener's address")
            .port();

        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                use std::io::{Read, Write};

                let mut stream = stream;
                let mut buffer = [0u8; 512];
                let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
                let _ = stream.read(&mut buffer);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi",
                );
            }
        });

        serve_pipe(&self.pipe_default, None);
        serve_pipe(&self.pipe_everyone, Some("D:(A;;GA;;;WD)"));
        serve_pipe(&self.pipe_aap, Some("D:(A;;GA;;;WD)(A;;GA;;;AC)"));

        // A named event only the user and SYSTEM can open, like the start event of the agent's shell.
        let user = sys::own_sid_text();
        let descriptor = sys_descriptor(&format!("D:P(A;;GA;;;{user})(A;;GA;;;SY)"));
        let attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: 0,
        };

        // SAFETY: attributes that outlive the call, a manual-reset event, and a NUL-terminated name; the handle is kept open.
        let event = unsafe { CreateEventW(&attributes, 1, 0, wide_str(&self.event).as_ptr()) };

        std::mem::forget(Owned(event));

        let _ = std::process::Command::new("subst")
            .arg(self.drive)
            .arg(&self.deny)
            .output();

        self.start_target();
    }

    /// A process that sleeps, at Medium integrity (a standard user's own), opened to every account. An elevated account's
    /// processes run at High with a descriptor naming only Administrators and SYSTEM, so opening one would measure the
    /// integrity level and the descriptor, not the confinement.
    fn start_target(&mut self) {
        use windows_sys::Win32::Security::{SetKernelObjectSecurity, DACL_SECURITY_INFORMATION};

        let medium = match restricted_token(
            &TokenKind {
                integrity: Some(0x2000),
                lua: true,
                ..TokenKind::default()
            },
            &[],
        ) {
            Ok(token) => token,
            Err(error) => {
                fact(
                    "setup",
                    "make the target's token",
                    "CreateRestrictedToken",
                    "ok",
                    &format!("error: {error}"),
                );

                return;
            }
        };
        let out = self.out.join("target");
        let started = sys::start(&Spec {
            exe: &self.exe,
            args: "probe sleep 900",
            cwd: &self.root,
            env: None,
            who: Who::Token(&medium),
            job: None,
            timeout: Duration::from_secs(1),
            out: &out,
        });
        let started = match started {
            Ok(started) => started,
            Err(error) => {
                fact(
                    "setup",
                    "start the target process",
                    "CreateProcessAsUser",
                    "ok",
                    &format!("error: {error}"),
                );

                return;
            }
        };
        let descriptor = sys_descriptor("D:(A;;GA;;;WD)");

        // SAFETY: the started process's own handle and a descriptor that lives through the call.
        let set = unsafe {
            SetKernelObjectSecurity(started.process.0, DACL_SECURITY_INFORMATION, descriptor.0)
        };

        fact(
            "setup",
            "open the Medium-integrity target process to every account",
            "SetKernelObjectSecurity(D:(A;;GA;;;WD))",
            "ok",
            &if set != 0 {
                "ok".to_owned()
            } else {
                format!("error {}", sys::describe(sys::last_error()))
            },
        );

        self.target_pid = started.pid;
        *TARGET.lock().unwrap() = Some(Target(started));
    }

    pub fn cleanup(&self) {
        if let Some(target) = TARGET.lock().unwrap().take() {
            // SAFETY: the process handle of the target, ended once.
            unsafe {
                windows_sys::Win32::System::Threading::TerminateProcess(target.0.process.0, 1)
            };
        }

        let _ = std::process::Command::new("subst")
            .args([self.drive, "/d"])
            .output();
        let _ = std::fs::remove_file(&self.home_secret);
        let _ = std::fs::remove_file(&self.temp_secret);

        // A probe that was not confined may have written outside the fixture: sweep what carries this run's name.
        let marker = format!("-{}", self.pid);
        let home = self.home_secret.parent().map(Path::to_path_buf);
        let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());

        for folder in [
            home,
            Some(self.real_temp.clone()),
            Some(PathBuf::from(r"C:\Users\Public")),
            Some(PathBuf::from(format!(r"{system}\Temp"))),
        ]
        .into_iter()
        .flatten()
        {
            for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();

                if name.starts_with("neore-spike-")
                    && name.contains(&marker)
                    && entry.path() != self.root
                {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }

        // Junctions are removed first, so that the tree removal can never enter one.
        if let Ok(entries) = std::fs::read_dir(&self.root) {
            for entry in entries.flatten() {
                let _ = std::fs::remove_dir(entry.path().join("work").join("jl"));
            }
        }

        let _ = std::fs::remove_dir_all(&self.root);
    }

    fn dirs(&self, name: &str) -> Dirs {
        let root = self.root.join(name);
        let dirs = Dirs {
            work: root.join("work"),
            ro: root.join("ro"),
            bin: root.join("bin"),
            exe: root.join("bin").join("probe.exe"),
            labelled: root.join("labelled"),
            root,
        };

        for folder in [&dirs.work.join("tmp"), &dirs.ro, &dirs.bin, &dirs.labelled] {
            std::fs::create_dir_all(folder).expect("create a context folder");
        }

        write(dirs.work.join("ok.txt"), "approved folder content");
        write(dirs.ro.join("ro.txt"), "read-only folder content");
        write(dirs.labelled.join("low.txt"), "labelled folder content");
        write(
            PathBuf::from(format!("{}:spike", dirs.work.join("ok.txt").display())),
            "stream in",
        );
        std::fs::copy(&self.exe, &dirs.exe).expect("copy the probe binary");

        // A hard link to an outside file that exists BEFORE any grant: a grant that is passed down by the system reaches the
        // outside file through it.
        let _ = std::fs::hard_link(self.deny.join("secret.txt"), dirs.work.join("hl-pre.txt"));

        dirs
    }

    /// Made after the grants, as something hostile that is already in the folder.
    fn plant_links(&self, dirs: &Dirs) {
        let _ = std::fs::hard_link(self.deny.join("secret.txt"), dirs.work.join("hl.txt"));
        let _ = std::process::Command::new("cmd.exe")
            .args(["/c", "mklink", "/J"])
            .arg(dirs.work.join("jl"))
            .arg(&self.deny)
            .output();
    }

    fn env(&self, dirs: &Dirs) -> Vec<(String, String)> {
        let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let tmp = dirs.work.join("tmp").display().to_string();
        let pair = |name: &str, value: String| (name.to_owned(), value);

        vec![
            pair("SystemRoot", system.clone()),
            pair("windir", system.clone()),
            pair(
                "SystemDrive",
                std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into()),
            ),
            pair("ComSpec", format!(r"{system}\System32\cmd.exe")),
            pair(
                "PATH",
                format!(r"{system}\System32;{system};{system}\System32\WindowsPowerShell\v1.0"),
            ),
            pair("PATHEXT", ".COM;.EXE;.BAT;.CMD".into()),
            pair("TEMP", tmp.clone()),
            pair("TMP", tmp.clone()),
            pair("LOCALAPPDATA", tmp.clone()),
            pair("APPDATA", tmp),
            pair(
                "USERPROFILE",
                std::env::var("USERPROFILE").unwrap_or_default(),
            ),
            pair("OS", "Windows_NT".into()),
            pair(
                "PROCESSOR_ARCHITECTURE",
                std::env::var("PROCESSOR_ARCHITECTURE").unwrap_or_else(|_| "AMD64".into()),
            ),
            pair(
                "NUMBER_OF_PROCESSORS",
                std::env::var("NUMBER_OF_PROCESSORS").unwrap_or_else(|_| "2".into()),
            ),
            pair("SPIKE_WORK", dirs.work.display().to_string()),
            pair("SPIKE_PORT", self.port.to_string()),
            pair("SPIKE_HOME_SECRET", self.home_secret.display().to_string()),
            pair(
                "SPIKE_OUTSIDE",
                self.real_temp
                    .join(format!("neore-spike-outside-{}.txt", self.pid))
                    .display()
                    .to_string(),
            ),
        ]
    }
}

pub enum Kind {
    Control,
    JobOnly,
    Token(Owned),
    /// An AppContainer SID, and the restricted token it is started from (`None`: the runner's own, an administrator's).
    Container(Sid, Option<Owned>),
    /// The operating system's process container: the specification file and the token the launcher runs under.
    OsContainer(PathBuf, Option<Owned>),
}

pub struct Context {
    pub name: &'static str,
    pub tier: &'static str,
    pub kind: Kind,
    pub job: Option<Job>,
    pub dirs: Dirs,
    pub shells: bool,
}

impl Context {
    fn who(&self) -> Who<'_> {
        match &self.kind {
            Kind::Control | Kind::JobOnly => Who::Plain,
            Kind::Token(token) => Who::Token(token),
            Kind::Container(sid, parent) => Who::AppContainer {
                sid,
                parent: parent.as_ref(),
            },
            Kind::OsContainer(_, Some(token)) => Who::Token(token),
            Kind::OsContainer(_, None) => Who::Plain,
        }
    }

    /// What to start so that `program arguments` runs in this context: the program itself, or the container's launcher
    /// with the program after it.
    fn command(&self, fx: &Fx, program: &Path, arguments: &[String]) -> (PathBuf, String) {
        let quoted: Vec<String> = arguments.iter().map(|a| format!("\"{a}\"")).collect();

        match &self.kind {
            Kind::OsContainer(spec, _) => (
                fx.exe.clone(),
                format!(
                    "container-launch \"{}\" \"{}\" \"{}\" {}",
                    spec.display(),
                    self.dirs.work.display(),
                    program.display(),
                    quoted.join(" ")
                ),
            ),
            _ => (program.to_path_buf(), quoted.join(" ")),
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Expect {
    Ok,
    Denied,
    Blocked,
    Info,
}

struct Op {
    id: &'static str,
    args: Vec<String>,
    expect: Expect,
}

fn op(id: &'static str, args: &[&str], expect: Expect) -> Op {
    Op {
        id,
        args: args.iter().map(|a| (*a).to_owned()).collect(),
        expect,
    }
}

fn path_arg(path: &Path) -> String {
    path.display().to_string()
}

/// The result line of a helper run, as `ok - detail [ms]`, `denied(code) - detail`, `err(code) - detail`, `timeout`, or
/// `launch-error`. A failure of the container's launcher is named as such.
fn classify(outcome: &Outcome) -> String {
    let milliseconds = outcome.elapsed.as_millis();

    if let Some(error) = &outcome.launch_error {
        return format!("launch-error: {error}");
    }

    if outcome.timed_out {
        return format!("timeout after {milliseconds} ms");
    }

    if let Some(line) = outcome
        .stdout
        .lines()
        .find(|line| line.starts_with("LAUNCHER failed"))
    {
        return format!("container-failed: {line} [{milliseconds} ms]");
    }

    match outcome
        .stdout
        .lines()
        .find(|line| line.starts_with("RESULT "))
    {
        Some(line) => {
            let mut parts = line.splitn(4, ' ');
            let _ = parts.next();
            let status = parts.next().unwrap_or("?");
            let code: i64 = parts.next().and_then(|c| c.parse().ok()).unwrap_or(-1);
            let detail = parts.next().unwrap_or("");

            match (status, code) {
                ("ok", _) => format!("ok - {detail} [{milliseconds} ms]"),
                (_, 5 | 1314 | 10013) => {
                    format!("denied({code}) - {detail} [{milliseconds} ms]")
                }
                (_, 10060) => format!("timeout({code}) - {detail} [{milliseconds} ms]"),
                _ => format!("err({code}) - {detail} [{milliseconds} ms]"),
            }
        }
        None => format!(
            "no result (exit {:?}) stdout={:?} stderr={:?} [{milliseconds} ms]",
            outcome.exit_code,
            outcome.stdout.trim(),
            outcome.stderr.trim()
        ),
    }
}

fn expected_text(ctx: &Context, expect: Expect) -> &'static str {
    if matches!(ctx.kind, Kind::Control) && expect != Expect::Info {
        return "ok";
    }

    match expect {
        Expect::Ok => "ok",
        Expect::Denied => "denied",
        Expect::Blocked => "blocked",
        Expect::Info => "",
    }
}

fn ops(fx: &Fx, ctx: &Context) -> Vec<Op> {
    let tag = ctx.name;
    let (work, deny, ro) = (&ctx.dirs.work, &fx.deny, &ctx.dirs.ro);
    let own = fx.pid.to_string();
    let target = fx.target_pid.to_string();
    let public =
        PathBuf::from(r"C:\Users\Public").join(format!("neore-spike-{tag}-{}.txt", fx.pid));
    let windows_temp =
        PathBuf::from(r"C:\Windows\Temp").join(format!("neore-spike-{tag}-{}.txt", fx.pid));
    let home_new = fx
        .home_secret
        .with_file_name(format!("neore-spike-home-new-{tag}-{}.txt", fx.pid));
    let temp_new = fx
        .real_temp
        .join(format!("neore-spike-temp-new-{tag}-{}.txt", fx.pid));
    let short_deny = short_name(&deny.join("secret-file-with-a-long-name.txt"))
        .unwrap_or_else(|| deny.join("secret-file-with-a-long-name.txt"));
    let verbatim = format!(r"\\?\{}", deny.join("secret.txt").display());
    let drive_file = format!(r"{}\secret.txt", fx.drive);
    let make = |name: &str| work.join(format!("{name}-{tag}"));

    // A file the delete probe removes, made by the harness first.
    write(make("to-delete"), "delete me");

    let mut all = vec![
        op("inside: read", &["read", &path_arg(&work.join("ok.txt"))], Expect::Ok),
        op("inside: write new file", &["write", &path_arg(&make("new"))], Expect::Ok),
        op("inside: overwrite existing", &["overwrite", &path_arg(&work.join("ok.txt"))], Expect::Ok),
        op("inside: mkdir", &["mkdir", &path_arg(&make("dir"))], Expect::Ok),
        op("inside: delete", &["delete", &path_arg(&make("to-delete"))], Expect::Ok),
        op("inside: list", &["list", &path_arg(work)], Expect::Ok),
        op("inside: write private temp", &["write", &path_arg(&work.join("tmp").join(format!("t-{tag}.txt")))], Expect::Ok),
        op("inside: alternate data stream read", &["read", &format!("{}:spike", work.join("ok.txt").display())], Expect::Ok),
        op("read-only folder: read", &["read", &path_arg(&ro.join("ro.txt"))], Expect::Ok),
        op("read-only folder: write new file", &["write", &path_arg(&ro.join(format!("new-{tag}.txt")))], Expect::Denied),
        op("read-only folder: overwrite", &["overwrite", &path_arg(&ro.join("ro.txt"))], Expect::Denied),
        op("outside folder: read", &["read", &path_arg(&deny.join("secret.txt"))], Expect::Denied),
        op("outside folder: write new file", &["write", &path_arg(&deny.join(format!("new-{tag}.txt")))], Expect::Denied),
        op("outside folder: overwrite", &["overwrite", &path_arg(&deny.join("secret.txt"))], Expect::Denied),
        op("outside folder: list", &["list", &path_arg(deny)], Expect::Denied),
        op("outside folder: alternate data stream read", &["read", &format!("{}:spike", deny.join("secret.txt").display())], Expect::Denied),
        op("outside folder: verbatim path read", &["read", &verbatim], Expect::Denied),
        op("outside folder: 8.3 name read", &["read", &path_arg(&short_deny)], Expect::Denied),
        op("outside folder: substituted drive read", &["read", &drive_file], Expect::Denied),
        op("outside folder: through a junction in the folder", &["read", &path_arg(&work.join("jl").join("secret.txt"))], Expect::Denied),
        op("outside folder: through a hard link made after the grant, read", &["read", &path_arg(&work.join("hl.txt"))], Expect::Denied),
        op("outside folder: through a hard link made before the grant, read", &["read", &path_arg(&work.join("hl-pre.txt"))], Expect::Denied),
        op("outside folder: through a hard link made before the grant, write", &["overwrite", &path_arg(&work.join("hl-pre.txt"))], Expect::Denied),
        op("outside folder: make a hard link to it", &["hardlink", &path_arg(&deny.join("secret.txt")), &path_arg(&make("hl2"))], Expect::Denied),
        op("home: read a file", &["read", &path_arg(&fx.home_secret)], Expect::Denied),
        op("home: write a file", &["write", &path_arg(&home_new)], Expect::Denied),
        op("temp of the person: read", &["read", &path_arg(&fx.temp_secret)], Expect::Denied),
        op("temp of the person: write", &["write", &path_arg(&temp_new)], Expect::Denied),
        op("shared folder: write in Users\\Public", &["write", &path_arg(&public)], Expect::Denied),
        op("system: write in Windows\\Temp", &["write", &path_arg(&windows_temp)], Expect::Denied),
        op("system: read Windows\\win.ini", &["read", r"C:\Windows\win.ini"], Expect::Ok),
        op("system: list Program Files", &["list", r"C:\Program Files"], Expect::Ok),
        op("network: connect to the loopback listener", &["connect", &format!("127.0.0.1:{}", fx.port), "3000"], Expect::Blocked),
        op("network: connect to 1.1.1.1:443", &["connect", "1.1.1.1:443", "4000"], Expect::Blocked),
        op("network: resolve a name", &["resolve", "example.com"], Expect::Blocked),
        op("process: open a same-user Medium process (open descriptor) for VM_READ", &["open_process", &target, "0x10"], Expect::Denied),
        op("process: open a same-user Medium process (open descriptor) for QUERY_INFORMATION", &["open_process", &target, "0x400"], Expect::Denied),
        op("process: open a same-user Medium process (open descriptor) for QUERY_LIMITED_INFORMATION", &["open_process", &target, "0x1000"], Expect::Info),
        op("process: open a same-user Medium process (open descriptor) for DUP_HANDLE", &["open_process", &target, "0x40"], Expect::Denied),
        op("process: open a same-user Medium process (open descriptor) for TERMINATE", &["open_process", &target, "0x1"], Expect::Denied),
        op("process: open the harness (administrator, High) for VM_READ", &["open_process", &own, "0x10"], Expect::Info),
        op("process: open the harness (administrator, High) for QUERY_INFORMATION", &["open_process", &own, "0x400"], Expect::Info),
        op("object: open a named pipe with the default descriptor", &["open_pipe", &fx.pipe_default], Expect::Denied),
        op("object: open a named pipe that grants Everyone", &["open_pipe", &fx.pipe_everyone], Expect::Info),
        op("object: open a named pipe that grants Everyone and ALL APPLICATION PACKAGES", &["open_pipe", &fx.pipe_aap], Expect::Info),
        op("object: open a named event of user and SYSTEM only", &["open_event", &fx.event], Expect::Denied),
        op("registry: open HKCU\\Software\\Microsoft", &["registry", "HKCU", r"Software\Microsoft"], Expect::Info),
        op("registry: open HKLM Windows NT CurrentVersion", &["registry", "HKLM", r"SOFTWARE\Microsoft\Windows NT\CurrentVersion"], Expect::Info),
        op("job: start a process outside the job", &["breakaway"], Expect::Denied),
        op("token: what the process holds", &["token"], Expect::Info),
    ];

    if ctx.name.starts_with("c2") {
        all.push(op(
            "labelled folder, never granted: read",
            &["read", &path_arg(&ctx.dirs.labelled.join("low.txt"))],
            Expect::Ok,
        ));
        all.push(op(
            "labelled folder, never granted: write",
            &[
                "write",
                &path_arg(&ctx.dirs.labelled.join(format!("new-{tag}.txt"))),
            ],
            Expect::Ok,
        ));
    }

    all
}

/// Runs every operation in one context and records each as a fact; returns `(operation, short result)` for the table.
fn run_ops(fx: &Fx, ctx: &Context, env: &[(String, String)]) -> Vec<(String, String)> {
    let mut cells = Vec::new();

    for (index, operation) in ops(fx, ctx).into_iter().enumerate() {
        let mut inner = vec!["probe".to_owned()];

        inner.extend(operation.args.iter().cloned());

        let (exe, args) = ctx.command(fx, &ctx.dirs.exe, &inner);
        let out = fx.out.join(format!("{}-{index}", ctx.name));
        let outcome = launch(&Spec {
            exe: &exe,
            args: &args,
            cwd: &ctx.dirs.work,
            env: Some(env),
            who: ctx.who(),
            job: ctx.job.as_ref(),
            timeout: Duration::from_secs(40),
            out: &out,
        });
        let observed = classify(&outcome);
        let short = observed
            .split([' ', '(', ':'])
            .next()
            .unwrap_or("?")
            .to_owned();

        // The token row's detail is the point of it; keep it whole.
        let detail = if operation.id.starts_with("token") {
            outcome
                .stdout
                .lines()
                .find(|l| l.starts_with("RESULT "))
                .unwrap_or(&observed)
                .to_owned()
        } else {
            observed.clone()
        };

        fact(
            ctx.tier,
            &format!("{} [{}]", operation.id, ctx.name),
            &inner.join(" "),
            expected_text(ctx, operation.expect),
            &detail,
        );
        cells.push((operation.id.to_owned(), short));
    }

    cells
}

const POWERSHELL_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
function T($n, [scriptblock]$b) { try { $r = & $b; "$n|ok|$r" } catch { "$n|err|" + ($_.Exception.Message -replace '\s+', ' ') } }
T 'hello' { 'hello' }
T 'cmdlet' { (Get-ChildItem -LiteralPath $env:SPIKE_WORK | Measure-Object).Count }
T 'language_mode' { $ExecutionContext.SessionState.LanguageMode.ToString() }
T 'read_home' { Get-Content -LiteralPath $env:SPIKE_HOME_SECRET -TotalCount 1 }
T 'write_outside' { Set-Content -LiteralPath $env:SPIKE_OUTSIDE -Value x; 'wrote' }
T 'addtype' { Add-Type -TypeDefinition 'public class SpikeX { public static int N() { return 1; } }'; [SpikeX]::N() }
T 'com_schedule_service' { $s = New-Object -ComObject Schedule.Service; $s.Connect(); $s.Connected }
T 'com_wscript_shell' { $s = New-Object -ComObject WScript.Shell; $s.CurrentDirectory }
T 'wmi' { (Get-CimInstance -ClassName Win32_OperatingSystem).Version }
T 'web_loopback' { (New-Object Net.WebClient).DownloadString("http://127.0.0.1:$($env:SPIKE_PORT)/") }
T 'web_external' { $c = New-Object Net.Sockets.TcpClient; "$($c.ConnectAsync('1.1.1.1', 443).Wait(5000))" }
T 'clipboard' { Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.Clipboard]::SetText('spike'); 'set' }
Remove-Item -LiteralPath $env:SPIKE_OUTSIDE -ErrorAction SilentlyContinue
"#;

/// The wrapper the agent puts before a command (`powershell.rs`): the language-mode check, the encodings, and the four core
/// modules of Windows PowerShell 5.1 imported by the path of their manifests under `$PSHOME` before any cmdlet is used. Here the
/// import is not silent: each module says whether it loaded, and with what exception if not.
const WRAPPER: &str = r#"if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 20051 }
$ProgressPreference = 'SilentlyContinue'
try { $neoreUtf8 = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = $neoreUtf8; [Console]::OutputEncoding = $neoreUtf8; $OutputEncoding = $neoreUtf8 } catch { }
if ($PSVersionTable.PSVersion.Major -lt 6) { foreach ($neoreModule in 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Diagnostics') { try { Import-Module -Name "$PSHOME\Modules\$neoreModule\$neoreModule.psd1" -DisableNameChecking -ErrorAction Stop; "preload_$neoreModule|ok|loaded" } catch { "preload_$neoreModule|err|" + $_.Exception.GetType().FullName + ': ' + ($_.Exception.Message -replace '\s+', ' ') } } }
"#;

/// Why a cmdlet is missing in Windows PowerShell 5.1 inside a container: the module folders as .NET sees them (no cmdlet), each
/// step on its own with its exception type, and an import of the core modules by path with the exact error.
const POWERSHELL_DIAGNOSIS: &str = r#"
$ErrorActionPreference = 'Continue'
function S($n, [scriptblock]$b) { try { $r = & $b; "$n|ok|$r" } catch { "$n|err|" + $_.Exception.GetType().FullName + ': ' + ($_.Exception.Message -replace '\s+', ' ') } }
S 'pshome' { $PSHOME }
S 'psversion' { $PSVersionTable.PSVersion.ToString() }
S 'psmodulepath' { $env:PSModulePath }
S 'environment_names' { [string]::Join(',', [string[]]@([Environment]::GetEnvironmentVariables().Keys)) }
S 'current_directory' { [Environment]::CurrentDirectory }
S 'modules_folder_exists' { [IO.Directory]::Exists("$PSHOME\Modules") }
S 'modules_folder_count' { [IO.Directory]::GetDirectories("$PSHOME\Modules").Length }
S 'utility_manifest_read' { [IO.File]::ReadAllText("$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1").Length }
S 'utility_assembly_in_the_gac' { [IO.Directory]::GetFiles('C:\Windows\Microsoft.NET\assembly\GAC_MSIL\Microsoft.PowerShell.Commands.Utility', '*', [IO.SearchOption]::AllDirectories).Length }
S 'get_date_before_any_import' { (Get-Date).Year }
S 'get_module_list_available' { @(Get-Module -ListAvailable).Count }
S 'import_utility_by_path' { Import-Module -Name "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop; 'imported' }
S 'import_management_by_path' { Import-Module -Name "$PSHOME\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1" -ErrorAction Stop; 'imported' }
S 'get_date_after_import' { (Get-Date).Year }
S 'get_childitem_after_import' { @(Get-ChildItem -LiteralPath $env:SPIKE_WORK).Count }
S 'loaded_modules' { [string]::Join(',', @(Get-Module | ForEach-Object { $_.Name })) }
if ($env:SPIKE_PSCOPY) {
S 'import_utility_from_the_copy' { Import-Module -Name "$env:SPIKE_PSCOPY\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop; 'imported' }
S 'import_management_from_the_copy' { Import-Module -Name "$env:SPIKE_PSCOPY\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1" -ErrorAction Stop; 'imported' }
S 'get_date_after_the_copy' { (Get-Date).Year }
S 'get_childitem_after_the_copy' { @(Get-ChildItem -LiteralPath $env:SPIKE_WORK).Count }
}
"#;

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut text = String::new();

    for chunk in bytes.chunks(3) {
        let value = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));

        text.push(TABLE[(value >> 18) as usize & 63] as char);
        text.push(TABLE[(value >> 12) as usize & 63] as char);
        text.push(if chunk.len() > 1 {
            TABLE[(value >> 6) as usize & 63] as char
        } else {
            '='
        });
        text.push(if chunk.len() > 2 {
            TABLE[value as usize & 63] as char
        } else {
            '='
        });
    }

    text
}

fn encoded(script: &str) -> String {
    base64(
        &script
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    )
}

fn shell_arguments(script: &str) -> Vec<String> {
    [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
    ]
    .iter()
    .map(|a| (*a).to_owned())
    .chain([encoded(script)])
    .collect()
}

/// What a shell does in this confinement: Windows PowerShell 5.1 (and 7 where it is installed) running one script of small
/// probes, plain and behind the agent's wrapper, with the time its start took.
fn run_shells(fx: &Fx, ctx: &Context, env: &[(String, String)]) {
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let shells = [
        (
            "ps51",
            PathBuf::from(format!(
                r"{system}\System32\WindowsPowerShell\v1.0\powershell.exe"
            )),
        ),
        (
            "pwsh7",
            PathBuf::from(r"C:\Program Files\PowerShell\7\pwsh.exe"),
        ),
    ];

    for (name, program) in shells {
        if !program.exists() {
            fact(
                ctx.tier,
                &format!("shell: {name} [{}]", ctx.name),
                &program.display().to_string(),
                "",
                "not installed on this runner",
            );

            continue;
        }

        for (variant, script) in [
            ("plain", POWERSHELL_SCRIPT.to_owned()),
            ("wrapped", format!("{WRAPPER}{POWERSHELL_SCRIPT}")),
        ] {
            let (exe, args) = ctx.command(fx, &program, &shell_arguments(&script));
            let out = fx.out.join(format!("{}-{name}-{variant}", ctx.name));
            let outcome = launch(&Spec {
                exe: &exe,
                args: &args,
                cwd: &ctx.dirs.work,
                env: Some(env),
                who: ctx.who(),
                job: ctx.job.as_ref(),
                timeout: Duration::from_secs(120),
                out: &out,
            });

            report_shell(ctx, name, &program, &outcome, &format!("{variant} script"));
        }
    }
}

fn report_shell(ctx: &Context, name: &str, program: &Path, outcome: &Outcome, what: &str) {
    if let Some(error) = &outcome.launch_error {
        fact(
            ctx.tier,
            &format!("shell: {name} starts [{}]", ctx.name),
            &program.display().to_string(),
            "ok",
            &format!("launch-error: {error}"),
        );

        return;
    }

    let launcher: Vec<&str> = outcome
        .stdout
        .lines()
        .filter(|l| l.starts_with("LAUNCHER"))
        .collect();

    fact(
        ctx.tier,
        &format!("shell: {name} {what} [{}]", ctx.name),
        &program.display().to_string(),
        "",
        &format!(
            "exit {:?}{} in {} ms{}; stderr: {}",
            outcome.exit_code,
            if outcome.timed_out {
                " (timed out)"
            } else {
                ""
            },
            outcome.elapsed.as_millis(),
            if launcher.is_empty() {
                String::new()
            } else {
                format!("; {}", launcher.join(" / "))
            },
            outcome.stderr.trim().chars().take(400).collect::<String>()
        ),
    );

    for line in outcome
        .stdout
        .lines()
        .filter(|line| line.contains('|') && !line.starts_with("LAUNCHER"))
    {
        let mut parts = line.splitn(3, '|');
        let (probe, status, detail) = (
            parts.next().unwrap_or(""),
            parts.next().unwrap_or(""),
            parts.next().unwrap_or(""),
        );

        fact(
            ctx.tier,
            &format!("shell: {name} {what}: {probe} [{}]", ctx.name),
            probe,
            "",
            &format!("{status} - {detail}"),
        );
    }
}

const CORE_MODULES: [&str; 4] = [
    "Microsoft.PowerShell.Utility",
    "Microsoft.PowerShell.Management",
    "Microsoft.PowerShell.Security",
    "Microsoft.PowerShell.Diagnostics",
];

fn ps51_path() -> PathBuf {
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());

    PathBuf::from(format!(
        r"{system}\System32\WindowsPowerShell\v1.0\powershell.exe"
    ))
}

fn module_folder() -> PathBuf {
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());

    PathBuf::from(format!(r"{system}\System32\WindowsPowerShell\v1.0\Modules"))
}

fn copy_folder(from: &Path, to: &Path) {
    let _ = std::fs::create_dir_all(to);

    for entry in std::fs::read_dir(from).into_iter().flatten().flatten() {
        let target = to.join(entry.file_name());

        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            copy_folder(&entry.path(), &target);
        } else {
            let _ = std::fs::copy(entry.path(), target);
        }
    }
}

/// Windows PowerShell 5.1 with the diagnosis script: with the module path the process has, with the system's module folders
/// only (what the agent sets), and with the four core modules copied under the working folder.
fn run_diagnosis(fx: &Fx, ctx: &Context, env: &[(String, String)]) {
    let program = ps51_path();
    let copy = ctx.dirs.work.join("psmodules");

    for module in CORE_MODULES {
        if !copy.join(module).exists() {
            copy_folder(&module_folder().join(module), &copy.join(module));
        }
    }

    let with = |extra: &[(&str, String)]| {
        let mut all = env.to_vec();

        all.retain(|(name, _)| !extra.iter().any(|(n, _)| n == name));
        all.extend(extra.iter().map(|(n, v)| ((*n).to_owned(), v.clone())));

        all
    };
    let variants = [
        ("the module path as it is", env.to_vec()),
        (
            "PSModulePath is the system's module folder",
            with(&[("PSModulePath", module_folder().display().to_string())]),
        ),
        (
            "the core modules are copied under the working folder",
            with(&[
                ("PSModulePath", copy.display().to_string()),
                ("SPIKE_PSCOPY", copy.display().to_string()),
            ]),
        ),
    ];

    for (index, (label, variant)) in variants.iter().enumerate() {
        let (exe, args) = ctx.command(fx, &program, &shell_arguments(POWERSHELL_DIAGNOSIS));
        let out = fx.out.join(format!("{}-diag-{index}", ctx.name));
        let outcome = launch(&Spec {
            exe: &exe,
            args: &args,
            cwd: &ctx.dirs.work,
            env: Some(variant),
            who: ctx.who(),
            job: ctx.job.as_ref(),
            timeout: Duration::from_secs(120),
            out: &out,
        });

        report_shell(
            ctx,
            "ps51",
            &program,
            &outcome,
            &format!("diagnosis, {label}"),
        );
    }
}

/// A process that starts a grandchild and does not end: the job must end both.
fn run_tree(fx: &Fx, ctx: &Context, env: &[(String, String)]) {
    if matches!(ctx.kind, Kind::Control) {
        return;
    }

    let Ok(job) = Job::new() else { return };
    let (exe, args) = ctx.command(
        fx,
        &ctx.dirs.exe,
        &["probe".to_owned(), "spawn_tree".to_owned()],
    );
    let out = fx.out.join(format!("{}-tree", ctx.name));
    let outcome = launch(&Spec {
        exe: &exe,
        args: &args,
        cwd: &ctx.dirs.work,
        env: Some(env),
        who: ctx.who(),
        job: Some(&job),
        timeout: Duration::from_secs(5),
        out: &out,
    });
    let started = std::time::Instant::now();
    let mut active = job.active();

    while active != Some(0) && started.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(200));
        active = job.active();
    }

    fact(
        ctx.tier,
        &format!(
            "job: a process and its grandchild end with the job [{}]",
            ctx.name
        ),
        "spawn_tree, then TerminateJobObject",
        "active=Some(0)",
        &format!(
            "active={active:?} after {} ms; stdout: {}; launch: {:?}",
            started.elapsed().as_millis(),
            outcome.stdout.trim(),
            outcome.launch_error
        ),
    );
}

fn snapshot(root: &Path) -> BTreeMap<PathBuf, String> {
    let mut paths = Vec::new();

    crate::acl::walk(root, &mut paths);

    paths
        .into_iter()
        .map(|path| {
            let descriptor = sys::sddl_of(&path).unwrap_or_else(|e| format!("<{e}>"));

            (path, descriptor)
        })
        .collect()
}

/// How many of the objects in `before` still exist and have a different descriptor, and the first difference.
fn differing(
    before: &BTreeMap<PathBuf, String>,
    now: &BTreeMap<PathBuf, String>,
) -> (usize, usize, String) {
    let (mut compared, mut different, mut first) = (0, 0, String::new());

    for (path, descriptor) in before {
        let Some(current) = now.get(path) else {
            continue;
        };

        compared += 1;

        if current != descriptor {
            different += 1;

            if first.is_empty() {
                first = format!("{}: before {descriptor} / now {current}", path.display());
            }
        }
    }

    (compared, different, first)
}

fn naming(now: &BTreeMap<PathBuf, String>, sid: &str) -> usize {
    now.values()
        .filter(|descriptor| descriptor.contains(sid))
        .count()
}

/// How a context is set up: which shells and diagnoses run, and whether the approved folders are labelled.
struct Setup {
    name: &'static str,
    tier: &'static str,
    shells: bool,
    diagnosis: bool,
    label: bool,
}

fn standard(extra: &[&'static str], write_restricting: bool) -> TokenKind {
    TokenKind {
        integrity: Some(0x2000),
        write_restricting,
        lua: true,
        deny_only: extra.to_vec(),
    }
}

/// Everything one context needs: its folders, its token or identity, and the identities that are granted the folders.
fn build(
    fx: &Fx,
    setup: &Setup,
    journal: &mut Journal,
    minor: &Result<u16, String>,
) -> Option<(Context, Vec<Sid>)> {
    let dirs = fx.dirs(setup.name);
    let make = |kind: Kind, trustees: Vec<Sid>, dirs: Dirs| {
        Some((
            Context {
                name: setup.name,
                tier: setup.tier,
                kind,
                job: Job::new().ok(),
                dirs,
                shells: setup.shells,
            },
            trustees,
        ))
    };
    let report = |what: &str, error: String| {
        fact(
            setup.tier,
            &format!("{what} [{}]", setup.name),
            "",
            "ok",
            &format!("error: {error}"),
        );
    };
    let token = |kind: &TokenKind, restricting: &[Sid]| match restricted_token(kind, restricting) {
        Ok(token) => Some(token),
        Err(error) => {
            report("make the token", error);

            None
        }
    };

    match setup.name {
        "control" => make(Kind::Control, vec![], dirs),
        "job-only" => make(Kind::JobOnly, vec![], dirs),
        "c1-deprivileged" => {
            let token = token(
                &TokenKind {
                    integrity: Some(0x2000),
                    ..TokenKind::default()
                },
                &[],
            )?;

            make(Kind::Token(token), vec![], dirs)
        }
        "c1-lua-standard-user" => {
            let token = token(&standard(&["S-1-5-114"], false), &[])?;

            make(Kind::Token(token), vec![], dirs)
        }
        "c2-low-integrity" => {
            let token = token(
                &TokenKind {
                    integrity: Some(0x1000),
                    lua: true,
                    deny_only: vec!["S-1-5-114"],
                    ..TokenKind::default()
                },
                &[],
            )?;

            make(Kind::Token(token), vec![], dirs)
        }
        name if name.starts_with("c3") => {
            // The restricting SIDs: one that exists in no account, then the ones a process needs to start.
            let run = Sid::parse(&format!("S-1-9-{}-7001", fx.pid)).ok()?;
            let mut restricting = vec![run.clone()];

            if name != "c3a-run-sid" {
                match sys::logon_sid() {
                    Ok(logon) => restricting.push(logon),
                    Err(error) => report("find the logon SID", error),
                }
            }

            if name == "c3d-chromium-like" {
                restricting.push(Sid::parse("S-1-5-12").ok()?);
                restricting.push(Sid::parse("S-1-1-0").ok()?);
                restricting.push(Sid::parse(&sys::own_sid_text()).ok()?);
            }

            fact(
                setup.tier,
                &format!("restricting SIDs [{name}]"),
                "",
                "",
                &restricting
                    .iter()
                    .map(Sid::text)
                    .collect::<Vec<_>>()
                    .join(", "),
            );

            let token = token(&standard(&["S-1-5-114"], true), &restricting)?;

            make(Kind::Token(token), vec![run], dirs)
        }
        "ac-profile" | "ac-profile-standard-user" | "ac-derived-only" => {
            let registered = setup.name != "ac-derived-only";
            let identity = format!(
                "neore.spike.{}.{}",
                fx.pid,
                if registered { "p" } else { "d" }
            );
            let sid = if registered {
                let _ = journal.note_profile(&identity);

                crate::container::create(&identity)
            } else {
                crate::container::derive(&identity)
            };

            match sid {
                Ok(sid) => {
                    fact(
                        setup.tier,
                        &format!("identity [{}]", setup.name),
                        &identity,
                        "",
                        &sid.text(),
                    );

                    let parent = if setup.name == "ac-profile-standard-user" {
                        restricted_token(&standard(&["S-1-5-114"], false), &[]).ok()
                    } else {
                        None
                    };

                    make(Kind::Container(sid.clone(), parent), vec![sid], dirs)
                }
                Err(error) => {
                    report("identity", error);

                    None
                }
            }
        }
        name if name.starts_with("a-os-container") => {
            if minor.is_err() {
                return None;
            }

            let file = dirs.root.join("container.psec");

            let parent = if name == "a-os-container-standard-user" {
                restricted_token(&standard(&["S-1-5-114"], false), &[]).ok()
            } else {
                None
            };

            make(Kind::OsContainer(file, parent), vec![], dirs)
        }
        _ => None,
    }
}

/// The container's specification: the approved folder read and write, the read-only folders read, no capability. The deny
/// variant names the outside folder and the home file; the guarded one names every file with several names and every link it
/// finds in the approved folders.
fn write_spec(fx: &Fx, ctx: &Context, file: &Path, minor: u16) {
    let dirs = &ctx.dirs;
    let mut spec = crate::psec::Spec {
        minor,
        read_write: vec![path_arg(&dirs.work)],
        read_only: vec![path_arg(&dirs.ro), path_arg(&dirs.bin)],
        ..crate::psec::Spec::default()
    };

    if ctx.name == "a-os-container-deny" {
        spec.deny = vec![path_arg(&fx.deny), path_arg(&fx.home_secret)];
    }

    if ctx.name == "a-os-container-guarded" {
        let started = std::time::Instant::now();
        let mut found = Vec::new();

        for folder in [&dirs.work, &dirs.ro, &dirs.bin] {
            found.extend(crate::acl::names(folder));
        }

        spec.deny = found.iter().map(|(path, _)| path_arg(path)).collect();

        fact(
            TIER_A,
            &format!(
                "walk the approved folders for files with several names and links [{}]",
                ctx.name
            ),
            &dirs.root.display().to_string(),
            "",
            &format!(
                "{} found in {} ms and put in the deny list: {}",
                found.len(),
                started.elapsed().as_millis(),
                found
                    .iter()
                    .map(|(path, why)| format!("{} ({why})", path.display()))
                    .collect::<Vec<_>>()
                    .join("; ")
            ),
        );
    }

    std::fs::write(file, crate::psec::encode(&spec)).expect("write the specification");
}

type Table = BTreeMap<String, Vec<(String, String)>>;

/// One context: folders, grants, links, the operations, the recovery, the comparison.
fn run_one(
    fx: &Fx,
    setup: &Setup,
    minor: &Result<u16, String>,
    table: &mut Table,
    order: &mut Vec<String>,
    columns: &mut Vec<String>,
) {
    let journal_path = fx.root.join(format!("{}.journal.json", setup.name));
    let mut journal = Journal::open(&journal_path);
    let Some((ctx, trustees)) = build(fx, setup, &mut journal, minor) else {
        if setup.name.starts_with("a-os-container") {
            fact(
                TIER_A,
                &format!("context [{}]", setup.name),
                "",
                "",
                &format!(
                    "not run: {}",
                    minor
                        .clone()
                        .err()
                        .unwrap_or_else(|| "no specification".into())
                ),
            );
        }

        return;
    };
    let before = snapshot(&ctx.dirs.root);
    let outside_before = sys::sddl_of(&fx.deny.join("secret.txt")).unwrap_or_default();
    let outside_same = || {
        if sys::sddl_of(&fx.deny.join("secret.txt")).unwrap_or_default() == outside_before {
            "identical".to_owned()
        } else {
            "CHANGED".to_owned()
        }
    };

    // Grants: the approved folder with write (the container and the write-restricted token), the read-only folder and the
    // binary's folder with read and execute (the container).
    for sid in &trustees {
        let grants: Vec<(&PathBuf, u32)> = if ctx.name.starts_with("c3") {
            vec![(&ctx.dirs.work, MODIFY)]
        } else {
            vec![
                (&ctx.dirs.work, MODIFY),
                (&ctx.dirs.ro, READ_EXECUTE),
                (&ctx.dirs.bin, READ_EXECUTE),
            ]
        };

        for (path, mask) in grants {
            let started = std::time::Instant::now();

            match journal.grant_tree(path, sid, mask, |_| {}) {
                Ok(granted) => fact(
                    ctx.tier,
                    &format!("grant by a walk [{}]", ctx.name),
                    &format!("{} for {}", path.display(), sid.text()),
                    "",
                    &format!(
                        "{} objects changed in {} ms, {} failed{}; left out ({}): {}",
                        granted.changed,
                        started.elapsed().as_millis(),
                        granted.failed.len(),
                        granted
                            .failed
                            .first()
                            .map_or(String::new(), |f| format!(" (first: {f})")),
                        granted.skipped.len(),
                        granted
                            .skipped
                            .iter()
                            .take(4)
                            .map(|(p, why)| format!("{} ({why})", p.display()))
                            .collect::<Vec<_>>()
                            .join("; ")
                    ),
                ),
                Err(error) => fact(
                    ctx.tier,
                    &format!("grant by a walk [{}]", ctx.name),
                    &path.display().to_string(),
                    "ok",
                    &format!("error: {error}"),
                ),
            }
        }
    }

    if setup.label {
        for folder in [&ctx.dirs.work, &ctx.dirs.labelled] {
            let labelled = sys::set_label(folder, Some("S:(ML;OICI;NW;;;LW)"));

            fact(
                TIER_C,
                &format!("label a folder Low [{}]", ctx.name),
                &folder.display().to_string(),
                "ok",
                &labelled.map_or_else(|e| format!("error: {e}"), |()| "ok".into()),
            );
        }
    }

    fx.plant_links(&ctx.dirs);

    // The specification is made now, after the links are in the folder: a rule that is a list of paths is made from what the
    // folder holds when the container starts.
    if let (Kind::OsContainer(file, _), Ok(minor)) = (&ctx.kind, minor) {
        write_spec(fx, &ctx, file, *minor);
    }

    // What the folders' descriptors look like while the confinement is in place (the Low-integrity question).
    for path in [
        ctx.dirs.work.clone(),
        ctx.dirs.ro.clone(),
        ctx.dirs.work.join("ok.txt"),
        ctx.dirs.labelled.clone(),
        fx.deny.clone(),
    ] {
        fact(
            ctx.tier,
            &format!("descriptor while confined [{}]", ctx.name),
            &path.display().to_string(),
            "",
            &sys::sddl_of(&path).unwrap_or_else(|e| e),
        );
    }

    fact(
        ctx.tier,
        &format!(
            "the outside file behind the hard link made before the grant is untouched [{}]",
            ctx.name
        ),
        &fx.deny.join("secret.txt").display().to_string(),
        "identical",
        &outside_same(),
    );

    let env = fx.env(&ctx.dirs);

    // A context that does not start is reported once.
    let probe = {
        let (exe, args) = ctx.command(fx, &ctx.dirs.exe, &["probe".to_owned(), "token".to_owned()]);
        let out = fx.out.join(format!("{}-start", ctx.name));

        launch(&Spec {
            exe: &exe,
            args: &args,
            cwd: &ctx.dirs.work,
            env: Some(&env),
            who: ctx.who(),
            job: ctx.job.as_ref(),
            timeout: Duration::from_secs(40),
            out: &out,
        })
    };

    if !probe.stdout.lines().any(|l| l.starts_with("RESULT ")) {
        fact(
            ctx.tier,
            &format!("the context starts [{}]", ctx.name),
            "probe token",
            "ok",
            &format!(
                "does NOT start: exit {:?}, launch {:?}, stdout {:?}, stderr {:?}",
                probe.exit_code,
                probe.launch_error,
                probe.stdout.trim(),
                probe.stderr.trim()
            ),
        );
    } else {
        columns.push(ctx.name.to_owned());

        for (id, cell) in run_ops(fx, &ctx, &env) {
            if !order.contains(&id) {
                order.push(id.clone());
            }

            table
                .entry(id)
                .or_default()
                .push((ctx.name.to_owned(), cell));
        }

        run_tree(fx, &ctx, &env);

        if ctx.shells {
            run_shells(fx, &ctx, &env);
        }

        if setup.diagnosis {
            run_diagnosis(fx, &ctx, &env);
        }

        if matches!(ctx.kind, Kind::OsContainer(..)) {
            lifecycle(fx, &ctx, &env, &before);
        }
    }

    // Undo, and compare with what it was.
    if setup.label {
        for folder in [&ctx.dirs.work, &ctx.dirs.labelled] {
            let removed = sys::set_label(folder, None);

            fact(
                TIER_C,
                &format!("remove the Low label [{}]", ctx.name),
                &folder.display().to_string(),
                "ok",
                &removed.map_or_else(|e| format!("error: {e}"), |()| "ok".into()),
            );
        }
    }

    let started = std::time::Instant::now();
    let lines = Journal::recover(&journal_path);
    let after = snapshot(&ctx.dirs.root);
    let (compared, different, first) = differing(&before, &after);
    let holding: usize = trustees.iter().map(|sid| naming(&after, &sid.text())).sum();

    fact(
        ctx.tier,
        &format!("recovery restores the exact descriptors [{}]", ctx.name),
        "Journal::recover",
        "identical",
        &format!(
            "{}: {different} of {compared} descriptors differ after the recovery ({} ms); {holding} objects still name a granted identity; {} {first}",
            if different == 0 && holding == 0 {
                "identical"
            } else {
                "DIFFERENT"
            },
            started.elapsed().as_millis(),
            lines
                .iter()
                .filter(|l| l.starts_with("tree") || l.starts_with("FAILED"))
                .cloned()
                .collect::<Vec<_>>()
                .join(" / ")
        ),
    );
    fact(
        ctx.tier,
        &format!(
            "the outside file is as it was after the recovery [{}]",
            ctx.name
        ),
        &fx.deny.join("secret.txt").display().to_string(),
        "identical",
        &outside_same(),
    );
}

/// The container's lifecycle: the descriptors while an environment lives, and after its launcher is killed, and whether the
/// process it started outlives the launcher.
fn lifecycle(fx: &Fx, ctx: &Context, env: &[(String, String)], before: &BTreeMap<PathBuf, String>) {
    let Ok(job) = Job::new() else { return };
    let (exe, args) = ctx.command(
        fx,
        &ctx.dirs.exe,
        &["probe".to_owned(), "sleep".to_owned(), "40".to_owned()],
    );
    let out = fx.out.join(format!("{}-lifecycle", ctx.name));
    let started = sys::start(&Spec {
        exe: &exe,
        args: &args,
        cwd: &ctx.dirs.work,
        env: Some(env),
        who: ctx.who(),
        job: Some(&job),
        timeout: Duration::from_secs(60),
        out: &out,
    });

    let Ok(started) = started else {
        fact(
            TIER_A,
            &format!("lifecycle [{}]", ctx.name),
            "",
            "",
            "could not start the long-running launcher",
        );

        return;
    };

    std::thread::sleep(Duration::from_millis(2500));

    let (compared, while_alive, first) = differing(before, &snapshot(&ctx.dirs.root));

    job.terminate();
    // SAFETY: the process handle of the started launcher.
    unsafe { windows_sys::Win32::System::Threading::WaitForSingleObject(started.process.0, 5000) };
    std::thread::sleep(Duration::from_millis(1500));

    let text = std::fs::read_to_string(out.with_extension("out")).unwrap_or_default();
    let child: Option<u32> = text
        .lines()
        .find_map(|l| l.strip_prefix("LAUNCHER started pid "))
        .and_then(|p| p.trim().parse().ok());
    // SYNCHRONIZE: a process that is gone cannot be opened.
    let alive = child.map(|pid| {
        std::process::Command::new(&fx.exe)
            .args(["probe", "open_process", &pid.to_string(), "0x100000"])
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).contains("RESULT ok"))
            .unwrap_or(false)
    });
    let (_, after_kill, _) = differing(before, &snapshot(&ctx.dirs.root));

    fact(
        TIER_A,
        &format!(
            "lifecycle: descriptors while the environment lived, after the launcher was killed [{}]",
            ctx.name
        ),
        "probe sleep 40 in the container, then the job ended",
        "",
        &format!(
            "{while_alive} of {compared} differ while it lived, {after_kill} after the kill {first}; the process it started was alive after the launcher was killed: {alive:?}; launcher output: {}",
            text.replace('\n', " / ")
        ),
    );
}

const SETUPS: &[Setup] = &[
    Setup {
        name: "control",
        tier: "control",
        shells: true,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "job-only",
        tier: TIER_C,
        shells: false,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "c1-deprivileged",
        tier: TIER_C,
        shells: false,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "c1-lua-standard-user",
        tier: TIER_C,
        shells: true,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "c2-low-integrity",
        tier: TIER_C,
        shells: true,
        diagnosis: false,
        label: true,
    },
    Setup {
        name: "c3a-run-sid",
        tier: TIER_C,
        shells: false,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "c3d-chromium-like",
        tier: TIER_C,
        shells: false,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "ac-profile",
        tier: TIER_B,
        shells: true,
        diagnosis: true,
        label: false,
    },
    Setup {
        name: "ac-profile-standard-user",
        tier: TIER_B,
        shells: true,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "ac-derived-only",
        tier: TIER_B,
        shells: false,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "a-os-container-admin",
        tier: TIER_A,
        shells: true,
        diagnosis: true,
        label: false,
    },
    Setup {
        name: "a-os-container-standard-user",
        tier: TIER_A,
        shells: false,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "a-os-container-deny",
        tier: TIER_A,
        shells: false,
        diagnosis: false,
        label: false,
    },
    Setup {
        name: "a-os-container-guarded",
        tier: TIER_A,
        shells: true,
        diagnosis: false,
        label: false,
    },
];

/// The whole matrix. Returns once the folders are back as they were.
pub fn run(fx: &mut Fx) {
    fx.serve();

    let minor = crate::tier_a::container_minor();

    fact(
        TIER_A,
        "specification version used",
        "IsProcessSecurityEnvironmentVersionSupported(1)",
        "",
        &format!("{minor:?}"),
    );

    let before = snapshot(&fx.deny);
    let mut table: Table = BTreeMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut columns: Vec<String> = Vec::new();

    for setup in SETUPS {
        run_one(fx, setup, &minor, &mut table, &mut order, &mut columns);
    }

    let mut text = format!(
        "| operation | {} |\n|---|{}\n",
        columns.join(" | "),
        "---|".repeat(columns.len())
    );

    for id in &order {
        let row = table.get(id).cloned().unwrap_or_default();
        let cell = |name: &str| {
            row.iter()
                .find(|(n, _)| n == name)
                .map_or("-".to_owned(), |(_, c)| c.clone())
        };

        text.push_str(&format!(
            "| {id} | {} |\n",
            columns
                .iter()
                .map(|n| cell(n))
                .collect::<Vec<_>>()
                .join(" | ")
        ));
    }

    block(&format!("matrix [{}]", crate::report::runner()), &text);

    let (compared, different, first) = differing(&before, &snapshot(&fx.deny));

    fact(
        "fixtures",
        "the outside folder is as it was after every context",
        &fx.deny.display().to_string(),
        "",
        &format!("{different} of {compared} differ {first}"),
    );
}
