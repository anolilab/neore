//! `container-launch <spec file> <cwd> <program> <argument>...`: creates the operating system's process security environment
//! from the specification in the file, starts the program in it, waits for the program, and exits with its code. It runs as its
//! own process so that a crash or a failure of the container's calls costs one launch and not the harness, and so that the
//! token the container is started from is the token of this process.
//!
//! Exit codes of its own, when it could not get as far as the program: `0xE0000001` the library or an export is missing,
//! `0xE0000002` the specification could not be read, `0xE0000003` the environment could not be created, `0xE0000004` the
//! attribute list could not be built, `0xE0000005` the program could not be started in the environment, `0xE0000006` it could
//! not be put in a job. Each prints one `LAUNCHER` line with the HRESULT or the Win32 error.

use std::ffi::c_void;
use std::path::Path;
use std::{mem, ptr};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, ResumeThread, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

use crate::sys::{describe, last_error, wide, wide_str, Job};

/// `ProcThreadAttributeSecurityEnvironment` (35) with the input flag.
const SECURITY_ENVIRONMENT: usize = 35 | 0x0002_0000;

type Create = unsafe extern "system" fn(*const c_void, u32, u32, *mut HANDLE) -> i32;
type Close = unsafe extern "system" fn(HANDLE);

fn fail(code: u32, text: &str) -> i32 {
    println!("LAUNCHER failed 0x{code:08X} {text}");

    code as i32
}

