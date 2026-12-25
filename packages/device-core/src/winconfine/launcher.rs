//! The launcher: `neore-host confine-run <launch file>`, the process that starts one command in the confinement ([`super::launch`]
//! writes the file).
//!
//! It creates the tool **suspended**, puts it in a job of its own (kill on close, no breakaway), and only then lets it run; a tool
//! that cannot be put in the job is ended and never runs. It waits for the tool and exits with its code. Its own exit codes, when
//! the tool's code could not be had, each with a line on its standard error that says which:
//!
//! | code | meaning |
//! | --- | --- |
//! | `0xE0000001` | the process container's library or one of its exports is missing |
//! | `0xE0000002` | the launch file cannot be read |
//! | `0xE0000003` | the environment could not be created |
//! | `0xE0000004` | the attribute list could not be built |
//! | `0xE0000005` | the tool could not be started |
//! | `0xE0000006` | it could not be put in the job |
//! | `0xE0000007` | it was started but could not be let run, waited for or read an exit code from: it is ended, and **no code of the tool's is reported** (a launcher that exited 0 here would tell the model the command succeeded) |

use std::ffi::c_void;
use std::{mem, ptr};

use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
use windows_sys::Win32::Security::{SECURITY_CAPABILITIES, SID_AND_ATTRIBUTES};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, ResumeThread, TerminateProcess, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
    STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

use super::cmdline;
use super::launch::{LaunchFile, Mechanism};
use super::win::ContainerApi;
use crate::winsys::{describe, last_error, wide_str, Job, Owned, Sid};

/// `ProcThreadAttributeSecurityEnvironment` (35) with the input flag.
const SECURITY_ENVIRONMENT: usize = 35 | 0x0002_0000;
/// The AppContainer capability `internetClient`.
const INTERNET_CLIENT: &str = "S-1-15-3-1";
/// `SE_GROUP_ENABLED`.
const CAPABILITY_ENABLED: u32 = 4;

const MISSING: i32 = 0xE000_0001_u32 as i32;
const UNREADABLE: i32 = 0xE000_0002_u32 as i32;
const NO_ENVIRONMENT: i32 = 0xE000_0003_u32 as i32;
const NO_ATTRIBUTES: i32 = 0xE000_0004_u32 as i32;
const NOT_STARTED: i32 = 0xE000_0005_u32 as i32;
const NO_JOB: i32 = 0xE000_0006_u32 as i32;
const NO_RESULT: i32 = 0xE000_0007_u32 as i32;

fn fail(code: i32, message: &str) -> i32 {
    eprintln!("neore confinement: {message}");

    code
}

/// The launcher: `args` is the launch file's path. Returns the exit code of the process.
pub fn main(args: &[String]) -> i32 {
    let [path] = args else {
        return fail(UNREADABLE, "usage: neore-host confine-run <launch file>");
    };
    let launch: LaunchFile = match std::fs::read(path)
        .map_err(|error| error.to_string())
        .and_then(|bytes| {
            serde_json::from_slice(&bytes).map_err(|_| "it is not a launch file".to_owned())
        }) {
        Ok(launch) => launch,
        Err(error) => {
            return fail(
                UNREADABLE,
                &format!("the launch file cannot be read: {error}"),
            )
        }
    };

    match &launch.mechanism {
        Mechanism::Container { spec } => {
            let spec = match std::fs::read(spec) {
                Ok(spec) => spec,
                Err(error) => {
                    return fail(
                        UNREADABLE,
                        &format!("the specification cannot be read: {error}"),
                    )
                }
            };
            let api = match ContainerApi::load() {
                Ok(api) => api,
                Err(error) => return fail(MISSING, &error),
            };
            let environment = match api.create(&spec) {
                Ok(environment) => environment,
                Err(error) => {
                    return fail(
                        NO_ENVIRONMENT,
                        &format!("the process container could not be created: {error}"),
                    )
                }
            };
            let code = start(&launch, Confinement::Environment(environment.handle()));

            api.close(environment);

            code
        }
        Mechanism::AppContainer { sid, internet } => {
            let sid = match Sid::parse(sid) {
                Ok(sid) => sid,
                Err(error) => return fail(UNREADABLE, &error),
            };
            let internet = if *internet {
                match Sid::parse(INTERNET_CLIENT) {
                    Ok(sid) => Some(sid),
                    Err(error) => return fail(NO_ATTRIBUTES, &error),
                }
            } else {
                None
            };

            start(
                &launch,
                Confinement::AppContainer {
                    sid: &sid,
                    internet: internet.as_ref(),
                },
            )
        }
    }
}

