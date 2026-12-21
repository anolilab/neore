//! The Win32 pieces the spike's probes share: SIDs, security descriptors as text, ACE grant and revoke, tokens, jobs, and a
//! launcher that starts one process plain, under a restricted token, or in an AppContainer. Probe code, not a mechanism.

use std::ffi::{c_void, OsStr};
use std::fs::File;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::time::{Duration, Instant};
use std::{io, mem, ptr};

use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT,
    WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSidToSidW, GetNamedSecurityInfoW, SetEntriesInAclW,
    SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, REVOKE_ACCESS,
    SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    AdjustTokenPrivileges, CopySid, CreateRestrictedToken, GetLengthSid, GetTokenInformation,
    LookupPrivilegeValueW, SetTokenInformation, ACL, CONTAINER_INHERIT_ACE,
    DACL_SECURITY_INFORMATION, DISABLE_MAX_PRIVILEGE, LABEL_SECURITY_INFORMATION, LUA_TOKEN,
    LUID_AND_ATTRIBUTES, OBJECT_INHERIT_ACE, PSECURITY_DESCRIPTOR, PSID, SECURITY_CAPABILITIES,
    SE_PRIVILEGE_ENABLED, SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_PRIVILEGES,
    TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_MANDATORY_LABEL, TOKEN_PRIVILEGES, TOKEN_QUERY,
    WRITE_RESTRICTED,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess,
    GetExitCodeProcess, InitializeProcThreadAttributeList, OpenProcessToken, ResumeThread,
    TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW,
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
    STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW,
};

pub type Result<T> = std::result::Result<T, String>;

pub fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain([0]).collect()
}

pub fn wide_str(text: &str) -> Vec<u16> {
    wide(OsStr::new(text))
}

pub fn last_error() -> u32 {
    // SAFETY: a plain call.
    unsafe { GetLastError() }
}

/// What the system says for an error code, kept short and on one line.
pub fn describe(code: u32) -> String {
    let text = io::Error::from_raw_os_error(code as i32).to_string();

    format!("{code} ({})", text.replace(['\r', '\n'], " ").trim())
}

/// A SID kept in its own bytes, so it needs no particular free function.
#[derive(Clone)]
pub struct Sid(Vec<u8>);

impl Sid {
    pub fn parse(text: &str) -> Result<Sid> {
        let mut raw: PSID = ptr::null_mut();

        // SAFETY: a NUL-terminated string and an out-parameter freed below.
        if unsafe { ConvertStringSidToSidW(wide_str(text).as_ptr(), &mut raw) } == 0 {
            return Err(format!("bad SID {text}: {}", describe(last_error())));
        }

        let sid = Sid::copy_of(raw);

        // SAFETY: allocated by the conversion above, freed once.
        unsafe { LocalFree(raw) };

        Ok(sid)
    }

    /// Copies a SID the system owns.
    pub fn copy_of(raw: PSID) -> Sid {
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
        sid_text(self.as_ptr())
    }
}

pub fn sid_text(sid: PSID) -> String {
    let mut text: *mut u16 = ptr::null_mut();

    // SAFETY: a valid SID and an out-parameter freed below.
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return format!("<sid error {}>", last_error());
    }

    let converted = wide_ptr_to_string(text);

    // SAFETY: allocated by the conversion, freed once.
    unsafe { LocalFree(text.cast()) };

    converted
}

pub fn wide_ptr_to_string(text: *const u16) -> String {
    // SAFETY: a NUL-terminated UTF-16 string from the system.
    unsafe {
        let mut end = 0;

        while *text.add(end) != 0 {
            end += 1;
        }

        String::from_utf16_lossy(std::slice::from_raw_parts(text, end))
    }
}

/// An owned kernel handle.
pub struct Owned(pub HANDLE);

impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: a handle this value owns, closed once.
            unsafe { CloseHandle(self.0) };
        }
    }
}

/// The security descriptor of a file or folder as text: owner, DACL and mandatory label. Equal text means the same descriptor
/// to the flag (`P`, `AI`, `AR`) and the order of every ACE.
pub fn sddl_of(path: &Path) -> Result<String> {
    crate::acl::descriptor_text(path)
}

