//! Tier A: whether the operating system's own process container is there. Nothing here starts a container: it reads the build,
//! looks for the system library that holds the container's exports, asks those exports what they support, and (where a
//! Windows Sandbox command exists) asks it. Every failure is written down verbatim, since "not available on this runner" is the
//! result Tier A most likely has on a hosted server image.

use std::time::Duration;

use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows_sys::Win32::System::Registry::{
    RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
};

use crate::report::fact;
use crate::sys::{describe, last_error, wide_str};

const TIER: &str = "A os container";
const KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";

fn registry_text(name: &str) -> String {
    let mut buffer = vec![0u16; 256];
    let mut size = (buffer.len() * 2) as u32;

    // SAFETY: NUL-terminated names, a buffer with its size in bytes.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            wide_str(KEY).as_ptr(),
            wide_str(name).as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };

    if status != 0 {
        return format!("<{name}: error {status}>");
    }

    String::from_utf16_lossy(&buffer[..(size as usize / 2).saturating_sub(1)])
}

fn registry_number(name: &str) -> Option<u32> {
    let mut value = 0u32;
    let mut size = 4u32;

    // SAFETY: NUL-terminated names and a four-byte buffer.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            wide_str(KEY).as_ptr(),
            wide_str(name).as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            std::ptr::addr_of_mut!(value).cast(),
            &mut size,
        )
    };

    (status == 0).then_some(value)
}

/// The cumulative update a Windows 11 build needs for the container's file and process policy (its documentation's table:
/// 24H2 and 25H2 `.9278`, 26H2 `.9550`, 26H1 `.2804`).
fn required_update(build: &str) -> Option<u32> {
    match build {
        "26100" | "26200" => Some(9278),
        "26300" => Some(9550),
        "28000" => Some(2804),
        _ => None,
    }
}

