//! The Windows arm of the confinement: asking the machine what it has (the process container, an AppContainer), the container's
//! exports, AppContainer profiles, and the real descriptor store the walk and the journal run on. Nothing here decides; the
//! decision and the logic around these calls are tested without Windows (`mod.rs`, `journal.rs`, `tree.rs`).
//!
//! Every error is a short text with the system's code: no secret and no file content ever goes into one.

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::{mem, ptr};

use windows_sys::Win32::Foundation::{LocalFree, HANDLE};
use windows_sys::Win32::Security::Authorization::ConvertSecurityDescriptorToStringSecurityDescriptorW;
use windows_sys::Win32::Security::Isolation::{
    CreateAppContainerProfile, DeleteAppContainerProfile, DeriveAppContainerSidFromAppContainerName,
};
use windows_sys::Win32::Security::{
    FreeSid, GetKernelObjectSecurity, SetKernelObjectSecurity, DACL_SECURITY_INFORMATION,
    OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    READ_CONTROL, WRITE_DAC,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegGetValueW, RegOpenKeyExW, HKEY_LOCAL_MACHINE, KEY_READ, RRF_NOEXPAND,
    RRF_RT_REG_DWORD, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
};
use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;

use super::journal::{Edit, Seen, Store};
use super::tree::{Facts, Tree};
use super::{Build, ContainerProbe};
use crate::winsys::{
    describe, last_error, wide_os, wide_ptr_to_string, wide_str, Descriptor, Owned, Sid,
};

type Result<T> = std::result::Result<T, String>;

fn hresult(status: i32) -> String {
    format!("HRESULT 0x{:08X}", status as u32)
}

// ─── The process container ────────────────────────────────────────────────────────────────────────────────────────────

type Create = unsafe extern "system" fn(*const c_void, u32, u32, *mut HANDLE) -> i32;
type Close = unsafe extern "system" fn(HANDLE);
type Query = unsafe extern "system" fn(*mut u64) -> i32;
type Version = unsafe extern "system" fn(u32, *mut u8, *mut u32) -> i32;

/// A process security environment made by [`ContainerApi::create`]: the handle the process attribute names.
pub struct Environment(HANDLE);

impl Environment {
    pub fn handle(&self) -> HANDLE {
        self.0
    }
}

/// The four exports of `processmodel.dll`, loaded from the system folder only. A machine without the library (a server image)
/// or without an export has no Tier A; the answer says which.
pub struct ContainerApi {
    create: Create,
    close: Close,
    query: Query,
    version: Version,
}

impl ContainerApi {
    pub fn load() -> Result<ContainerApi> {
        // SAFETY: a NUL-terminated name; the search is limited to the system folder.
        let module = unsafe {
            LoadLibraryExW(
                wide_str("processmodel.dll").as_ptr(),
                ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };

        if module.is_null() {
            return Err(format!(
                "processmodel.dll did not load: {}",
                describe(last_error())
            ));
        }

        let export = |name: &'static [u8]| {
            // SAFETY: a loaded module and a NUL-terminated name.
            unsafe { GetProcAddress(module, name.as_ptr()) }.ok_or_else(|| {
                format!(
                    "{} is missing",
                    String::from_utf8_lossy(&name[..name.len() - 1])
                )
            })
        };
        let create = export(b"CreateProcessSecurityEnvironment\0")?;
        let close = export(b"CloseProcessSecurityEnvironment\0")?;
        let query = export(b"QueryProcessSecurityEnvironmentSupport\0")?;
        let version = export(b"IsProcessSecurityEnvironmentVersionSupported\0")?;

        // SAFETY: the documented signatures of the four exports.
        unsafe {
            Ok(ContainerApi {
                create: mem::transmute::<unsafe extern "system" fn() -> isize, Create>(create),
                close: mem::transmute::<unsafe extern "system" fn() -> isize, Close>(close),
                query: mem::transmute::<unsafe extern "system" fn() -> isize, Query>(query),
                version: mem::transmute::<unsafe extern "system" fn() -> isize, Version>(version),
            })
        }
    }