fn trustee(sid: &Sid) -> TRUSTEE_W {
    TRUSTEE_W {
        pMultipleTrustee: ptr::null_mut(),
        MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
        TrusteeForm: TRUSTEE_IS_SID,
        TrusteeType: TRUSTEE_IS_UNKNOWN,
        ptstrName: sid.as_ptr().cast(),
    }
}

/// Applies one access entry to the DACL of `path` and lets the system pass it down to what the folder holds.
fn change_dacl(path: &Path, sid: &Sid, mode: i32, mask: u32, inherit: bool) -> Result<()> {
    let name = wide(path.as_os_str());
    let mut old: *mut ACL = ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();

    // SAFETY: a NUL-terminated path and out-parameters; the descriptor is freed below.
    let status = unsafe {
        GetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            &mut old,
            ptr::null_mut(),
            &mut descriptor,
        )
    };

    if status != 0 {
        return Err(format!("read the DACL: {}", describe(status)));
    }

    let entry = EXPLICIT_ACCESS_W {
        grfAccessPermissions: mask,
        grfAccessMode: mode,
        grfInheritance: if inherit {
            OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
        } else {
            0
        },
        Trustee: trustee(sid),
    };
    let mut new: *mut ACL = ptr::null_mut();

    // SAFETY: one entry, the old ACL the system returned, and an out-parameter freed below.
    let status = unsafe { SetEntriesInAclW(1, &entry, old, &mut new) };

    let result = if status != 0 {
        Err(format!("build the DACL: {}", describe(status)))
    } else {
        // SAFETY: the new ACL above; no owner, group or SACL is changed.
        let status = unsafe {
            SetNamedSecurityInfoW(
                name.as_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                new,
                ptr::null(),
            )
        };

        if status != 0 {
            Err(format!("write the DACL: {}", describe(status)))
        } else {
            Ok(())
        }
    };

    // SAFETY: both allocated by the calls above, freed once.
    unsafe {
        if !new.is_null() {
            LocalFree(new.cast());
        }

        LocalFree(descriptor);
    }

    result
}

/// Grants `sid` the access `mask` on `path` (inherited by what it holds when `inherit`).
pub fn grant(path: &Path, sid: &Sid, mask: u32, inherit: bool) -> Result<()> {
    change_dacl(path, sid, GRANT_ACCESS, mask, inherit)
}

/// Removes every explicit entry of `sid` from `path` (and what it passed down).
pub fn revoke(path: &Path, sid: &Sid) -> Result<()> {
    change_dacl(path, sid, REVOKE_ACCESS, 0, false)
}

/// Sets the mandatory label of `path` from SDDL text (`S:(ML;OICI;NW;;;LW)`), or removes it (`None`).
pub fn set_label(path: &Path, label: Option<&str>) -> Result<()> {
    use windows_sys::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
    use windows_sys::Win32::Security::GetSecurityDescriptorSacl;

    let mut sacl: *mut ACL = ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();

    if let Some(text) = label {
        // SAFETY: a NUL-terminated string, revision 1, and an out-parameter freed below.
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide_str(text).as_ptr(),
                1,
                &mut descriptor,
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(format!("bad label {text}: {}", describe(last_error())));
        }

        let (mut present, mut defaulted) = (0i32, 0i32);

        // SAFETY: the descriptor above and out-parameters.
        unsafe { GetSecurityDescriptorSacl(descriptor, &mut present, &mut sacl, &mut defaulted) };
    }

    // SAFETY: a NUL-terminated path; the SACL is null (remove) or points into the descriptor, which is freed after.
    let status = unsafe {
        SetNamedSecurityInfoW(
            wide(path.as_os_str()).as_ptr(),
            SE_FILE_OBJECT,
            LABEL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null(),
            sacl,
        )
    };

    if !descriptor.is_null() {
        // SAFETY: allocated by the conversion, freed once.
        unsafe { LocalFree(descriptor) };
    }

    if status != 0 {
        return Err(format!("set the label: {}", describe(status)));
    }

    Ok(())
}

/// A Job Object that kills what is in it when its handle closes and does not let a member break away.
pub struct Job(pub HANDLE);