pub fn run() {
    let build = registry_text("CurrentBuildNumber");
    let revision = registry_number("UBR");
    let product = registry_text("ProductName");
    let installation = registry_text("InstallationType");
    let edition = registry_text("EditionID");
    let display = registry_text("DisplayVersion");

    fact(
        TIER,
        "os build",
        "HKLM CurrentVersion: CurrentBuildNumber, UBR, ProductName, InstallationType, EditionID, DisplayVersion",
        "",
        &format!("{build}.{} | {product} | {installation} | {edition} | {display}", revision.map_or("?".into(), |n| n.to_string())),
    );

    let verdict = match (required_update(&build), revision) {
        (Some(needed), Some(have)) if have >= needed => {
            format!("yes: {build}.{have} >= {build}.{needed}")
        }
        (Some(needed), Some(have)) => format!("no: {build}.{have} < {build}.{needed}"),
        (None, _) => format!("no: build {build} is not in the supported table"),
        (_, None) => "unknown: no UBR".into(),
    };

    fact(
        TIER,
        "build has the process-isolation update",
        "compare CurrentBuildNumber.UBR with the table",
        "yes",
        &verdict,
    );
    fact(
        TIER,
        "client edition (the plan says a server image is not suitable)",
        "InstallationType",
        "Client",
        &installation,
    );

    // The library that holds the container's exports.
    // SAFETY: a NUL-terminated name; the search is limited to System32.
    let module = unsafe {
        LoadLibraryExW(
            wide_str("processmodel.dll").as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    };

    if module.is_null() {
        fact(
            TIER,
            "load processmodel.dll",
            "LoadLibraryExW(processmodel.dll, SEARCH_SYSTEM32)",
            "loaded",
            &format!("failed: {}", describe(last_error())),
        );
    } else {
        fact(
            TIER,
            "load processmodel.dll",
            "LoadLibraryExW(processmodel.dll, SEARCH_SYSTEM32)",
            "loaded",
            "loaded",
        );

        let export = |name: &str| {
            let mut bytes = name.as_bytes().to_vec();

            bytes.push(0);

            // SAFETY: a loaded module and a NUL-terminated name.
            unsafe { GetProcAddress(module, bytes.as_ptr()) }
        };

        for name in [
            "CreateProcessSecurityEnvironment",
            "QueryProcessSecurityEnvironmentSupport",
            "IsProcessSecurityEnvironmentVersionSupported",
            "CloseProcessSecurityEnvironment",
        ] {
            fact(
                TIER,
                &format!("export {name}"),
                "GetProcAddress",
                "present",
                if export(name).is_some() {
                    "present"
                } else {
                    "missing"
                },
            );
        }

        type Query = unsafe extern "system" fn(*mut u64) -> i32;
        type Version = unsafe extern "system" fn(u32, *mut u8, *mut u32) -> i32;

        if let Some(function) = export("QueryProcessSecurityEnvironmentSupport") {
            // SAFETY: the documented signature of the export (an HRESULT and a 64-bit flag word).
            let query: Query = unsafe { std::mem::transmute(function) };
            let mut flags = 0u64;
            // SAFETY: an out-parameter.
            let status = unsafe { query(&mut flags) };

            fact(
                TIER,
                "QueryProcessSecurityEnvironmentSupport",
                "call the export",
                "HRESULT 0x00000000",
                &format!("HRESULT 0x{:08X}, support flags 0x{flags:X} (bit 0x1 file deny, 0x4 enumerate-only, 0x8 network ingress)", status as u32),
            );
        }

        if let Some(function) = export("IsProcessSecurityEnvironmentVersionSupported") {
            // SAFETY: the documented signature of the export.
            let version: Version = unsafe { std::mem::transmute(function) };

            for major in [1u32, 2] {
                let (mut available, mut minor) = (0u8, 0u32);
                // SAFETY: two out-parameters.
                let status = unsafe { version(major, &mut available, &mut minor) };

                fact(
                    TIER,
                    &format!("IsProcessSecurityEnvironmentVersionSupported({major})"),
                    "call the export",
                    "",
                    &format!(
                        "HRESULT 0x{:08X}, available {available}, highest minor {minor}",
                        status as u32
                    ),
                );
            }
        }
    }

    // Is the API set that names it implemented on this build?
    // SAFETY: a NUL-terminated name and a system library.
    let kernelbase = unsafe {
        LoadLibraryExW(
            wide_str("kernelbase.dll").as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    };

    if !kernelbase.is_null() {
        // SAFETY: a loaded module and a NUL-terminated name.
        let function =
            unsafe { GetProcAddress(kernelbase, c"IsApiSetImplemented".as_ptr().cast()) };

        match function {
            Some(function) => {
                type Implemented = unsafe extern "system" fn(*const u8) -> i32;

                // SAFETY: the documented signature of the export.
                let implemented: Implemented = unsafe {
                    std::mem::transmute::<unsafe extern "system" fn() -> isize, Implemented>(
                        function,
                    )
                };
                // SAFETY: a NUL-terminated API set name.
                let present = unsafe {
                    implemented(
                        c"api-win-appmodel-processmodel~securityenvironment"
                            .as_ptr()
                            .cast(),
                    )
                };

                fact(
                    TIER,
                    "API set api-win-appmodel-processmodel~securityenvironment",
                    "IsApiSetImplemented",
                    "implemented",
                    &if present != 0 {
                        "implemented".to_owned()
                    } else {
                        "not implemented".to_owned()
                    },
                );
            }
            None => fact(
                TIER,
                "IsApiSetImplemented",
                "GetProcAddress",
                "present",
                "missing",
            ),
        }
    }

    windows_sandbox();
}

/// The highest minor version of the container's specification (major 1) this system reports, or why it cannot be asked.
pub fn container_minor() -> std::result::Result<u16, String> {
    type Version = unsafe extern "system" fn(u32, *mut u8, *mut u32) -> i32;

    // SAFETY: a NUL-terminated name; the search is limited to System32.
    let module = unsafe {
        LoadLibraryExW(
            wide_str("processmodel.dll").as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    };

    if module.is_null() {
        return Err(format!("load processmodel.dll: {}", describe(last_error())));
    }

    // SAFETY: a loaded module and a NUL-terminated name.
    let function = unsafe {
        GetProcAddress(
            module,
            c"IsProcessSecurityEnvironmentVersionSupported"
                .as_ptr()
                .cast(),
        )
    }
    .ok_or("the version export is missing")?;
    // SAFETY: the documented signature of the export.
    let version: Version = unsafe { std::mem::transmute(function) };
    let (mut available, mut minor) = (0u8, 0u32);
    // SAFETY: two out-parameters.
    let status = unsafe { version(1, &mut available, &mut minor) };

    if status < 0 || available == 0 {
        return Err(format!(
            "version 1 not available: HRESULT 0x{:08X}, available {available}",
            status as u32
        ));
    }

    Ok(minor as u16)
}

/// The Windows Sandbox command line, where the build has one. Its failure is the fact.
fn windows_sandbox() {
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());

    for name in ["wsb.exe", "WindowsSandbox.exe"] {
        let path = format!(r"{system}\System32\{name}");

        fact(
            TIER,
            &format!("{name} present"),
            &path,
            "",
            &std::path::Path::new(&path).exists().to_string(),
        );
    }

    let wsb = format!(r"{system}\System32\wsb.exe");

    if std::path::Path::new(&wsb).exists() {
        for args in [
            &["list"][..],
            &[
                "start",
                "--config",
                "<Configuration><MemoryInMB>1024</MemoryInMB></Configuration>",
            ][..],
        ] {
            let text = crate::env::capture(&wsb, args, Duration::from_secs(90));

            fact(
                TIER,
                &format!("wsb {}", args[0]),
                &format!("wsb {}", args.join(" ")),
                "",
                &text.replace('\n', " / "),
            );
        }
    }
}