    /// What this system's container supports (a bit word; bit 0 is the file deny list).
    pub fn support(&self) -> Result<u64> {
        let mut flags = 0u64;
        // SAFETY: an out-parameter.
        let status = unsafe { (self.query)(&mut flags) };

        if status < 0 {
            return Err(format!("the support query failed: {}", hresult(status)));
        }

        Ok(flags)
    }

    /// The highest minor version of specification 1.
    pub fn minor(&self) -> Result<u16> {
        let (mut available, mut minor) = (0u8, 0u32);
        // SAFETY: two out-parameters.
        let status = unsafe { (self.version)(1, &mut available, &mut minor) };

        if status < 0 || available == 0 {
            return Err(format!(
                "specification version 1 is not available ({}, available {available})",
                hresult(status)
            ));
        }

        Ok(minor as u16)
    }

    /// The environment for `spec`; it is closed with [`ContainerApi::close`].
    pub fn create(&self, spec: &[u8]) -> Result<Environment> {
        let mut environment: HANDLE = ptr::null_mut();
        // SAFETY: the specification's bytes and length, no flags, and an out-parameter.
        let status =
            unsafe { (self.create)(spec.as_ptr().cast(), spec.len() as u32, 0, &mut environment) };

        if status < 0 {
            return Err(hresult(status));
        }

        Ok(Environment(environment))
    }

    pub fn close(&self, environment: Environment) {
        // SAFETY: an environment made by `create`, closed once (it is consumed).
        unsafe { (self.close)(environment.0) };
    }
}

const VERSION_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";

fn registry_text(name: &str) -> Option<String> {
    let mut buffer = vec![0u16; 64];
    let mut size = (buffer.len() * 2) as u32;

    // SAFETY: NUL-terminated names and a buffer with its size in bytes.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            wide_str(VERSION_KEY).as_ptr(),
            wide_str(name).as_ptr(),
            RRF_RT_REG_SZ,
            ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };

    (status == 0)
        .then(|| String::from_utf16_lossy(&buffer[..(size as usize / 2).saturating_sub(1)]))
}

fn registry_number(name: &str) -> Option<u32> {
    registry_number_in(VERSION_KEY, name)
}

fn registry_number_in(key: &str, name: &str) -> Option<u32> {
    let mut value = 0u32;
    let mut size = 4u32;

    // SAFETY: NUL-terminated names and a four-byte buffer.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            wide_str(key).as_ptr(),
            wide_str(name).as_ptr(),
            RRF_RT_REG_DWORD,
            ptr::null_mut(),
            ptr::addr_of_mut!(value).cast(),
            &mut size,
        )
    };

    (status == 0).then_some(value)
}

/// Where the system keeps the folders every profile hangs from, as the setting it expands at run time.
const PROFILE_LIST_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList";

/// The kernel's own record of the Windows folder (`C:\Windows`): `%SystemRoot%` is a variable of the process, which a process of the same
/// user can set.
fn windows_folder() -> Result<String> {
    let mut buffer = vec![0u16; 260];

    // SAFETY: a buffer and its length in characters.
    let length =
        unsafe { GetSystemWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;

    if length == 0 || length >= buffer.len() {
        return Err("the Windows folder is not known".into());
    }

    Ok(String::from_utf16_lossy(&buffer[..length]))
}

/// The drive the system is on (`C:`), from [`windows_folder`].
fn system_drive() -> Result<String> {
    windows_folder()?
        .get(..2)
        .filter(|drive| drive.ends_with(':'))
        .map(str::to_owned)
        .ok_or_else(|| "the Windows folder is not on a drive".to_owned())
}

/// A folder of the profile list (`ProfilesDirectory`, `ProgramData`), read **unexpanded** from the machine hive and expanded here with
/// the real system drive only (`winpath::expand_system_drive`): the system's own expansion takes `%SystemDrive%` from the process's
/// environment, which a process of the same user can set (measured: with it set to another drive the system's call failed).
fn profile_list_folder(name: &str) -> Result<PathBuf> {
    let mut buffer = vec![0u16; 520];
    let mut size = (buffer.len() * 2) as u32;

    // SAFETY: NUL-terminated names and a buffer with its size in bytes.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            wide_str(PROFILE_LIST_KEY).as_ptr(),
            wide_str(name).as_ptr(),
            RRF_RT_REG_EXPAND_SZ | RRF_RT_REG_SZ | RRF_NOEXPAND,
            ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };

    if status != 0 {
        return Err(format!(
            "the system's setting {name} could not be read ({status})"
        ));
    }

    let raw = String::from_utf16_lossy(&buffer[..(size as usize / 2).saturating_sub(1)]);

    crate::winpath::expand_system_drive(&raw, &system_drive()?).map(PathBuf::from)
}

