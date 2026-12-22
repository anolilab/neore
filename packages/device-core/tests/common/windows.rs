//! What the Windows test files share: the tool-path fixtures, a PowerShell runner that says everything on failure, and a
//! view of other processes. Included by `#[path]` from `tests/agent_windows_*.rs`; each file uses part of it.
#![allow(dead_code)]
#![cfg(windows)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use device_core::agent::{Scrubber, Toolkit};
use device_core::shell::{self, Dialect, RunOptions, ShellOutput};
use device_core::test_dir::TestDir;
use device_core::winpath;
use std::process::Command;

use crate::toolkit::{folder, policy};

/// The tools of a policy that lets commands and writes run without a sandbox, which Windows does not have yet.
pub fn unsandboxed(root: &Path) -> Arc<Toolkit> {
    let mut policy = policy(root);

    policy.shell.allow_unsandboxed = true;

    Toolkit::new(policy.resolve(), Scrubber::default())
}

/// What the system says about another process, from the outside.
pub mod process {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};

    pub const TERMINATE: u32 = 0x0001;
    pub const QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    pub const SYNCHRONIZE: u32 = 0x0010_0000;

    /// Opens `pid` with `rights` and closes it again: `Err(last error)` when the system refuses.
    pub fn open(pid: u32, rights: u32) -> Result<(), u32> {
        // SAFETY: a plain call; the handle, when there is one, is closed at once.
        unsafe {
            let handle = OpenProcess(rights, 0, pid);

            if handle.is_null() {
                return Err(GetLastError());
            }

            CloseHandle(handle);
        }

        Ok(())
    }

    /// Whether the process is still running (it can be opened for waiting and has not ended).
    pub fn running(pid: u32) -> bool {
        // SAFETY: a plain call on a handle opened and closed here.
        unsafe {
            let handle = OpenProcess(SYNCHRONIZE, 0, pid);

            if handle.is_null() {
                return false;
            }

            let waited = WaitForSingleObject(handle, 0);

            CloseHandle(handle);

            waited != WAIT_OBJECT_0
        }
    }
}

/// The threads of another process, read and judged from the outside.
pub mod threads {
    use std::ptr;

    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, LocalFree, HANDLE};
    use windows_sys::Win32::Security::Authorization::ConvertSecurityDescriptorToStringSecurityDescriptorW;
    use windows_sys::Win32::Security::{
        GetKernelObjectSecurity, SetKernelObjectSecurity, DACL_SECURITY_INFORMATION,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };
    use windows_sys::Win32::System::Threading::OpenThread;

    pub const READ_CONTROL: u32 = 0x0002_0000;
    pub const WRITE_DAC: u32 = 0x0004_0000;
    /// `THREAD_GET_CONTEXT | THREAD_SET_CONTEXT | THREAD_SUSPEND_RESUME`: what reads or changes a thread's registers.
    pub const CONTEXT_AND_SUSPEND: u32 = 0x8 | 0x10 | 0x2;

    /// The ids of every thread `pid` has now.
    pub fn of(pid: u32) -> Vec<u32> {
        let mut found = Vec::new();

        // SAFETY: a snapshot taken, walked and closed here; the entry is a plain struct with its size set.
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);

            assert!(
                !snapshot.is_null() && snapshot as isize != -1,
                "no thread snapshot: {}",
                std::io::Error::last_os_error()
            );

            let mut entry: THREADENTRY32 = std::mem::zeroed();

            entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;

            let mut more = Thread32First(snapshot, &mut entry) != 0;

            while more {
                if entry.th32OwnerProcessID == pid {
                    found.push(entry.th32ThreadID);
                }

                more = Thread32Next(snapshot, &mut entry) != 0;
            }

            CloseHandle(snapshot);
        }

        found
    }

    /// Opens thread `id` with `rights` and closes it again: `Err(last error)` when the system refuses (87 when it has ended).
    pub fn open(id: u32, rights: u32) -> Result<(), u32> {
        // SAFETY: a plain call; the handle, when there is one, is closed at once.
        unsafe {
            let handle = OpenThread(rights, 0, id);

            if handle.is_null() {
                return Err(GetLastError());
            }

            CloseHandle(handle);
        }

        Ok(())
    }

    /// The discretionary part of thread `id`'s descriptor as SDDL text, or `None` when it has ended or cannot be read.
    pub fn descriptor(id: u32) -> Option<String> {
        // SAFETY: a handle opened and closed here, a buffer sized by the system's own answer, and a string it allocates and
        // that is freed with `LocalFree`.
        unsafe {
            let handle = OpenThread(READ_CONTROL, 0, id);

            if handle.is_null() {
                return None;
            }

            let mut needed = 0u32;

            GetKernelObjectSecurity(
                handle,
                DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                0,
                &mut needed,
            );

            let mut buffer = vec![0u8; needed as usize];
            let read = GetKernelObjectSecurity(
                handle,
                DACL_SECURITY_INFORMATION,
                buffer.as_mut_ptr() as _,
                needed,
                &mut needed,
            );

            CloseHandle(handle);

            if read == 0 {
                return None;
            }

            let mut text: *mut u16 = ptr::null_mut();

            if ConvertSecurityDescriptorToStringSecurityDescriptorW(
                buffer.as_ptr() as _,
                1,
                DACL_SECURITY_INFORMATION,
                &mut text,
                ptr::null_mut(),
            ) == 0
            {
                return None;
            }

            let mut length = 0;

            while *text.add(length) != 0 {
                length += 1;
            }

            let result = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));

            LocalFree(text as _);

            Some(result)
        }
    }

    /// Lets every account open thread `id` with any right (a throwaway control's).
    pub fn allow_everyone(id: u32, descriptor: *mut std::ffi::c_void) {
        // SAFETY: a handle opened and closed here and a descriptor the caller keeps alive.
        unsafe {
            let handle: HANDLE = OpenThread(WRITE_DAC, 0, id);

            if !handle.is_null() {
                SetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, descriptor);
                CloseHandle(handle);
            }
        }
    }
}

