//! The probe helper: this same binary started inside the confinement being measured (`probe <op> <args>`). It does one
//! thing, prints one `RESULT <ok|err> <code> <detail>` line, and exits. The harness reads the line back; a launch that
//! failed, or a missing line, is itself a result.

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::process::Command;
use std::time::Duration;
use std::{mem, ptr};

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, IsTokenRestricted, TokenElevation, TokenGroups,
    TokenIntegrityLevel, TokenIsAppContainer, TokenPrivileges, TokenSessionId, TOKEN_GROUPS,
    TOKEN_MANDATORY_LABEL, TOKEN_PRIVILEGES, TOKEN_QUERY,
};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcess, OpenEventW, OpenProcess, OpenProcessToken,
    CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW, PROCESS_INFORMATION, STARTUPINFOW,
};

use crate::sys::{last_error, sid_text, wide_str};

fn ok(detail: impl std::fmt::Display) -> i32 {
    println!("RESULT ok 0 {detail}");

    0
}

fn err(error: &std::io::Error) -> i32 {
    println!(
        "RESULT err {} {}",
        error.raw_os_error().unwrap_or(-1),
        error.to_string().replace(['\r', '\n'], " ")
    );

    1
}

fn code(code: u32, what: &str) -> i32 {
    println!("RESULT err {code} {what}");

    1
}

pub fn run(args: &[String]) -> i32 {
    let arg = |index: usize| args.get(index).map(String::as_str).unwrap_or("");

    match arg(0) {
        "read" => match fs::File::open(arg(1)).and_then(|mut file| {
            let mut buffer = [0u8; 64];

            file.read(&mut buffer)
        }) {
            Ok(length) => ok(format!("read {length} bytes")),
            Err(error) => err(&error),
        },
        // Opens for writing only; nothing is truncated.
        "write" => match OpenOptions::new()
            .create(true)
            .append(true)
            .open(arg(1))
            .and_then(|mut file| file.write_all(b"x"))
        {
            Ok(()) => ok("wrote 1 byte"),
            Err(error) => err(&error),
        },
        "overwrite" => match OpenOptions::new()
            .write(true)
            .open(arg(1))
            .and_then(|mut file| file.write_all(b"y"))
        {
            Ok(()) => ok("overwrote"),
            Err(error) => err(&error),
        },
        "list" => match fs::read_dir(arg(1)) {
            Ok(entries) => ok(format!("{} entries", entries.count())),
            Err(error) => err(&error),
        },
        "delete" => match fs::remove_file(arg(1)) {
            Ok(()) => ok("deleted"),
            Err(error) => err(&error),
        },
        "mkdir" => match fs::create_dir(arg(1)) {
            Ok(()) => ok("made"),
            Err(error) => err(&error),
        },
        "hardlink" => match fs::hard_link(arg(1), arg(2)) {
            Ok(()) => ok("linked"),
            Err(error) => err(&error),
        },
        "connect" => {
            let wait = Duration::from_millis(arg(2).parse().unwrap_or(3000));

            match arg(1).parse::<SocketAddr>() {
                Ok(address) => match TcpStream::connect_timeout(&address, wait) {
                    Ok(_) => ok("connected"),
                    Err(error) => err(&error),
                },
                Err(_) => code(0, "bad address"),
            }
        }
        "resolve" => match (arg(1), 443).to_socket_addrs() {
            Ok(mut addresses) => ok(format!(
                "resolved {}",
                addresses.next().map_or("nothing".into(), |a| a.to_string())
            )),
            Err(error) => err(&error),
        },
        "open_process" => {
            let pid: u32 = arg(1).parse().unwrap_or(0);
            let rights = u32::from_str_radix(arg(2).trim_start_matches("0x"), 16).unwrap_or(0);

            // SAFETY: a plain call; a returned handle is closed below.
            let handle = unsafe { OpenProcess(rights, 0, pid) };

            if handle.is_null() {
                return code(last_error(), "OpenProcess");
            }

            // SAFETY: the handle returned above, closed once.
            unsafe { CloseHandle(handle) };

            ok(format!("opened with 0x{rights:X}"))
        }
        "open_pipe" => match OpenOptions::new()
            .read(true)
            .write(true)
            .open(format!(r"\\.\pipe\{}", arg(1)))
        {
            Ok(_) => ok("opened"),
            Err(error) => err(&error),
        },
        "open_event" => {
            // SYNCHRONIZE | EVENT_MODIFY_STATE.
            // SAFETY: a NUL-terminated name; a returned handle is closed below.
            let handle: HANDLE =
                unsafe { OpenEventW(0x0010_0000 | 0x2, 0, wide_str(arg(1)).as_ptr()) };

            if handle.is_null() {
                return code(last_error(), "OpenEvent");
            }

            // SAFETY: the handle returned above, closed once.
            unsafe { CloseHandle(handle) };

            ok("opened")
        }
        "registry" => {
            let hive = if arg(1) == "HKLM" {
                HKEY_LOCAL_MACHINE
            } else {
                HKEY_CURRENT_USER
            };
            let mut key: HKEY = ptr::null_mut();

            // SAFETY: a NUL-terminated sub-key name and an out-parameter closed below.
            let status =
                unsafe { RegOpenKeyExW(hive, wide_str(arg(2)).as_ptr(), 0, KEY_READ, &mut key) };

            if status != 0 {
                return code(status, "RegOpenKeyEx");
            }

            // SAFETY: the key opened above, closed once.
            unsafe { RegCloseKey(key) };

            ok("opened")
        }
        // A start that asks to leave the job it was put in: refused when the job does not allow it.
        "breakaway" => {
            // SAFETY: zeroed structures the call fills; the command line is a writable NUL-terminated string.
            unsafe {
                let mut startup: STARTUPINFOW = mem::zeroed();
                let mut info: PROCESS_INFORMATION = mem::zeroed();
                let mut line = wide_str(r"cmd.exe /c exit 0");

                startup.cb = mem::size_of::<STARTUPINFOW>() as u32;

                if CreateProcessW(
                    ptr::null(),
                    line.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    0,
                    CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW,
                    ptr::null(),
                    ptr::null(),
                    &startup,
                    &mut info,
                ) == 0
                {
                    return code(last_error(), "CreateProcess with breakaway");
                }

                CloseHandle(info.hProcess);
                CloseHandle(info.hThread);
            }

            ok("started outside the job")
        }
        // Starts a grandchild that outlives this process unless the job ends it, then waits.
        "spawn_tree" => {
            match Command::new("cmd.exe")
                .args(["/c", "ping -n 120 127.0.0.1 > nul"])
                .spawn()
            {
                Ok(child) => {
                    println!("RESULT ok 0 grandchild {}", child.id());
                    std::thread::sleep(Duration::from_secs(120));

                    0
                }
                Err(error) => err(&error),
            }
        }
        "sleep" => {
            std::thread::sleep(Duration::from_secs(arg(1).parse().unwrap_or(1)));

            0
        }
        "token" => token_facts(),
        other => code(0, &format!("unknown op {other}")),
    }
}