/// The folder that holds the home folders (`C:\Users`, or where profiles were relocated to).
pub fn profiles_folder() -> Result<PathBuf> {
    profile_list_folder("ProfilesDirectory")
}

/// The machine's program data folder (`C:\ProgramData`).
pub fn program_data_folder() -> Result<PathBuf> {
    profile_list_folder("ProgramData")
}

/// Where an administrator's policy for the agent lives: the machine's own policy hive, which only an administrator writes (a
/// standard user cannot set it, and no environment variable, setting or file of the person's can). Read each time it is asked, so a
/// change takes effect at the next command.
const POLICY_KEY: &str = r"SOFTWARE\Policies\Neore\Agent";

/// The policy value `HomeFolderGrantExpected` (a DWORD, `1`): the machine carries the entry `neore-host windows-allow-home-folders`
/// makes, so the app counts on it. **Off unless that value is exactly `1`**, which is also what a machine with no policy reads as.
pub fn policy_expects_home_folder_grant() -> bool {
    registry_number_in(POLICY_KEY, "HomeFolderGrantExpected") == Some(1)
}

/// The policy value `NulAccessExpected` (a DWORD, `1`): the machine carries the entry `neore-host windows-allow-nul` makes, so
/// `windows-nul-status` reports a computer without it as one that is out of line. **Off unless that value is exactly `1`.** It changes
/// nothing else: the agent's text follows what the device holds, not this.
pub fn policy_expects_nul_access() -> bool {
    registry_number_in(POLICY_KEY, "NulAccessExpected") == Some(1)
}

/// The system's own folder for its programs (`C:\Windows\System32`), from the kernel's record of the Windows folder and not from an
/// environment variable: where `schtasks.exe` is run from, by its whole path.
pub fn system_folder() -> Result<PathBuf> {
    Ok(PathBuf::from(windows_folder()?).join("System32"))
}

/// Where the task scheduler keeps the name of every task: readable without an administrator, and the same in every language, which the
/// text of `schtasks` is not.
const TASK_TREE: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\TaskCache\Tree";

/// Whether the task scheduler knows a task of this name at the top level: `Some(true)` or `Some(false)`, or `None` when this account may
/// not look (so a caller says "cannot tell", never "absent").
pub fn task_registered(name: &str) -> Result<Option<bool>> {
    let mut key = ptr::null_mut();

    // SAFETY: NUL-terminated names and an out-parameter closed below.
    let status = unsafe {
        RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            wide_str(&format!(r"{TASK_TREE}\{name}")).as_ptr(),
            0,
            KEY_READ,
            &mut key,
        )
    };

    match status {
        0 => {
            // SAFETY: a key opened above, closed once.
            unsafe { RegCloseKey(key) };

            Ok(Some(true))
        }
        2 | 3 => Ok(Some(false)),
        5 => Ok(None),
        other => Err(format!(
            "the task scheduler's list could not be read ({other})"
        )),
    }
}

/// The `NUL` device's discretionary list, read and set through a handle to `\\.\NUL` (the same object as `\Device\Null`). The list is
/// read as `DACL_SECURITY_INFORMATION` only: no owner, group or label, which the text helpers would take for entries. Reading needs
/// `READ_CONTROL`, which Everyone has on the device; writing needs `WRITE_DAC`, which an elevated administrator has.
pub struct NulDevice;

const NUL_PATH: &str = r"\\.\NUL";

impl super::nul_access::Device for NulDevice {
    fn dacl(&self) -> Result<String> {
        dacl_text(open(Path::new(NUL_PATH), READ_CONTROL)?.0)
    }

    fn replace(&self, expected: &str, text: &str) -> Result<String> {
        let handle = open(Path::new(NUL_PATH), READ_CONTROL | WRITE_DAC)?;

        if dacl_text(handle.0)? != expected {
            return Err("the NUL device's permissions changed while they were being read".into());
        }

        set_dacl_text(handle.0, text)?;

        dacl_text(handle.0)
    }
}