/// Waits up to 30 s for `pid` to be gone (a loaded machine is slow to end a tree).
pub fn gone(what: &str, pid: u32) {
    let until = Instant::now() + Duration::from_secs(30);

    while process::running(pid) {
        assert!(
            Instant::now() < until,
            "{what} (pid {pid}) is still running after 30 s"
        );

        std::thread::sleep(Duration::from_millis(50));
    }
}

/// A folder `proj` that is the approved one, with a file, a subfolder, a junction out of it, a junction that stays inside,
/// and a sibling folder `outside` with a secret. Returns `(dir, proj)`.
pub fn tree(name: &str) -> (TestDir, PathBuf) {
    let dir = folder(name);
    let proj = dir.join("proj");

    std::fs::create_dir_all(proj.join("sub")).unwrap();
    std::fs::create_dir_all(proj.join("Long Directory Name")).unwrap();
    std::fs::create_dir_all(dir.join("outside")).unwrap();
    std::fs::write(proj.join("a.txt"), "hello").unwrap();
    std::fs::write(proj.join("sub").join("b.txt"), "inner").unwrap();
    std::fs::write(proj.join("Long Directory Name").join("file.txt"), "long").unwrap();
    std::fs::write(dir.join("outside").join("secret.txt"), "OUTSIDE").unwrap();
    junction(&proj.join("out_jct"), &dir.join("outside"));
    junction(&proj.join("in_jct"), &proj.join("sub"));

    (dir, proj)
}

/// `link` as a junction to `target` (no privilege needed, unlike a symbolic link).
pub fn junction(link: &Path, target: &Path) {
    let made = Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(winpath::plain(link))
        .arg(winpath::plain(target))
        .output()
        .unwrap();

    assert!(
        made.status.success(),
        "mklink /J {} {} failed: {}{}",
        link.display(),
        target.display(),
        String::from_utf8_lossy(&made.stdout),
        String::from_utf8_lossy(&made.stderr)
    );
}

/// Whether a row that needs 8.3 short names is a failure where the volume has none (`NEORE_REQUIRE_SHORT_NAMES=1`, set by
/// the Windows CI step, as `NEORE_REQUIRE_SANDBOX` is): elsewhere that row is left out.
pub fn require_short_names() -> bool {
    std::env::var_os("NEORE_REQUIRE_SHORT_NAMES").is_some_and(|value| value == "1")
}

/// The 8.3 name of an existing path, when the volume makes one and it differs from the long name.
pub fn short_name(path: &Path) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

    let wide: Vec<u16> = winpath::plain(path)
        .as_os_str()
        .encode_wide()
        .chain([0])
        .collect();
    let mut buffer = vec![0u16; 1024];
    // SAFETY: a NUL-terminated string and a buffer whose length is passed with it.
    let length =
        unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) }
            as usize;

    if length == 0 || length >= buffer.len() {
        return None;
    }

    let short = PathBuf::from(OsString::from_wide(&buffer[..length]));

    (short != winpath::plain(path)).then_some(short)
}

