//! The Windows kernel objects that the shell runs and the agent's own process hardening share: the user's SID, a security
//! descriptor made from text, a Job Object, and the named event a PowerShell run signals when it is up. Windows only; no
//! feature of the crate is needed.

use std::io;
use std::os::windows::ffi::OsStrExt;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use windows_sys::Win32::Foundation::{
    CloseHandle, LocalFree, ERROR_ALREADY_EXISTS, HANDLE, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    ConvertStringSidToSidW,
};
use windows_sys::Win32::Security::Cryptography::{
    BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
};
use windows_sys::Win32::Security::{
    CopySid, GetLengthSid, GetTokenInformation, SetKernelObjectSecurity, TokenElevation, TokenUser,
    DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES, TOKEN_ELEVATION,
    TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_JOB_MEMORY,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, GetCurrentProcessId, GetCurrentThread, OpenProcessToken,
    OpenThread, WaitForSingleObject,
};

/// `text` as the NUL-terminated UTF-16 the system's calls take.
pub(crate) fn wide_str(text: &str) -> Vec<u16> {
    wide_os(std::ffi::OsStr::new(text))
}

/// A path or name as NUL-terminated UTF-16 (lone surrogates kept).
pub(crate) fn wide_os(text: &std::ffi::OsStr) -> Vec<u16> {
    text.encode_wide().chain([0]).collect()
}

/// The text of a NUL-terminated UTF-16 string the system returned.
pub(crate) fn wide_ptr_to_string(text: *const u16) -> String {
    // SAFETY: a NUL-terminated UTF-16 string from the system.
    unsafe {
        let mut end = 0;

        while *text.add(end) != 0 {
            end += 1;
        }

        String::from_utf16_lossy(std::slice::from_raw_parts(text, end))
    }
}

/// The last Win32 error of this thread.
pub(crate) fn last_error() -> u32 {
    // SAFETY: a plain call.
    unsafe { windows_sys::Win32::Foundation::GetLastError() }
}

/// What the system says for an error code, on one line.
pub(crate) fn describe(code: u32) -> String {
    let text = io::Error::from_raw_os_error(code as i32).to_string();

    format!("{code} ({})", text.replace(['\r', '\n'], " ").trim())
}

/// An owned kernel handle, closed when dropped.
pub(crate) struct Owned(pub HANDLE);

impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: a handle this value owns, closed once.
            unsafe { CloseHandle(self.0) };
        }
    }
}

/// A SID kept in its own bytes, so it needs no particular free function.
#[derive(Clone)]
pub(crate) struct Sid(Vec<u8>);

impl Sid {
    pub fn parse(text: &str) -> Result<Sid, String> {
        let mut raw: PSID = ptr::null_mut();

        // SAFETY: a NUL-terminated string and an out-parameter freed below.
        if unsafe { ConvertStringSidToSidW(wide_str(text).as_ptr(), &mut raw) } == 0 {
            return Err(format!("not a SID: {}", describe(last_error())));
        }

        let sid = Sid::copy_of(raw);

        // SAFETY: allocated by the conversion above, freed once.
        unsafe { LocalFree(raw) };

        Ok(sid)
    }

    /// Copies a SID the system owns.
    pub(crate) fn copy_of(raw: PSID) -> Sid {
        // SAFETY: `raw` is a valid SID; the copy has the length the system reports for it.
        unsafe {
            let length = GetLengthSid(raw) as usize;
            let mut bytes = vec![0u8; length];

            CopySid(length as u32, bytes.as_mut_ptr().cast(), raw);

            Sid(bytes)
        }
    }

    pub fn as_ptr(&self) -> PSID {
        self.0.as_ptr() as PSID
    }

    pub fn text(&self) -> String {
        let mut text: *mut u16 = ptr::null_mut();

        // SAFETY: a valid SID and an out-parameter freed below.
        if unsafe { ConvertSidToStringSidW(self.as_ptr(), &mut text) } == 0 {
            return String::new();
        }

        let converted = wide_ptr_to_string(text);

        // SAFETY: allocated by the conversion, freed once.
        unsafe { LocalFree(text.cast()) };

        converted
    }
}

/// This process's own token, opened for reading.
fn own_token() -> io::Result<Owned> {
    let mut token: HANDLE = ptr::null_mut();

    // SAFETY: the pseudo handle of this process, and an out-parameter for the token.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }

    Ok(Owned(token))
}