/// What the process attribute that confines the tool carries.
enum Confinement<'a> {
    Environment(HANDLE),
    AppContainer {
        sid: &'a Sid,
        internet: Option<&'a Sid>,
    },
}

/// A process attribute list, deleted when dropped.
struct AttributeList {
    storage: Vec<usize>,
}

impl AttributeList {
    fn new(count: u32) -> Result<AttributeList, String> {
        let mut size = 0usize;

        // SAFETY: the first call only asks for the size.
        unsafe { InitializeProcThreadAttributeList(ptr::null_mut(), count, 0, &mut size) };

        // Aligned to a pointer, as the system's list is.
        let mut storage = vec![0usize; size.div_ceil(mem::size_of::<usize>())];

        // SAFETY: storage of the size the system asked for.
        if unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), count, 0, &mut size)
        } == 0
        {
            return Err(format!(
                "InitializeProcThreadAttributeList: {}",
                describe(last_error())
            ));
        }

        Ok(AttributeList { storage })
    }

    fn as_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }

    /// Adds an attribute whose value the caller keeps alive until the process is created.
    fn add(&mut self, attribute: usize, value: *const c_void, size: usize) -> Result<(), String> {
        // SAFETY: the list is initialised; `value` points at `size` bytes that outlive the call that creates the process.
        if unsafe {
            UpdateProcThreadAttribute(
                self.as_ptr(),
                0,
                attribute,
                value,
                size,
                ptr::null_mut(),
                ptr::null(),
            )
        } == 0
        {
            return Err(format!(
                "UpdateProcThreadAttribute({attribute:#x}): {}",
                describe(last_error())
            ));
        }

        Ok(())
    }
}

