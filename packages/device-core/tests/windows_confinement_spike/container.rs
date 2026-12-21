//! AppContainer identities: a profile (a registered identity with a folder of its own), or only the SID a name derives to,
//! which needs no registration at all.

use std::ptr;

use windows_sys::Win32::Security::FreeSid;
use windows_sys::Win32::Security::Isolation::{
    CreateAppContainerProfile, DeleteAppContainerProfile, DeriveAppContainerSidFromAppContainerName,
};

use crate::sys::{wide_str, Result, Sid};

/// `HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)`.
const ALREADY_EXISTS: i32 = 0x8007_00B7_u32 as i32;

/// Registers a profile under `name` and returns its SID; an existing one is reused.
pub fn create(name: &str) -> Result<Sid> {
    let mut raw = ptr::null_mut();
    let display = wide_str("Neore confinement spike");

    // SAFETY: NUL-terminated strings, no capabilities, and an out-parameter freed below.
    let status = unsafe {
        CreateAppContainerProfile(
            wide_str(name).as_ptr(),
            display.as_ptr(),
            display.as_ptr(),
            ptr::null(),
            0,
            &mut raw,
        )
    };

    if status == ALREADY_EXISTS {
        return derive(name);
    }

    if status < 0 {
        return Err(format!(
            "CreateAppContainerProfile: HRESULT 0x{:08X}",
            status as u32
        ));
    }

    let sid = Sid::copy_of(raw);

    // SAFETY: allocated by the call above, freed once.
    unsafe { FreeSid(raw) };

    Ok(sid)
}

/// The SID `name` stands for, with nothing registered.
pub fn derive(name: &str) -> Result<Sid> {
    let mut raw = ptr::null_mut();

    // SAFETY: a NUL-terminated string and an out-parameter freed below.
    let status =
        unsafe { DeriveAppContainerSidFromAppContainerName(wide_str(name).as_ptr(), &mut raw) };

    if status < 0 {
        return Err(format!(
            "DeriveAppContainerSidFromAppContainerName: HRESULT 0x{:08X}",
            status as u32
        ));
    }

    let sid = Sid::copy_of(raw);

    // SAFETY: allocated by the call above, freed once.
    unsafe { FreeSid(raw) };

    Ok(sid)
}

/// Removes the profile; the answer is the HRESULT as text.
pub fn delete(name: &str) -> String {
    // SAFETY: a NUL-terminated string.
    let status = unsafe { DeleteAppContainerProfile(wide_str(name).as_ptr()) };

    format!("HRESULT 0x{:08X}", status as u32)
}
