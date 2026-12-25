//! What the agent does to its own process on Windows (the Windows half of [`super::harden`] and of "tool processes die with
//! the session"). Nothing here runs in a test process: only the binary's `main` calls it, through [`super::harden::harden`].
//!
//! **A job of its own.** Node has no Job Object API, so the agent assigns itself, as the first thing it does, to a new
//! Job Object with `KILL_ON_JOB_CLOSE` and **no breakaway** (nested jobs work on Windows 8 and later, so it makes no
//! difference whether the desktop's own job already holds it). The handle is never inherited and never closed: it lives
//! as long as the process, so when the agent ends however it ends (a stop, a kill, a crash of the desktop that closes
//! the agent's pipes) the system closes the handle and ends every process the agent or its tools started. A tool's own
//! per-run job (`shell.rs`) is nested inside this one.
//!
//! **A restrictive security descriptor.** The agent's process gets a DACL that lets the same user only terminate it, wait
//! for it and query its limited information (what `taskkill` and a debugger-free task manager need), and SYSTEM
//! everything. A same-user process, a tool the model started included, can therefore not open it with
//! `PROCESS_VM_READ`, `PROCESS_QUERY_INFORMATION` or `PROCESS_VM_WRITE`: it cannot read the agent's memory or its
//! environment block (reading another process's environment needs both of the first two). **The known limit:** an
//! elevated (administrator) process can still open the agent through `SeDebugPrivilege`, which bypasses every
//! descriptor, and so can a process running as SYSTEM and a kernel driver. That is not a bypass of the sandbox: the tool
//! confinement of the later Windows slice runs a tool without administrator rights, which is also why no test here shows
//! the descriptor from an elevated process (it would only show the limit). The owner of the process cannot rewrite the
//! descriptor either (`OWNER RIGHTS`, below). The key is also never in the environment block at all: it arrives on standard
//! input.
//!
//! **Threads.** The process descriptor covers the process object only: every thread has one of its own, and the default (the
//! token's) lets a same-user process find the agent's threads in a snapshot and open them for `THREAD_SET_CONTEXT` or
//! `THREAD_SUSPEND_RESUME` without any handle to the process, which is code running in the agent. So every thread gets a
//! descriptor too (`winsys::thread_descriptor_text`): the main thread and the ones the system made before `main` at start,
//! every thread the agent starts as its first act (`thread_hardening::this_thread`). The token's default descriptor is left
//! alone: it also covers the start event and the pipes a tool's PowerShell must open. **A second known limit:** the desktop
//! holds the handle `CreateProcess` returned, which has full access and is outside this process: a same-user process that
//! can duplicate that handle out of the desktop (the desktop is not hardened) gets full access to the agent. That cannot be
//! closed from here; the desktop's own `taskkill` and `child.kill()` depend on being able to end the agent.
//!
//! **Crashes.** `SetErrorMode` keeps the fault dialog and the file-open box away from a process nobody watches, and
//! `WerSetFlags` asks Windows error reporting to leave the heap out of a report. A dump an administrator has switched on
//! for every application (`LocalDumps` in the registry) is policy this process cannot override, and may hold its memory.

use crate::winsys::{own_sid_text, Descriptor, Job};
use windows_sys::Win32::Foundation::{HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::{SetKernelObjectSecurity, DACL_SECURITY_INFORMATION};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::Diagnostics::Debug::{
    SetErrorMode, SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SEM_NOOPENFILEERRORBOX,
};
use windows_sys::Win32::System::ErrorReporting::{
    WerSetFlags, WER_FAULT_REPORTING_FLAG_DISABLE_THREAD_SUSPENSION,
    WER_FAULT_REPORTING_FLAG_NOHEAP,
};
use windows_sys::Win32::System::Threading::GetCurrentProcess;

/// `PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`: all the same user may do to the agent.
pub const SAME_USER_RIGHTS: u32 = 0x0001 | 0x1000 | 0x0010_0000;

/// The security descriptor text for the agent's process: the user `sid` gets [`SAME_USER_RIGHTS`], SYSTEM everything, and
/// nobody else anything (`P` stops it inheriting more). The OWNER RIGHTS entry (`OW`) gives the owner read-control only: with
/// none, the owner of an object (the user, for an ordinary account) holds `WRITE_DAC` implicitly, and a same-user tool
/// could rewrite this descriptor and then read the agent's memory.
pub fn descriptor_text(sid: &str) -> String {
    format!("D:P(A;;0x{SAME_USER_RIGHTS:X};;;{sid})(A;;GA;;;SY)(A;;RC;;;OW)")
}

/// Makes `handle` one that a child process is not given. No handle, or an invalid one, is nothing to do.
fn stop_inheriting(handle: HANDLE) -> Result<(), String> {
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Ok(());
    }

    // SAFETY: a plain call on a handle this process holds; only its inherit flag is cleared.
    if unsafe {
        windows_sys::Win32::Foundation::SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0)
    } == 0
    {
        return Err(std::io::Error::last_os_error().to_string());
    }

    Ok(())
}