/// The token this process runs under: what the confinement actually produced.
fn token_facts() -> i32 {
    let mut token: HANDLE = ptr::null_mut();

    // SAFETY: the pseudo handle of this process and an out-parameter closed below.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return code(last_error(), "OpenProcessToken");
    }

    let owned = crate::sys::Owned(token);
    let number = |class| {
        crate::sys::token_class(owned.0, class)
            .map(|buffer| buffer[0] as u32)
            .map_or("?".to_owned(), |value| value.to_string())
    };
    let mut lines = vec![
        format!("appcontainer={}", number(TokenIsAppContainer)),
        format!("elevated={}", number(TokenElevation)),
        format!("session={}", number(TokenSessionId)),
        // SAFETY: the token above.
        format!("restricted={}", unsafe { IsTokenRestricted(owned.0) } != 0),
    ];

    if let Some(buffer) = crate::sys::token_class(owned.0, TokenIntegrityLevel) {
        // SAFETY: the buffer holds a `TOKEN_MANDATORY_LABEL` the system wrote.
        let sid = unsafe { (*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid };
        // SAFETY: a valid SID inside the buffer.
        let rid = unsafe {
            let count = *GetSidSubAuthorityCount(sid) as u32;

            *GetSidSubAuthority(sid, count - 1)
        };

        lines.push(format!("integrity=0x{rid:X}"));
    }

    if let Some(buffer) = crate::sys::token_class(owned.0, TokenPrivileges) {
        // SAFETY: the buffer holds a `TOKEN_PRIVILEGES` the system wrote; its entries follow the count.
        let (count, first) = unsafe {
            let privileges = buffer.as_ptr().cast::<TOKEN_PRIVILEGES>();

            (
                (*privileges).PrivilegeCount as usize,
                (*privileges).Privileges.as_ptr(),
            )
        };
        let mut names = Vec::new();

        for index in 0..count {
            // SAFETY: `index` is below the count the system wrote.
            let entry = unsafe { *first.add(index) };

            names.push(privilege_name(entry.Luid));
        }

        lines.push(format!("privileges={}", names.join(",")));
    }

    if let Some(buffer) = crate::sys::token_class(owned.0, TokenGroups) {
        // SAFETY: the buffer holds a `TOKEN_GROUPS` the system wrote; its entries follow the count.
        let (count, first) = unsafe {
            let groups = buffer.as_ptr().cast::<TOKEN_GROUPS>();

            ((*groups).GroupCount as usize, (*groups).Groups.as_ptr())
        };
        let mut groups = Vec::new();

        for index in 0..count {
            // SAFETY: `index` is below the count the system wrote.
            let entry = unsafe { *first.add(index) };

            groups.push(format!("{}:0x{:X}", sid_text(entry.Sid), entry.Attributes));
        }

        lines.push(format!("groups={}", groups.join(",")));
    }

    println!("RESULT ok 0 {}", lines.join(" "));

    0
}

fn privilege_name(luid: windows_sys::Win32::Foundation::LUID) -> String {
    use windows_sys::Win32::Security::LookupPrivilegeNameW;

    let mut length = 128u32;
    let mut name = vec![0u16; length as usize];

    // SAFETY: a buffer and its length in characters.
    if unsafe { LookupPrivilegeNameW(ptr::null(), &luid, name.as_mut_ptr(), &mut length) } == 0 {
        return format!("luid{}", luid.LowPart);
    }

    String::from_utf16_lossy(&name[..length as usize])
}
