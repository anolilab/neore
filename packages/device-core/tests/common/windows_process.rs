//! What the Windows test files share that needs no agent: a view of other processes, a wait for one to end, a junction, and the
//! pids a command wrote. Included by `#[path]` from `tests/agent_windows_*.rs` (through `common/windows.rs`) and by
//! `tests/winconfine_windows/`, which builds without the `agent` feature.
#![allow(dead_code)]
#![cfg(windows)]

use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use device_core::winpath;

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

/// How long to wait for something a PowerShell is to do: 120 s, or ten times what a start of it was measured to take, up to
/// five minutes, so a slow runner cannot fail a test that is only waiting.
pub fn patience(measured: Duration) -> Duration {
    (measured * 10).clamp(Duration::from_secs(120), Duration::from_secs(300))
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