/// Keeps the three handles the desktop gave the agent (the ACP pipes) to itself. `CreateProcess` is called with
/// `bInheritHandles` set, so every inheritable handle of the agent would otherwise be in the handle table of every tool it
/// starts, whatever standard handles that tool is given: a tool could read the desktop's next frames from the input pipe, or
/// write frames of its own into the output pipe. A tool's own standard handles are set explicitly for it (null input, its
/// own pipes for output) and do not need these. Done at start, before any thread or child exists. (The
/// `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` that would name exactly what a child inherits is not reachable from the standard
/// library's `Command`.)
pub fn keep_standard_handles_to_itself() -> Result<(), String> {
    let mut failed = Vec::new();

    for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: a plain call; the result is a handle or a null or invalid value, which `stop_inheriting` knows.
        if let Err(reason) = stop_inheriting(unsafe { GetStdHandle(which) }) {
            failed.push(reason);
        }
    }

    if failed.is_empty() {
        Ok(())
    } else {
        Err(failed.join("; "))
    }
}

/// Puts this process in a kill-on-close job with no breakaway. The handle is deliberately never closed: it is closed by the
/// system when this process ends, which is what ends everything in the job.
pub fn join_own_job() -> Result<(), String> {
    let job = Job::new(false).map_err(|error| format!("could not create the job: {error}"))?;

    job.assign_current_process()
        .map_err(|error| format!("could not join its own job: {error}"))?;
    std::mem::forget(job);

    Ok(())
}

/// Replaces the DACL of this process with [`descriptor_text`] of the user it runs as.
pub fn restrict_own_process() -> Result<(), String> {
    let descriptor = Descriptor::from_sddl(&descriptor_text(&own_sid_text()?))?;

    // SAFETY: the pseudo handle of this process, which always grants `WRITE_DAC` to the process itself.
    let set = unsafe {
        SetKernelObjectSecurity(
            GetCurrentProcess(),
            DACL_SECURITY_INFORMATION,
            descriptor.as_ptr(),
        )
    };

    if set == 0 {
        return Err(format!(
            "could not restrict access to the process: {}",
            std::io::Error::last_os_error()
        ));
    }

    Ok(())
}

/// No fault dialog, no open-file box, and no heap in an error report.
pub fn quiet_crashes() -> Result<(), String> {
    // SAFETY: plain calls with flag arguments.
    unsafe {
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);

        if WerSetFlags(
            WER_FAULT_REPORTING_FLAG_NOHEAP | WER_FAULT_REPORTING_FLAG_DISABLE_THREAD_SUSPENSION,
        ) < 0
        {
            return Err("could not keep the heap out of an error report".into());
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ptr;

    use windows_sys::Win32::Foundation::CloseHandle;

    /// The access rights that read another process's memory or its environment block, or change it: a same-user process
    /// must be refused every one of them.
    const MEMORY_RIGHTS: u32 = 0x0010 /* VM_READ */ | 0x0020 /* VM_WRITE */ | 0x0008 /* VM_OPERATION */ | 0x0400 /* QUERY_INFORMATION */;

    #[test]
    fn the_descriptor_lets_the_user_only_end_it_and_wait_for_it() {
        let text = descriptor_text("S-1-5-21-1-2-3-1001");

        // Terminate, query limited information and synchronise: `0x101001`.
        assert_eq!(
            text,
            "D:P(A;;0x101001;;;S-1-5-21-1-2-3-1001)(A;;GA;;;SY)(A;;RC;;;OW)"
        );
        assert_eq!(
            SAME_USER_RIGHTS & MEMORY_RIGHTS,
            0,
            "the user's rights hold none that read memory"
        );
    }

    /// A handle that was inheritable stops being, and the one beside it is left as it was.
    #[test]
    fn a_standard_handle_the_agent_keeps_to_itself_is_no_longer_inheritable() {
        use windows_sys::Win32::Foundation::GetHandleInformation;
        use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
        use windows_sys::Win32::System::Pipes::CreatePipe;

        let attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: ptr::null_mut(),
            bInheritHandle: 1,
        };
        let (mut read, mut write): (HANDLE, HANDLE) = (ptr::null_mut(), ptr::null_mut());
        let inheritable = |handle: HANDLE| {
            let mut flags = 0u32;

            // SAFETY: a handle opened below and an out-parameter.
            assert!(unsafe { GetHandleInformation(handle, &mut flags) } != 0);

            flags & HANDLE_FLAG_INHERIT != 0
        };

        // SAFETY: two out-parameters and attributes that outlive the call; both handles are closed below.
        assert!(unsafe { CreatePipe(&mut read, &mut write, &attributes, 0) } != 0);
        assert!(
            inheritable(read) && inheritable(write),
            "the control: a pipe made inheritable is"
        );

        stop_inheriting(write).unwrap();

        assert!(!inheritable(write), "the handle can still be inherited");
        assert!(
            inheritable(read),
            "the other end of the pipe was changed too"
        );
        // Nothing to do for no handle, and nothing to fail on.
        assert!(stop_inheriting(ptr::null_mut()).is_ok());
        assert!(stop_inheriting(INVALID_HANDLE_VALUE).is_ok());

        // SAFETY: the two handles made above, closed once.
        unsafe {
            CloseHandle(read);
            CloseHandle(write);
        }
    }
}