/// Whether this account may change the permissions of `path` (it can open it for `WRITE_DAC`). Opening only: nothing is changed.
pub fn can_change_permissions(path: &Path) -> bool {
    open(path, WRITE_DAC).is_ok()
}

fn build() -> Result<Build> {
    let number = registry_text("CurrentBuildNumber")
        .and_then(|text| text.trim().parse().ok())
        .ok_or("the Windows build number could not be read")?;
    let revision = registry_number("UBR").ok_or("the Windows update revision could not be read")?;

    Ok(Build { number, revision })
}

/// Asks the machine every question the choice of Tier A depends on.
pub fn probe_container() -> ContainerProbe {
    let api = ContainerApi::load();

    ContainerProbe {
        library: api.as_ref().map(|_| ()).map_err(Clone::clone),
        build: build(),
        support: api
            .as_ref()
            .map_err(Clone::clone)
            .and_then(ContainerApi::support),
        minor: api
            .as_ref()
            .map_err(Clone::clone)
            .and_then(ContainerApi::minor),
    }
}

// ─── AppContainer profiles ───────────────────────────────────────────────────────────────────────────────────────────

/// Whether this machine can name an AppContainer at all (a name derives to a SID without registering anything). A profile can
/// still fail to register later, which the first command reports; this keeps the decision free of side effects.
pub fn probe_appcontainer() -> Result<()> {
    derive_profile("neore-probe").map(|_| ())
}

fn derive_profile(name: &str) -> Result<Sid> {
    let mut raw = ptr::null_mut();

    // SAFETY: a NUL-terminated string and an out-parameter freed below.
    let status =
        unsafe { DeriveAppContainerSidFromAppContainerName(wide_str(name).as_ptr(), &mut raw) };

    if status < 0 {
        return Err(format!(
            "an AppContainer name could not be derived: {}",
            hresult(status)
        ));
    }

    let sid = Sid::copy_of(raw);

    // SAFETY: allocated by the call above, freed once.
    unsafe { FreeSid(raw) };

    Ok(sid)
}

/// `HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS)`.
const ALREADY_EXISTS: i32 = 0x8007_00B7_u32 as i32;
/// `HRESULT_FROM_WIN32` of `ERROR_FILE_NOT_FOUND` and `ERROR_NOT_FOUND`: a profile that is already gone.
const GONE: [i32; 2] = [0x8007_0002_u32 as i32, 0x8007_0490_u32 as i32];

/// Registers the profile `name` and returns its SID (an existing one of that name is reused).
pub fn create_profile(name: &str) -> Result<Sid> {
    let mut raw = ptr::null_mut();
    let display = wide_str("Neore agent");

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
        return derive_profile(name);
    }

    if status < 0 {
        return Err(format!(
            "the AppContainer profile could not be made: {}",
            hresult(status)
        ));
    }

    let sid = Sid::copy_of(raw);

    // SAFETY: allocated by the call above, freed once.
    unsafe { FreeSid(raw) };

    Ok(sid)
}

/// Removes the profile; one that is not there counts as removed.
pub fn delete_profile(name: &str) -> Result<()> {
    // SAFETY: a NUL-terminated string.
    let status = unsafe { DeleteAppContainerProfile(wide_str(name).as_ptr()) };

    if status >= 0 || GONE.contains(&status) {
        Ok(())
    } else {
        Err(hresult(status))
    }
}

// ─── The real descriptor store ───────────────────────────────────────────────────────────────────────────────────────

/// The real file system for the walk and the journal. Every object is opened without following a link, and a change is made on
/// the handle that was checked.
pub struct Disk;