/// Whether this process runs with an elevated token (an administrator who answered the prompt, or an account that is never asked).
pub fn is_elevated() -> bool {
    let Ok(token) = own_token() else {
        return false;
    };
    // SAFETY: a zeroed `TOKEN_ELEVATION` the call fills, with its size.
    let mut elevation: TOKEN_ELEVATION = unsafe { std::mem::zeroed() };
    let mut length = 0u32;

    // SAFETY: an open token, and a buffer of the size it is told.
    let read = unsafe {
        GetTokenInformation(
            token.0,
            TokenElevation,
            ptr::addr_of_mut!(elevation).cast(),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut length,
        )
    };

    read != 0 && elevation.TokenIsElevated != 0
}

/// The text form (`S-1-5-21-…`) of the user this process runs as.
pub fn own_sid_text() -> Result<String, String> {
    let token =
        own_token().map_err(|error| format!("could not open the process token: {error}"))?;
    let mut length = 0u32;

    // SAFETY: the first call only asks how much room `TOKEN_USER` needs.
    unsafe { GetTokenInformation(token.0, TokenUser, ptr::null_mut(), 0, &mut length) };

    if length == 0 {
        return Err("the token holds no user".to_owned());
    }

    // 8-byte aligned, as `TOKEN_USER` is.
    let mut buffer = vec![0u64; (length as usize).div_ceil(8)];

    // SAFETY: the buffer is `length` bytes long at least and aligned for `TOKEN_USER`.
    if unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            length,
            &mut length,
        )
    } == 0
    {
        return Err(format!(
            "could not read the token's user: {}",
            io::Error::last_os_error()
        ));
    }

    // SAFETY: `GetTokenInformation` filled a `TOKEN_USER` at the start of the buffer.
    let sid = unsafe { (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    let mut text: *mut u16 = ptr::null_mut();

    // SAFETY: `sid` is a valid SID inside `buffer`; the string is allocated by the system and freed below.
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return Err(format!(
            "could not write the user's SID: {}",
            io::Error::last_os_error()
        ));
    }

    let converted = wide_ptr_to_string(text);

    // SAFETY: allocated by `ConvertSidToStringSidW`, freed once.
    unsafe { LocalFree(text.cast()) };

    Ok(converted)
}

/// A security descriptor made from SDDL text, freed when dropped.
pub struct Descriptor(PSECURITY_DESCRIPTOR);

impl Descriptor {
    pub fn from_sddl(text: &str) -> Result<Descriptor, String> {
        let text = wide_str(text);
        let mut descriptor = ptr::null_mut();

        // SAFETY: a NUL-terminated string, revision 1 (`SDDL_REVISION_1`), an out-parameter for the descriptor.
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                text.as_ptr(),
                1,
                &mut descriptor,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(format!(
                "could not build the security descriptor: {}",
                io::Error::last_os_error()
            ));
        }

        Ok(Descriptor(descriptor))
    }

    pub fn as_ptr(&self) -> PSECURITY_DESCRIPTOR {
        self.0
    }
}

impl Drop for Descriptor {
    fn drop(&mut self) {
        // SAFETY: allocated by the conversion above, freed once.
        unsafe { LocalFree(self.0) };
    }
}

/// A Job Object that ends every process in it when its last handle closes (`KILL_ON_JOB_CLOSE`), with no breakaway.
pub struct Job(HANDLE);

impl Job {
    /// A job that kills on close and, for a tool's run, also ends a process that dies of an unhandled exception without a
    /// dialog and caps the job's memory at 4 GiB (`capped`).
    pub fn new(capped: bool) -> io::Result<Job> {
        // SAFETY: plain Win32 calls; no security attributes, so the handle is not inheritable.
        unsafe {
            let handle = CreateJobObjectW(ptr::null(), ptr::null());

            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }

            let job = Job(handle);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();

            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            if capped {
                limits.BasicLimitInformation.LimitFlags |=
                    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION | JOB_OBJECT_LIMIT_JOB_MEMORY;
                limits.JobMemoryLimit = 4 << 30;
            }

            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                ptr::addr_of!(limits).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }

            Ok(job)
        }
    }

    /// Puts the process behind `process` in the job.
    pub fn assign(&self, process: HANDLE) -> io::Result<()> {
        // SAFETY: the job handle is open while `self` lives; `process` is the caller's live handle.
        if unsafe { AssignProcessToJobObject(self.0, process) } == 0 {
            return Err(io::Error::last_os_error());
        }

        Ok(())
    }

    /// Puts this process in the job.
    pub fn assign_current_process(&self) -> io::Result<()> {
        // SAFETY: the pseudo handle of this process is always valid.
        self.assign(unsafe { GetCurrentProcess() })
    }

    /// Ends every process in the job now, and anything they start from here on.
    pub fn terminate(&self) {
        // SAFETY: the job handle is open while `self` lives.
        unsafe { TerminateJobObject(self.0, 1) };
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: the handle came from CreateJobObjectW and is closed once.
        unsafe { CloseHandle(self.0) };
    }
}