pub const BOTH: [Dialect; 2] = [Dialect::PowerShell, Dialect::PowerShell51];

pub fn options<'a>(dialect: Dialect, timeout: Duration) -> RunOptions<'a> {
    RunOptions {
        timeout,
        cap: 64 * 1024,
        spawn: device_core::shell::SpawnSpec {
            sandbox: None,
            clear_env: true,
            dialect,
            require_job: true,
        },
        owner: None,
    }
}

/// Everything a failure of a PowerShell test needs to be read from the log: the program, its arguments (the encoded command
/// as the script it encodes), how it ended, and what it printed (standard output and standard error together).
pub fn why(dialect: Dialect, line: &str, done: &ShellOutput) -> String {
    let program = device_core::powershell::program(dialect == Dialect::PowerShell51);
    let mut arguments = device_core::powershell::arguments(line);
    let encoded = arguments.pop().unwrap_or_default();

    format!(
        "\n  dialect: {dialect:?}\n  shell: {program:?}\n  arguments: {arguments:?} and an -EncodedCommand of {} characters\n  script:\n{}\n  exit code: {:?}, timed out: {}, cut: {}\n  output: {:?}",
        encoded.len(),
        device_core::powershell::script(line),
        done.exit_code,
        done.timed_out,
        done.truncated,
        done.output
    )
}

/// Runs `line` in the temp folder and returns what it printed. A command that did not start, or ran out of its 120 s, is a
/// panic that says everything [`why`] does.
pub fn ps(dialect: Dialect, line: &str) -> ShellOutput {
    let started = Instant::now();
    let done = shell::run_with(
        line,
        &std::env::temp_dir(),
        &options(dialect, Duration::from_secs(120)),
    )
    .unwrap_or_else(|error| panic!("{dialect:?}: {line:?} could not run: {error}"));

    assert!(
        !done.timed_out,
        "the command ran out of its 120 s (took {:.1} s):{}",
        started.elapsed().as_secs_f32(),
        why(dialect, line, &done)
    );

    done
}

/// How long to wait for something a PowerShell is to do: 120 s, or ten times what a start of it was measured to take, up to
/// five minutes, so a slow runner cannot fail a test that is only waiting.
pub fn patience(measured: Duration) -> Duration {
    (measured * 10).clamp(Duration::from_secs(120), Duration::from_secs(300))
}

/// A command that starts a child of its own, writes the two process ids to `pids` (or, if it fails, `ERR` and why) and
/// waits for the child.
pub fn tree_command(pids: &Path) -> String {
    format!(
        "try {{ $ErrorActionPreference = 'Stop'; $p = Start-Process -FilePath ping -ArgumentList '-n','120','127.0.0.1' -PassThru -WindowStyle Hidden; Set-Content -Path '{file}' -Value \"$PID $($p.Id)\"; Wait-Process -Id $p.Id }} catch {{ Set-Content -Path '{file}' -Value ('ERR ' + $_.Exception.Message) }}",
        file = winpath::plain(pids).display()
    )
}

/// The two process ids a command wrote to `file` (its own and its child's), waiting up to `within` (see [`patience`]). When
/// they do not come, says what is in the file and the folder, and for which `what`.
pub fn pids_in(what: &str, file: &Path, within: Duration) -> Vec<u32> {
    let until = Instant::now() + within;

    loop {
        let text = std::fs::read_to_string(file).unwrap_or_default();

        assert!(
            !text.trim_start_matches('\u{feff}').starts_with("ERR"),
            "{what}: the command failed before it started its child: {text}"
        );

        let found: Vec<u32> = text
            .split_whitespace()
            .filter_map(|word| word.trim_start_matches('\u{feff}').parse().ok())
            .collect();

        if found.len() == 2 {
            return found;
        }

        assert!(
            Instant::now() < until,
            "{what}: no process ids in {} s; {} holds {text:?}; the folder holds {:?}",
            within.as_secs(),
            file.display(),
            std::fs::read_dir(file.parent().unwrap_or(file))
                .map(|entries| entries
                    .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
                    .collect::<Vec<_>>())
                .unwrap_or_default()
        );

        std::thread::sleep(Duration::from_millis(100));
    }
}