fn open(path: &Path, access: u32) -> Result<Owned> {
    // SAFETY: a NUL-terminated path; the flags open the object itself (a reparse point is not followed) and allow a folder.
    let handle = unsafe {
        CreateFileW(
            wide_os(path.as_os_str()).as_ptr(),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };

    if handle as isize == -1 {
        return Err(describe(last_error()));
    }

    Ok(Owned(handle))
}

fn facts_of(handle: &Owned) -> Result<Facts> {
    // SAFETY: a zeroed structure the call fills, and an open handle.
    let (info, ok) = unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = mem::zeroed();
        let ok = GetFileInformationByHandle(handle.0, &mut info);

        (info, ok)
    };

    if ok == 0 {
        return Err(format!(
            "the file information could not be read: {}",
            describe(last_error())
        ));
    }

    Ok(Facts {
        reparse: info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0,
        links: info.nNumberOfLinks,
        dir: info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0,
        identity: (
            u64::from(info.dwVolumeSerialNumber),
            u64::from(info.nFileIndexHigh) << 32 | u64::from(info.nFileIndexLow),
        ),
    })
}

/// An open object's descriptor as text, read raw: `GetKernelObjectSecurity` returns what the object stores. The helpers that
/// take a name or call `GetSecurityInfo` mark inherited entries by comparing with the parent's present descriptor, so one
/// object reads differently once its parent has changed (measured); a restore compared that way is not a restore.
fn dacl_text(handle: HANDLE) -> Result<String> {
    security_text(handle, DACL_SECURITY_INFORMATION)
}

/// The owner of `path` as the text the system writes it in (`O:BA`), read raw.
pub fn owner_text(path: &Path) -> Result<String> {
    security_text(open(path, READ_CONTROL)?.0, OWNER_SECURITY_INFORMATION)
}

/// The part of an open object's descriptor that `part` names, as text.
fn security_text(handle: HANDLE, part: u32) -> Result<String> {
    let mut needed = 0u32;

    // SAFETY: the first call only asks how much room the descriptor needs.
    unsafe { GetKernelObjectSecurity(handle, part, ptr::null_mut(), 0, &mut needed) };

    if needed == 0 {
        return Err(format!(
            "the descriptor could not be read: {}",
            describe(last_error())
        ));
    }

    // Eight-byte aligned, as a descriptor is.
    let mut buffer = vec![0u64; (needed as usize).div_ceil(8)];

    // SAFETY: a buffer of at least `needed` bytes and an open handle.
    if unsafe {
        GetKernelObjectSecurity(
            handle,
            part,
            buffer.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(format!(
            "the descriptor could not be read: {}",
            describe(last_error())
        ));
    }

    let mut text: *mut u16 = ptr::null_mut();

    // SAFETY: the descriptor above and an out-parameter freed below.
    let converted = unsafe {
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            buffer.as_ptr() as PSECURITY_DESCRIPTOR,
            1,
            part,
            &mut text,
            ptr::null_mut(),
        )
    };

    if converted == 0 {
        return Err(format!(
            "the descriptor could not be written as text: {}",
            describe(last_error())
        ));
    }

    let result = wide_ptr_to_string(text);

    // SAFETY: allocated by the conversion, freed once.
    unsafe { LocalFree(text.cast()) };

    Ok(result)
}

/// Sets the descriptor from text on the handle: no inheritance is run again.
fn set_dacl_text(handle: HANDLE, text: &str) -> Result<()> {
    let descriptor = Descriptor::from_sddl(text)?;

    // SAFETY: an open handle with `WRITE_DAC` and a descriptor that lives through the call.
    let set =
        unsafe { SetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, descriptor.as_ptr()) };

    if set == 0 {
        return Err(format!(
            "the descriptor could not be set: {}",
            describe(last_error())
        ));
    }

    Ok(())
}

impl Tree for Disk {
    fn facts(&self, path: &Path) -> Result<Facts> {
        facts_of(&open(path, FILE_READ_ATTRIBUTES)?)
    }

    fn children(&self, path: &Path) -> Result<Vec<PathBuf>> {
        std::fs::read_dir(path)
            .map_err(|error| error.to_string())?
            .map(|entry| {
                entry
                    .map(|entry| entry.path())
                    .map_err(|error| error.to_string())
            })
            .collect()
    }
}

impl Disk {
    fn seen_of(handle: &Owned) -> Result<Seen> {
        Ok(Seen {
            facts: facts_of(handle)?,
            dacl: dacl_text(handle.0)?,
        })
    }
}

impl Store for Disk {
    fn seen(&self, path: &Path) -> Result<Seen> {
        Disk::seen_of(&open(path, READ_CONTROL | FILE_READ_ATTRIBUTES)?)
    }