// SAFETY: the handle names a kernel object, not memory of the thread that made it. `TerminateJobObject`, `AssignProcessToJobObject`
// and `CloseHandle` on a job handle may be called from any thread, and a run's job is shared (by `Arc`) between the thread
// that waits on the run and the thread that cancels it; the handle is closed once, by the last owner.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

/// Fills `bytes` from the system's random number generator.
pub(crate) fn fill_random(bytes: &mut [u8]) -> std::io::Result<()> {
    // SAFETY: a buffer of the length given and the system's preferred generator (no algorithm handle).
    let status = unsafe {
        BCryptGenRandom(
            ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };

    if status == 0 {
        Ok(())
    } else {
        Err(std::io::Error::other(format!("{status:#X}")))
    }
}

/// A named, manual-reset event that only the user and SYSTEM can open, with a name nobody can guess. A PowerShell run signals
/// it when its shell is up and about to run the command (the wrapper of [`crate::powershell::script`] finds the name in an
/// environment variable): the command's timeout is counted from the signal.
pub struct StartEvent(HANDLE);

impl StartEvent {
    /// A new event and its name. Fails when the name is already taken (someone else made it first, or this is not the first
    /// object of that name), and when the system's random numbers or the descriptor are not there.
    pub fn new() -> Result<(StartEvent, String), String> {
        let mut random = [0u8; 16];

        fill_random(&mut random)
            .map_err(|error| format!("no random number for the start event ({error})"))?;

        let name = format!(
            "Local\\neore-shell-{}",
            random
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        );
        let descriptor =
            Descriptor::from_sddl(&format!("D:P(A;;GA;;;{})(A;;GA;;;SY)", own_sid_text()?))?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.as_ptr(),
            bInheritHandle: 0,
        };
        let wide_name = wide_str(&name);

        // SAFETY: a NUL-terminated name, attributes that outlive the call, a manual-reset event that starts not signalled.
        let handle = unsafe { CreateEventW(&attributes, 1, 0, wide_name.as_ptr()) };
        // `CreateEventW` sets this to ERROR_ALREADY_EXISTS when it hands back an event that was there before.
        let error = io::Error::last_os_error();
        let existed = error.raw_os_error() == Some(ERROR_ALREADY_EXISTS as i32);

        if handle.is_null() {
            return Err(format!("could not create the start event: {error}"));
        }

        let event = StartEvent(handle);

        if existed {
            return Err("the start event's name was already taken".into());
        }

        Ok((event, name))
    }

    pub fn is_set(&self) -> bool {
        // SAFETY: the handle came from CreateEventW and is open while `self` lives.
        unsafe { WaitForSingleObject(self.0, 0) == WAIT_OBJECT_0 }
    }
}

impl Drop for StartEvent {
    fn drop(&mut self) {
        // SAFETY: the handle came from CreateEventW and is closed once.
        unsafe { CloseHandle(self.0) };
    }
}

// SAFETY: the handle names a kernel object, not memory of the thread that made it; it is waited on by one run at a time.
unsafe impl Send for StartEvent {}

/// What a same-user process may do with one of the agent's threads: wait for it and read its limited information
/// (`SYNCHRONIZE | THREAD_QUERY_LIMITED_INFORMATION`), and nothing that reads or changes its registers, suspends it or
/// duplicates it. SYSTEM everything; the owner read-control only, so it cannot rewrite the descriptor.
pub const SAME_USER_THREAD_RIGHTS: u32 = 0x0010_0000 | 0x0800;

/// The descriptor text for an agent thread of the user `sid`.
pub fn thread_descriptor_text(sid: &str) -> String {
    format!("D:P(A;;0x{SAME_USER_THREAD_RIGHTS:X};;;{sid})(A;;GA;;;SY)(A;;RC;;;OW)")
}

/// Whether the threads of this process are hardened at all: false in a test process, which must stay inspectable, and true
/// only once `neore-host agent`'s `main` has called [`enable_thread_hardening`].
static THREADS_HARDENED: AtomicBool = AtomicBool::new(false);

fn thread_descriptor() -> Option<Descriptor> {
    static TEXT: OnceLock<Option<String>> = OnceLock::new();

    TEXT.get_or_init(|| own_sid_text().ok().map(|sid| thread_descriptor_text(&sid)))
        .as_deref()
        .and_then(|text| Descriptor::from_sddl(text).ok())
}

/// Turns the hardening of threads on, for this process, and hardens every thread it has now (its own and the ones the
/// system made before `main`).
pub fn enable_thread_hardening() {
    THREADS_HARDENED.store(true, Ordering::SeqCst);
    harden_current_thread();
    harden_all_threads();
}