impl Job {
    pub fn new() -> Result<Job> {
        // SAFETY: plain calls; no security attributes, so the handle is not inheritable.
        unsafe {
            let handle = CreateJobObjectW(ptr::null(), ptr::null());

            if handle.is_null() {
                return Err(format!("create the job: {}", describe(last_error())));
            }

            let job = Job(handle);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();

            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            if SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                ptr::addr_of!(limits).cast(),
                mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                return Err(format!("limit the job: {}", describe(last_error())));
            }

            Ok(job)
        }
    }

    pub fn terminate(&self) {
        // SAFETY: the handle is open while `self` lives.
        unsafe { TerminateJobObject(self.0, 1) };
    }

    /// How many processes are alive in the job.
    pub fn active(&self) -> Option<u32> {
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();

        // SAFETY: the job handle and a buffer of the size the class needs.
        let queried = unsafe {
            QueryInformationJobObject(
                self.0,
                JobObjectBasicAccountingInformation,
                ptr::addr_of_mut!(info).cast(),
                mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                ptr::null_mut(),
            )
        };

        (queried != 0).then_some(info.ActiveProcesses)
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: the handle came from `CreateJobObjectW`, closed once.
        unsafe { CloseHandle(self.0) };
    }
}

pub fn own_token(access: u32) -> Result<Owned> {
    let mut token: HANDLE = ptr::null_mut();

    // SAFETY: the pseudo handle of this process and an out-parameter.
    if unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut token) } == 0 {
        return Err(format!(
            "open the process token: {}",
            describe(last_error())
        ));
    }

    Ok(Owned(token))
}

/// How the token of a probe is made from this process's own token, which on a hosted runner is an administrator's.
#[derive(Clone, Debug, Default)]
pub struct TokenKind {
    /// Sets the integrity level (`0x2000` Medium, `0x1000` Low); `None` keeps the runner's High.
    pub integrity: Option<u32>,
    /// A restricting SID list: with it, writes are checked a second time against it (`WRITE_RESTRICTED`).
    pub write_restricting: bool,
    /// `LUA_TOKEN`: the system's own way of making a limited copy of an administrator's token.
    pub lua: bool,
    /// Groups made deny-only besides Administrators.
    pub deny_only: Vec<&'static str>,
}

/// A copy of this process's token with every privilege removed and Administrators deny-only (what a standard user's process
/// holds, built from the API, since the runner's own user is an administrator), then the extras of `kind`.
pub fn restricted_token(kind: &TokenKind, restricting: &[Sid]) -> Result<Owned> {
    let own = own_token(
        TOKEN_DUPLICATE
            | TOKEN_ASSIGN_PRIMARY
            | TOKEN_QUERY
            | TOKEN_ADJUST_PRIVILEGES
            | TOKEN_ADJUST_DEFAULT,
    )?;

    // `CreateProcessAsUser` wants this one enabled (an administrator has it, switched off).
    // SAFETY: plain calls on the token above.
    unsafe {
        let mut luid = mem::zeroed();

        if LookupPrivilegeValueW(
            ptr::null(),
            wide_str("SeIncreaseQuotaPrivilege").as_ptr(),
            &mut luid,
        ) != 0
        {
            let enable = TOKEN_PRIVILEGES {
                PrivilegeCount: 1,
                Privileges: [LUID_AND_ATTRIBUTES {
                    Luid: luid,
                    Attributes: SE_PRIVILEGE_ENABLED,
                }],
            };

            AdjustTokenPrivileges(own.0, 0, &enable, 0, ptr::null_mut(), ptr::null_mut());
        }
    }

    let mut disabled = vec![Sid::parse("S-1-5-32-544")?];

    for text in &kind.deny_only {
        disabled.push(Sid::parse(text)?);
    }

    let deny_only: Vec<SID_AND_ATTRIBUTES> = disabled
        .iter()
        .map(|sid| SID_AND_ATTRIBUTES {
            Sid: sid.as_ptr(),
            Attributes: 0,
        })
        .collect();
    let restrict: Vec<SID_AND_ATTRIBUTES> = restricting
        .iter()
        .map(|sid| SID_AND_ATTRIBUTES {
            Sid: sid.as_ptr(),
            Attributes: 0,
        })
        .collect();
    let mut flags = DISABLE_MAX_PRIVILEGE;

    if kind.write_restricting {
        flags |= WRITE_RESTRICTED;
    }

    if kind.lua {
        flags |= LUA_TOKEN;
    }

    let mut token: HANDLE = ptr::null_mut();

    // SAFETY: the token above, the SID lists above (kept alive here) and an out-parameter.
    let created = unsafe {
        CreateRestrictedToken(
            own.0,
            flags,
            deny_only.len() as u32,
            deny_only.as_ptr(),
            0,
            ptr::null(),
            restrict.len() as u32,
            if restrict.is_empty() {
                ptr::null()
            } else {
                restrict.as_ptr()
            },
            &mut token,
        )
    };

    if created == 0 {
        return Err(format!("CreateRestrictedToken: {}", describe(last_error())));
    }

    let token = Owned(token);

    if let Some(rid) = kind.integrity {
        let level = Sid::parse(&format!("S-1-16-{rid}"))?;
        let label = TOKEN_MANDATORY_LABEL {
            Label: SID_AND_ATTRIBUTES {
                Sid: level.as_ptr(),
                Attributes: 0x20, // SE_GROUP_INTEGRITY
            },
        };
        let size = mem::size_of::<TOKEN_MANDATORY_LABEL>() as u32
            // SAFETY: a valid SID.
            + unsafe { GetLengthSid(level.as_ptr()) };

        // SAFETY: the token above, the label above and its size.
        if unsafe {
            SetTokenInformation(
                token.0,
                windows_sys::Win32::Security::TokenIntegrityLevel,
                ptr::addr_of!(label).cast(),
                size,
            )
        } == 0
        {
            return Err(format!(
                "set the integrity level: {}",
                describe(last_error())
            ));
        }
    }

    Ok(token)
}