pub fn run(args: &[String]) -> i32 {
    if args.len() < 3 {
        return fail(
            0xE000_0002,
            "usage: container-launch <spec file> <cwd> <program> <argument>...",
        );
    }

    let spec = match std::fs::read(&args[0]) {
        Ok(bytes) => bytes,
        Err(error) => return fail(0xE000_0002, &format!("read the specification: {error}")),
    };

    // SAFETY: a NUL-terminated name; the search is limited to System32.
    let module = unsafe {
        LoadLibraryExW(
            wide_str("processmodel.dll").as_ptr(),
            ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    };

    if module.is_null() {
        return fail(
            0xE000_0001,
            &format!("load processmodel.dll: {}", describe(last_error())),
        );
    }

    // SAFETY: a loaded module and NUL-terminated names.
    let (create, close) = unsafe {
        (
            GetProcAddress(module, c"CreateProcessSecurityEnvironment".as_ptr().cast()),
            GetProcAddress(module, c"CloseProcessSecurityEnvironment".as_ptr().cast()),
        )
    };

    let (Some(create), Some(close)) = (create, close) else {
        return fail(0xE000_0001, "an export is missing");
    };

    // SAFETY: the documented signatures of the two exports.
    let (create, close) = unsafe {
        (
            mem::transmute::<unsafe extern "system" fn() -> isize, Create>(create),
            mem::transmute::<unsafe extern "system" fn() -> isize, Close>(close),
        )
    };
    let mut environment: HANDLE = ptr::null_mut();

    // SAFETY: the specification's bytes and length, no flags, and an out-parameter.
    let status = unsafe { create(spec.as_ptr().cast(), spec.len() as u32, 0, &mut environment) };

    println!(
        "LAUNCHER create HRESULT 0x{:08X} environment {:?}",
        status as u32, environment
    );

    if status < 0 {
        return fail(
            0xE000_0003,
            &format!(
                "CreateProcessSecurityEnvironment HRESULT 0x{:08X}",
                status as u32
            ),
        );
    }

    let code = start_in(&args[1], &args[2], &args[3..], environment);

    // SAFETY: the environment created above, closed once.
    unsafe { close(environment) };

    code
}

fn start_in(cwd: &str, program: &str, rest: &[String], environment: HANDLE) -> i32 {
    // SAFETY: plain calls; the handles are the three standard handles, which the harness made inheritable.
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

    let mut line = wide_str(&format!(
        "\"{program}\" {}",
        rest.iter()
            .map(|argument| format!("\"{argument}\""))
            .collect::<Vec<_>>()
            .join(" ")
    ));
    let directory = wide(Path::new(cwd).as_os_str());
    // The container starts a process with a block of its own unless it is given one: this process's, in full.
    let block = environment_block();
    let count = 1 + u32::from(!handles.is_empty());
    let mut size = 0usize;

    // SAFETY: the first call only asks for the size.
    unsafe { InitializeProcThreadAttributeList(ptr::null_mut(), count, 0, &mut size) };

    let mut storage = vec![0usize; size.div_ceil(mem::size_of::<usize>())];
    let list = storage.as_mut_ptr().cast();
    let environment_value = environment;

    // SAFETY: storage of the size the system asked for, aligned to a pointer; the values outlive the launch.
    unsafe {
        if InitializeProcThreadAttributeList(list, count, 0, &mut size) == 0 {
            return fail(
                0xE000_0004,
                &format!(
                    "InitializeProcThreadAttributeList: {}",
                    describe(last_error())
                ),
            );
        }

        if UpdateProcThreadAttribute(
            list,
            0,
            SECURITY_ENVIRONMENT,
            ptr::addr_of!(environment_value).cast(),
            mem::size_of::<HANDLE>(),
            ptr::null_mut(),
            ptr::null(),
        ) == 0
        {
            let error = describe(last_error());

            DeleteProcThreadAttributeList(list);

            return fail(
                0xE000_0004,
                &format!("UpdateProcThreadAttribute(security environment): {error}"),
            );
        }

        if !handles.is_empty()
            && UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                handles.as_ptr().cast(),
                mem::size_of_val(handles.as_slice()),
                ptr::null_mut(),
                ptr::null(),
            ) == 0
        {
            let error = describe(last_error());

            DeleteProcThreadAttributeList(list);

            return fail(
                0xE000_0004,
                &format!("UpdateProcThreadAttribute(handle list): {error}"),
            );
        }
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
        startup.lpAttributeList = list;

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
        let error = last_error();

        DeleteProcThreadAttributeList(list);

        (created, error, info)
    };

    if created == 0 {
        return fail(
            0xE000_0005,
            &format!("CreateProcess in the environment: {}", describe(error)),
        );
    }

    println!("LAUNCHER started pid {}", info.dwProcessId);

    // The container may start the process through a broker, so it is put in a job of its own: the tree ends with this process.
    let job = Job::new();

    if let Ok(job) = &job {
        // SAFETY: the job and the suspended process, both open.
        if unsafe {
            windows_sys::Win32::System::JobObjects::AssignProcessToJobObject(job.0, info.hProcess)
        } == 0
        {
            println!("LAUNCHER job assignment failed: {}", describe(last_error()));
        }
    }

    // SAFETY: the suspended thread and the process handle of the child.
    let code = unsafe {
        ResumeThread(info.hThread);

        let waited = WaitForSingleObject(info.hProcess, u32::MAX);
        let mut code = 0u32;

        if waited == WAIT_OBJECT_0 {
            GetExitCodeProcess(info.hProcess, &mut code);
        }

        CloseHandle(info.hThread);
        CloseHandle(info.hProcess);

        code
    };

    code as i32
}

/// This process's environment as the block `CreateProcessW` takes with `CREATE_UNICODE_ENVIRONMENT`.
fn environment_block() -> Vec<u16> {
    let mut variables: Vec<(String, String)> = std::env::vars_os()
        .map(|(name, value)| {
            (
                name.to_string_lossy().into_owned(),
                value.to_string_lossy().into_owned(),
            )
        })
        .collect();

    variables.sort_by_key(|(name, _)| name.to_uppercase());

    let mut block = Vec::new();

    for (name, value) in variables {
        block.extend(format!("{name}={value}").encode_utf16());
        block.push(0);
    }

    block.push(0);

    block
}