impl Drop for AttributeList {
    fn drop(&mut self) {
        // SAFETY: an initialised list, deleted once.
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}

/// A process created suspended: ended unless it was let run to its end, so no path out of the launcher leaves a tool that was
/// started but never waited for.
struct Suspended {
    process: Owned,
    thread: Owned,
    pid: u32,
}

impl Drop for Suspended {
    fn drop(&mut self) {
        // SAFETY: a process handle this value owns; ending a process that has ended is harmless.
        unsafe { TerminateProcess(self.process.0, 1) };
    }
}

/// This process's own standard handles that can be handed on, once each.
fn standard_handles() -> Vec<HANDLE> {
    // SAFETY: plain calls; the three are the run's pipes, which the starter made inheritable.
    let mut handles: Vec<HANDLE> = unsafe {
        [
            GetStdHandle(STD_INPUT_HANDLE),
            GetStdHandle(STD_OUTPUT_HANDLE),
            GetStdHandle(STD_ERROR_HANDLE),
        ]
        .to_vec()
    };

    handles.retain(|handle| !handle.is_null() && *handle as isize != -1);
    handles.dedup();
    handles
}

/// The environment as the block `CreateProcessW` takes with `CREATE_UNICODE_ENVIRONMENT`: sorted by name, no case, ended by an
/// extra zero (two when empty).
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

/// Creates the tool suspended under `confinement`. The error says which step failed.
fn create(launch: &LaunchFile, confinement: &Confinement) -> Result<Suspended, (i32, String)> {
    let handles = standard_handles();
    let mut line = wide_str(&cmdline::line(&launch.program, &launch.args));
    let directory = wide_str(&launch.cwd);
    let block = environment_block(&launch.env);
    let mut list = AttributeList::new(1 + u32::from(!handles.is_empty()))
        .map_err(|error| (NO_ATTRIBUTES, error))?;
    // The values the attributes point at live until the process is created.
    let environment;
    let mut capability = SID_AND_ATTRIBUTES {
        Sid: ptr::null_mut(),
        Attributes: CAPABILITY_ENABLED,
    };
    let security;

    match confinement {
        Confinement::Environment(handle) => {
            environment = *handle;

            list.add(
                SECURITY_ENVIRONMENT,
                ptr::addr_of!(environment).cast(),
                mem::size_of::<HANDLE>(),
            )
        }
        Confinement::AppContainer { sid, internet } => {
            if let Some(internet) = internet {
                capability.Sid = internet.as_ptr();
            }

            security = SECURITY_CAPABILITIES {
                AppContainerSid: sid.as_ptr(),
                Capabilities: if internet.is_some() {
                    ptr::addr_of_mut!(capability)
                } else {
                    ptr::null_mut()
                },
                CapabilityCount: u32::from(internet.is_some()),
                Reserved: 0,
            };

            list.add(
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
                ptr::addr_of!(security).cast(),
                mem::size_of::<SECURITY_CAPABILITIES>(),
            )
        }
    }
    .map_err(|error| (NO_ATTRIBUTES, error))?;

    if !handles.is_empty() {
        list.add(
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            handles.as_ptr().cast(),
            mem::size_of_val(handles.as_slice()),
        )
        .map_err(|error| (NO_ATTRIBUTES, error))?;
    }

    // SAFETY: zeroed structures the call fills or reads; every pointer outlives the call.
    let (created, error, info) = unsafe {
        let mut startup: STARTUPINFOEXW = mem::zeroed();
        let mut info: PROCESS_INFORMATION = mem::zeroed();

        startup.StartupInfo.cb = mem::size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
        startup.lpAttributeList = list.as_ptr();

        let created = CreateProcessW(
            ptr::null(),
            line.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            i32::from(!handles.is_empty()),
            EXTENDED_STARTUPINFO_PRESENT
                | CREATE_SUSPENDED
                | CREATE_UNICODE_ENVIRONMENT
                | CREATE_NO_WINDOW,
            block.as_ptr().cast(),
            directory.as_ptr(),
            ptr::addr_of!(startup.StartupInfo),
            &mut info,
        );

        (created, last_error(), info)
    };

    if created == 0 {
        return Err((
            NOT_STARTED,
            format!("the command could not be started: {}", describe(error)),
        ));
    }

    Ok(Suspended {
        process: Owned(info.hProcess),
        thread: Owned(info.hThread),
        pid: info.dwProcessId,
    })
}

fn start(launch: &LaunchFile, confinement: Confinement) -> i32 {
    let child = match create(launch, &confinement) {
        Ok(child) => child,
        Err((code, message)) => return fail(code, &message),
    };

    // The container may start the process through a broker of its own, so the tool is put in a job here: the tree ends with this
    // process. A tool that cannot be put in it is ended (the guard) before it runs a line.
    let job = match Job::new(true) {
        Ok(job) => job,
        Err(error) => return fail(NO_JOB, &format!("a job could not be made: {error}")),
    };

    if let Err(error) = job.assign(child.process.0) {
        return fail(
            NO_JOB,
            &format!(
                "the command (process {}) could not be put in a job: {error}",
                child.pid
            ),
        );
    }

    // SAFETY: the suspended thread of the child.
    if unsafe { ResumeThread(child.thread.0) } == u32::MAX {
        return fail(
            NO_RESULT,
            &format!(
                "the command could not be let run: {}",
                describe(last_error())
            ),
        );
    }

    // SAFETY: the process handle of the child.
    if unsafe { WaitForSingleObject(child.process.0, INFINITE) } != WAIT_OBJECT_0 {
        return fail(
            NO_RESULT,
            &format!("waiting for the command failed: {}", describe(last_error())),
        );
    }

    let mut code = 0u32;

    // SAFETY: the process handle of the child and an out-parameter.
    if unsafe { GetExitCodeProcess(child.process.0, &mut code) } == 0 {
        return fail(
            NO_RESULT,
            &format!(
                "the command's exit code could not be read: {}",
                describe(last_error())
            ),
        );
    }

    // What the tool left running ends with the job's last handle.
    drop(job);

    code as i32
}