/// Reads one class of token information into aligned memory.
pub fn token_class(token: HANDLE, class: i32) -> Option<Vec<u64>> {
    let mut length = 0u32;

    // SAFETY: the first call only asks how much room the class needs.
    unsafe { GetTokenInformation(token, class, ptr::null_mut(), 0, &mut length) };

    if length == 0 {
        return None;
    }

    let mut buffer = vec![0u64; (length as usize).div_ceil(8)];

    // SAFETY: the buffer is at least `length` bytes and 8-byte aligned.
    let read = unsafe {
        GetTokenInformation(
            token,
            class,
            buffer.as_mut_ptr().cast(),
            length,
            &mut length,
        )
    };

    (read != 0).then_some(buffer)
}

/// The text form of the user this process runs as.
pub fn own_sid_text() -> String {
    let Ok(token) = own_token(TOKEN_QUERY) else {
        return "S-1-5-18".into();
    };

    match token_class(token.0, windows_sys::Win32::Security::TokenUser) {
        // SAFETY: the buffer holds a `TOKEN_USER` the system wrote.
        Some(buffer) => sid_text(unsafe {
            (*buffer
                .as_ptr()
                .cast::<windows_sys::Win32::Security::TOKEN_USER>())
            .User
            .Sid
        }),
        None => "S-1-5-18".into(),
    }
}

/// The logon SID of this session (the group the window station and the desktop name).
pub fn logon_sid() -> Result<Sid> {
    let token = own_token(TOKEN_QUERY)?;
    let buffer = token_class(token.0, windows_sys::Win32::Security::TokenGroups)
        .ok_or("no token groups".to_owned())?;

    // SAFETY: the buffer holds a `TOKEN_GROUPS` the system wrote; its entries follow the count.
    unsafe {
        let groups = buffer
            .as_ptr()
            .cast::<windows_sys::Win32::Security::TOKEN_GROUPS>();
        let first = (*groups).Groups.as_ptr();

        for index in 0..(*groups).GroupCount as usize {
            let entry = *first.add(index);

            // SE_GROUP_LOGON_ID.
            if entry.Attributes & 0xC000_0000 == 0xC000_0000 {
                return Ok(Sid::copy_of(entry.Sid));
            }
        }
    }

    Err("no logon SID in the token".into())
}

/// Where a process starts.
pub enum Who<'a> {
    /// This process's own token.
    Plain,
    /// A restricted token made by [`restricted_token`].
    Token(&'a Owned),
    /// An AppContainer with no capability, started from this process's token or, with `parent`, from a restricted one.
    AppContainer {
        sid: &'a Sid,
        parent: Option<&'a Owned>,
    },
}