/// Gives the calling thread the descriptor of [`thread_descriptor_text`], when hardening is on. Every thread the agent starts
/// calls this first thing.
pub fn harden_this_thread() {
    if THREADS_HARDENED.load(Ordering::SeqCst) {
        harden_current_thread();
    }
}

fn harden_current_thread() {
    if let Some(descriptor) = thread_descriptor() {
        // SAFETY: the pseudo handle of this thread, which always grants `WRITE_DAC` to the thread itself.
        unsafe {
            SetKernelObjectSecurity(
                GetCurrentThread(),
                DACL_SECURITY_INFORMATION,
                descriptor.as_ptr(),
            );
        }
    }
}

/// Hardens every thread this process has: the ones the system made on its own (the loader's workers) cannot call
/// [`harden_this_thread`]. A thread whose descriptor is already ours refuses `WRITE_DAC` to its own process: that one is done.
/// A thread that ends between the snapshot and the open is gone. Nothing here fails the agent.
pub fn harden_all_threads() {
    const WRITE_DAC: u32 = 0x0004_0000;

    if !THREADS_HARDENED.load(Ordering::SeqCst) {
        return;
    }

    let Some(descriptor) = thread_descriptor() else {
        return;
    };

    // SAFETY: plain calls: a snapshot of the threads, each opened, changed and closed here.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);

        if snapshot.is_null() || snapshot as isize == -1 {
            return;
        }

        let own = GetCurrentProcessId();
        let mut entry: THREADENTRY32 = std::mem::zeroed();

        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;

        let mut more = Thread32First(snapshot, &mut entry) != 0;

        while more {
            if entry.th32OwnerProcessID == own {
                let thread = OpenThread(WRITE_DAC, 0, entry.th32ThreadID);

                if !thread.is_null() {
                    SetKernelObjectSecurity(thread, DACL_SECURITY_INFORMATION, descriptor.as_ptr());
                    CloseHandle(thread);
                }
            }

            more = Thread32Next(snapshot, &mut entry) != 0;
        }

        CloseHandle(snapshot);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_process_has_a_user_a_descriptor_can_name() {
        let sid = own_sid_text().unwrap();

        assert!(sid.starts_with("S-1-5-"), "{sid}");
        assert!(Descriptor::from_sddl(&format!("D:P(A;;GA;;;{sid})")).is_ok());
        assert!(Descriptor::from_sddl("not sddl").is_err());
    }

    #[test]
    fn the_thread_descriptor_lets_the_user_wait_and_nothing_that_reads_registers() {
        let text = thread_descriptor_text("S-1-5-21-1-2-3-1001");

        assert_eq!(
            text,
            "D:P(A;;0x100800;;;S-1-5-21-1-2-3-1001)(A;;GA;;;SY)(A;;RC;;;OW)"
        );
        // THREAD_GET_CONTEXT 0x8, THREAD_SET_CONTEXT 0x10, THREAD_SUSPEND_RESUME 0x2, THREAD_DUP/IMPERSONATE and the rest.
        assert_eq!(SAME_USER_THREAD_RIGHTS & 0x0000_FFFF & !0x0800, 0);
    }

    #[test]
    fn hardening_is_off_in_a_test_process_so_its_threads_stay_inspectable() {
        // Nothing in the test run turns it on: a thread that asks is left as it was.
        assert!(!THREADS_HARDENED.load(Ordering::SeqCst));
        harden_this_thread();
        harden_all_threads();
    }

    #[test]
    fn a_start_event_is_new_each_time_and_not_signalled_until_it_is() {
        let (first, name) = StartEvent::new().unwrap();
        let (second, other) = StartEvent::new().unwrap();

        assert_ne!(name, other, "two events got one name");
        assert!(
            name.starts_with("Local\\neore-shell-")
                && name.len() == "Local\\neore-shell-".len() + 32
        );
        assert!(!first.is_set() && !second.is_set());
    }

    #[test]
    fn a_job_that_is_dropped_ends_what_is_in_it() {
        use std::os::windows::io::AsRawHandle;
        use std::process::Command;

        let mut child = Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 > NUL"])
            .spawn()
            .unwrap();
        let job = Job::new(true).unwrap();

        job.assign(child.as_raw_handle() as HANDLE).unwrap();
        assert!(child.try_wait().unwrap().is_none());
        job.terminate();

        // The terminated process is reaped within the second the system takes to tear it down.
        let until = std::time::Instant::now() + std::time::Duration::from_secs(10);

        while child.try_wait().unwrap().is_none() {
            assert!(
                std::time::Instant::now() < until,
                "the job did not end its process"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }
}