    fn edit(
        &self,
        path: &Path,
        decide: &mut dyn FnMut(&Seen) -> Result<Edit>,
    ) -> Result<Option<String>> {
        // Looked at with the right to read only: an object the account may not change (a drive root, `C:\Users`) is looked at, and
        // left, without any failure.
        let seen = Disk::seen_of(&open(path, READ_CONTROL | FILE_READ_ATTRIBUTES)?)?;
        let (text, exact) = match decide(&seen)? {
            Edit::Leave => return Ok(None),
            Edit::Set(text) => (text, false),
            Edit::Restore(text) => (text, true),
        };
        // Opened again to write, and looked at again: the object must still be what `decide` judged.
        let handle = open(path, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES)?;

        if Disk::seen_of(&handle)? != seen {
            return Err("it changed while it was being looked at".into());
        }

        set_dacl_text(handle.0, &text)?;

        let mut now = dacl_text(handle.0)?;

        // The auto-inherited flag is not kept unless the request for it comes with the descriptor: for a put-back, ask once more
        // that way.
        if exact && now != text {
            if let Some(rest) = text.strip_prefix("D:") {
                set_dacl_text(handle.0, &format!("D:AR{rest}"))?;

                now = dacl_text(handle.0)?;
            }
        }

        Ok(Some(now))
    }