pub struct Spec<'a> {
    pub exe: &'a Path,
    /// Arguments after the program, as they should appear on the command line.
    pub args: &'a str,
    pub cwd: &'a Path,
    /// The whole environment of the child; `None` is this process's.
    pub env: Option<&'a [(String, String)]>,
    pub who: Who<'a>,
    pub job: Option<&'a Job>,
    pub timeout: Duration,
    /// Standard output and error go to this path with `.out` and `.err` as extension (created here).
    pub out: &'a Path,
}

pub struct Outcome {
    pub launch_error: Option<String>,
    pub exit_code: Option<u32>,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
    pub elapsed: Duration,
}

fn environment_block(env: &[(String, String)]) -> Vec<u16> {
    let mut sorted: Vec<&(String, String)> = env.iter().collect();

    sorted.sort_by_key(|(name, _)| name.to_uppercase());

    let mut block = Vec::new();

    for (name, value) in sorted {
        block.extend(format!("{name}={value}").encode_utf16());
        block.push(0);
    }

    block.push(0);

    if block.len() == 1 {
        block.push(0);
    }

    block
}

fn inheritable(file: &File) -> Result<HANDLE> {
    let handle = file.as_raw_handle() as HANDLE;

    // SAFETY: a handle the file owns; only its inherit flag is set.
    if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
        return Err(format!(
            "make a handle inheritable: {}",
            describe(last_error())
        ));
    }

    Ok(handle)
}

/// A process that has started and been put in its job; not waited for yet.
pub struct Started {
    pub process: Owned,
    pub pid: u32,
    stdout_path: std::path::PathBuf,
    stderr_path: std::path::PathBuf,
    began: Instant,
}

/// Starts the process suspended, puts it in the job, resumes it.
pub fn start(spec: &Spec) -> Result<Started> {
    let began = Instant::now();
    let stdout_path = spec.out.with_extension("out");
    let stderr_path = spec.out.with_extension("err");
    let (stdout, stderr, stdin) = match (
        File::create(&stdout_path),
        File::create(&stderr_path),
        File::open("NUL"),
    ) {
        (Ok(out), Ok(err), Ok(input)) => (out, err, input),
        _ => return Err("could not open the output files".into()),
    };
    let handles = (
        inheritable(&stdin)?,
        inheritable(&stdout)?,
        inheritable(&stderr)?,
    );
    let mut line = wide_str(&format!("\"{}\" {}", spec.exe.display(), spec.args));
    let cwd = wide(spec.cwd.as_os_str());
    let env = spec.env.map(environment_block);
    let capabilities;
    let mut attribute_storage: Vec<usize> = Vec::new();
    let mut list: LPPROC_THREAD_ATTRIBUTE_LIST = ptr::null_mut();
    let mut flags = CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | CREATE_SUSPENDED;

    if let Who::AppContainer { sid, .. } = &spec.who {
        capabilities = SECURITY_CAPABILITIES {
            AppContainerSid: sid.as_ptr(),
            Capabilities: ptr::null_mut(),
            CapabilityCount: 0,
            Reserved: 0,
        };

        let mut size = 0usize;

        // SAFETY: the first call only asks for the size.
        unsafe { InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut size) };

        attribute_storage = vec![0usize; size.div_ceil(mem::size_of::<usize>())];
        list = attribute_storage.as_mut_ptr().cast();

        // SAFETY: storage of the size the system asked for, aligned to a pointer; the capabilities outlive the launch.
        unsafe {
            if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
                return Err(format!(
                    "InitializeProcThreadAttributeList: {}",
                    describe(last_error())
                ));
            }

            if UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
                ptr::addr_of!(capabilities).cast(),
                mem::size_of::<SECURITY_CAPABILITIES>(),
                ptr::null_mut(),
                ptr::null(),
            ) == 0
            {
                return Err(format!(
                    "UpdateProcThreadAttribute: {}",
                    describe(last_error())
                ));
            }
        }

        flags |= EXTENDED_STARTUPINFO_PRESENT;
    }

    // SAFETY: zeroed structures that the calls below fill or read; every pointer outlives the call.
    let (created, error, info) = unsafe {
        let mut startup: STARTUPINFOEXW = mem::zeroed();
        let mut info: PROCESS_INFORMATION = mem::zeroed();

        startup.StartupInfo.cb = if list.is_null() {
            mem::size_of::<STARTUPINFOW>() as u32
        } else {
            mem::size_of::<STARTUPINFOEXW>() as u32
        };
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = handles.0;
        startup.StartupInfo.hStdOutput = handles.1;
        startup.StartupInfo.hStdError = handles.2;
        startup.lpAttributeList = list;

        let environment = env
            .as_ref()
            .map_or(ptr::null(), |block| block.as_ptr().cast::<c_void>());
        let parent = match &spec.who {
            Who::Token(token) => Some(token.0),
            Who::AppContainer {
                parent: Some(token),
                ..
            } => Some(token.0),
            _ => None,
        };
        let created = match parent {
            Some(token) => CreateProcessAsUserW(
                token,
                ptr::null(),
                line.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                1,
                flags,
                environment,
                cwd.as_ptr(),
                ptr::addr_of!(startup.StartupInfo),
                &mut info,
            ),
            None => CreateProcessW(
                ptr::null(),
                line.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                1,
                flags,
                environment,
                cwd.as_ptr(),
                ptr::addr_of!(startup.StartupInfo),
                &mut info,
            ),
        };
        let error = last_error();

        if !list.is_null() {
            DeleteProcThreadAttributeList(list);
        }

        (created, error, info)
    };

    drop(attribute_storage);

    if created == 0 {
        return Err(format!("CreateProcess: {}", describe(error)));
    }

    let process = Owned(info.hProcess);
    let thread = Owned(info.hThread);

    if let Some(job) = spec.job {
        // SAFETY: the job and the suspended process, both open.
        if unsafe { AssignProcessToJobObject(job.0, process.0) } == 0 {
            let reason = describe(last_error());

            // SAFETY: the suspended process is ours and never ran.
            unsafe { TerminateProcess(process.0, 1) };

            return Err(format!("assign to the job: {reason}"));
        }
    }

    // SAFETY: the suspended thread of the process above.
    unsafe { ResumeThread(thread.0) };

    Ok(Started {
        process,
        pid: info.dwProcessId,
        stdout_path,
        stderr_path,
        began,
    })
}

/// Waits for a started process (ending it, or its job, at the timeout) and reads its output.
pub fn finish(started: Started, timeout: Duration, job: Option<&Job>) -> Outcome {
    // SAFETY: the process handle of `started`.
    let waited = unsafe { WaitForSingleObject(started.process.0, timeout.as_millis() as u32) };
    let timed_out = waited == WAIT_TIMEOUT;

    if timed_out {
        match job {
            Some(job) => job.terminate(),
            // SAFETY: the process handle of `started`.
            None => unsafe {
                TerminateProcess(started.process.0, 1);
            },
        }

        // SAFETY: the process handle of `started`.
        unsafe { WaitForSingleObject(started.process.0, 5_000) };
    }

    let mut code = 0u32;

    // SAFETY: the process handle of `started`.
    let got_code = unsafe { GetExitCodeProcess(started.process.0, &mut code) } != 0;
    let read = |path: &Path| {
        String::from_utf8_lossy(&std::fs::read(path).unwrap_or_default()).into_owned()
    };

    Outcome {
        launch_error: None,
        exit_code: got_code.then_some(code),
        timed_out,
        stdout: read(&started.stdout_path),
        stderr: read(&started.stderr_path),
        elapsed: started.began.elapsed(),
    }
}

pub fn launch(spec: &Spec) -> Outcome {
    let began = Instant::now();

    match start(spec) {
        Ok(started) => finish(started, spec.timeout, spec.job),
        Err(error) => Outcome {
            launch_error: Some(error),
            exit_code: None,
            timed_out: false,
            stdout: String::new(),
            stderr: String::new(),
            elapsed: began.elapsed(),
        },
    }
}

/// The path spelled in full (no 8.3 names), for an existing path.
pub fn long_path(path: &Path) -> std::path::PathBuf {
    use windows_sys::Win32::Storage::FileSystem::GetLongPathNameW;

    let source = wide(path.as_os_str());
    let mut buffer = vec![0u16; 4096];

    // SAFETY: a NUL-terminated path and a buffer with its length in characters.
    let length =
        unsafe { GetLongPathNameW(source.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) };

    if length == 0 || length as usize >= buffer.len() {
        return path.to_path_buf();
    }

    std::path::PathBuf::from(String::from_utf16_lossy(&buffer[..length as usize]))
}