    fn exists(&self, path: &Path) -> bool {
        open(path, FILE_READ_ATTRIBUTES).is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;
    use crate::winconfine::dacl;
    use crate::winconfine::journal::Journal;

    #[test]
    fn a_sid_parses_and_reads_back_as_text() {
        let sid = Sid::parse("S-1-15-3-1").unwrap();

        assert_eq!(sid.text(), "S-1-15-3-1");
        assert!(Sid::parse("not a sid").is_err());
    }

    #[test]
    fn the_container_probe_answers_every_question_and_never_panics() {
        let probe = probe_container();

        // Whatever the runner is, the build is one the system reports, and a machine without the library says so in every answer.
        assert!(probe.build.is_ok(), "{:?}", probe.build);

        if probe.library.is_err() {
            assert!(probe.support.is_err() && probe.minor.is_err());
        }

        eprintln!("PROBE {probe:?}");
    }

    #[test]
    fn an_appcontainer_name_derives_to_a_sid_in_the_appcontainer_authority() {
        probe_appcontainer().unwrap();

        let sid = derive_profile("neore-probe").unwrap().text();

        assert!(sid.starts_with("S-1-15-2-"), "{sid}");
        assert_eq!(derive_profile("neore-probe").unwrap().text(), sid);
    }

    #[test]
    fn the_real_store_sees_a_hard_link_and_a_folder() {
        let dir = TestDir::new("winconfine-win-facts").canonical();
        let file = dir.path().join("a.txt");

        std::fs::write(&file, "a").unwrap();

        let single = Disk.facts(&file).unwrap();

        assert_eq!(
            (single.dir, single.reparse, single.links),
            (false, false, 1)
        );

        std::fs::hard_link(&file, dir.path().join("b.txt")).unwrap();

        assert_eq!(Disk.facts(&file).unwrap().links, 2);
        assert!(Disk.facts(dir.path()).unwrap().dir);
        assert_eq!(Disk.children(dir.path()).unwrap().len(), 2);
    }

    #[test]
    fn the_identity_follows_the_file_and_not_its_name() {
        let dir = TestDir::new("winconfine-win-identity").canonical();
        let (first, second, spare) = (
            dir.path().join("first.txt"),
            dir.path().join("second.txt"),
            dir.path().join("spare.txt"),
        );

        std::fs::write(&first, "1").unwrap();
        std::fs::write(&second, "2").unwrap();

        let (one, two) = (
            Disk.facts(&first).unwrap().identity,
            Disk.facts(&second).unwrap().identity,
        );

        assert_ne!(one, two);

        // The names are swapped: each name now leads to the other file.
        std::fs::rename(&first, &spare).unwrap();
        std::fs::rename(&second, &first).unwrap();
        std::fs::rename(&spare, &second).unwrap();

        assert_eq!(Disk.facts(&first).unwrap().identity, two);
        assert_eq!(Disk.facts(&second).unwrap().identity, one);

        // A hard link is the same file: the identity is shared, and the count says so.
        let linked = dir.path().join("linked.txt");

        std::fs::hard_link(&first, &linked).unwrap();

        assert_eq!(Disk.facts(&linked).unwrap().identity, two);
        assert_eq!(Disk.facts(&linked).unwrap().links, 2);
    }

    #[test]
    fn an_edit_that_leaves_an_object_alone_changes_nothing_and_one_that_sets_it_reads_back() {
        let dir = TestDir::new("winconfine-win-edit").canonical();
        let file = dir.path().join("a.txt");

        std::fs::write(&file, "a").unwrap();

        let before = Disk.dacl(&file).unwrap();

        assert_eq!(Disk.edit(&file, &mut |_| Ok(Edit::Leave)).unwrap(), None);
        assert_eq!(Disk.dacl(&file).unwrap(), before);

        // An edit whose decision fails writes nothing either.
        assert!(Disk.edit(&file, &mut |_| Err("no".into())).is_err());
        assert_eq!(Disk.dacl(&file).unwrap(), before);

        // Setting an entry reads back as what the object now holds, and putting the original back reads back as it was.
        let sid = derive_profile("neore-edit-test").unwrap().text();
        let added = dacl::with_ace(&before, &sid, 0x1200a9, false).unwrap();
        let read_back = Disk
            .edit(&file, &mut |_| Ok(Edit::Set(added.clone())))
            .unwrap()
            .unwrap();

        assert!(dacl::names(&read_back, &sid), "{read_back}");

        let restored = Disk
            .edit(&file, &mut |_| Ok(Edit::Restore(before.clone())))
            .unwrap()
            .unwrap();

        assert_eq!(restored, before);
    }

    #[test]
    fn a_grant_by_a_walk_and_its_recovery_leave_every_descriptor_as_it_was() {
        let dir = TestDir::new("winconfine-win-journal").canonical();
        let root = dir.path().join("work");

        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("a.txt"), "a").unwrap();
        std::fs::write(root.join("sub/b.txt"), "b").unwrap();
        std::fs::write(dir.path().join("outside.txt"), "o").unwrap();
        std::fs::hard_link(dir.path().join("outside.txt"), root.join("linked.txt")).unwrap();

        let paths = [
            root.clone(),
            root.join("a.txt"),
            root.join("sub"),
            root.join("sub/b.txt"),
            root.join("linked.txt"),
            dir.path().join("outside.txt"),
        ];
        let read = |paths: &[PathBuf]| -> Vec<String> {
            paths.iter().map(|path| Disk.dacl(path).unwrap()).collect()
        };
        let before = read(&paths);
        let sid = derive_profile("neore-journal-test").unwrap().text();
        let journal = dir.path().join("journal.json");
        let granted = Journal::open(&journal)
            .unwrap()
            .grant(&Disk, &root, &sid, 0x1301BF, 1000, |_| {})
            .unwrap();

        assert!(granted.failed.is_empty(), "{:?}", granted.failed);
        assert_eq!(granted.changed, 4);
        // The file with two names is left out, and its other name (outside) is untouched.
        assert_eq!(granted.skipped.len(), 1);
        assert!(dacl::names(
            &Disk.dacl(&root.join("sub/b.txt")).unwrap(),
            &sid
        ));
        assert!(!dacl::names(
            &Disk.dacl(&dir.path().join("outside.txt")).unwrap(),
            &sid
        ));
        assert!(!dacl::names(
            &Disk.dacl(&root.join("linked.txt")).unwrap(),
            &sid
        ));

        // A file made while the grant stands inherits the entry; recovery cleans it.
        std::fs::write(root.join("new.txt"), "n").unwrap();
        assert!(dacl::names(
            &Disk.dacl(&root.join("new.txt")).unwrap(),
            &sid
        ));

        let report = Journal::recover(&journal, &Disk, &|_| Ok(())).unwrap();

        assert_eq!(report.failures, 0, "{:?}", report.lines);
        assert_eq!(read(&paths), before);
        assert!(!dacl::names(
            &Disk.dacl(&root.join("new.txt")).unwrap(),
            &sid
        ));
    }
}
