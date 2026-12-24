//! The person's user-level config file, read only when it can be trusted: judged on the opened handle, never on a path
//! looked at before the open, and read from that same handle.
//!
//! - Unix: a regular file, owned by the user the agent runs as, that neither the group nor anyone else can write. It
//!   may be read by others: it holds no secret, so a 0644 file or a link to one works. On macOS an extended entry that
//!   lets anyone else write counts as well.
//! - Windows: a regular file whose owner is the person (or the Administrators group, which owns what an elevated
//!   process creates) and whose access list gives nobody else the right to change its contents, its access list or its
//!   owner, or to delete it. The person, `SYSTEM` and the Administrators group may.

use std::fs::File;
use std::io::Read;

/// The longest config file the agent reads.
const MAX_FILE_BYTES: u64 = 64 * 1024;

/// The bytes of the file at `path`, or `Ok(None)` when there is no such file. The file is opened without waiting on a
/// pipe (a FIFO in its place would block the open forever), refused unless it is a regular file the person alone can
/// change, and read once, up to the size limit.
pub fn read(path: &std::path::Path) -> Result<Option<Vec<u8>>, String> {
    let mut options = std::fs::OpenOptions::new();

    options.read(true);

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;

        options.custom_flags(libc::O_NONBLOCK);
    }

    let mut file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("the user-level config file cannot be opened".into()),
    };
    let metadata = file
        .metadata()
        .map_err(|_| "the user-level config file cannot be examined".to_owned())?;

    if !metadata.is_file() {
        return Err("the user-level config file is not a regular file".into());
    }

    check_access(&file, &metadata)?;

    let mut bytes = Vec::new();

    (&mut file)
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "the user-level config file cannot be read".to_owned())?;

    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("the user-level config file is too large".into());
    }

    Ok(Some(bytes))
}

#[cfg(unix)]
fn check_access(file: &File, metadata: &std::fs::Metadata) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;

    // SAFETY: `geteuid` takes no argument and cannot fail.
    if metadata.uid() != unsafe { libc::geteuid() } {
        return Err("the user-level config file is not owned by the user running the agent".into());
    }

    if metadata.mode() & 0o022 != 0 {
        return Err(
            "the user-level config file can be written by its group or by everyone; run chmod 600 on it".into(),
        );
    }

    #[cfg(target_os = "macos")]
    mac_acl::check(file)?;
    #[cfg(not(target_os = "macos"))]
    let _ = file;

    Ok(())
}

/// The extended access list of a macOS file: its mode bits can say 0600 while an entry lets everyone write.
#[cfg(target_os = "macos")]
mod mac_acl {
    use std::ffi::{c_int, c_uint, c_void};
    use std::fs::File;
    use std::os::fd::AsRawFd;

    const ACL_TYPE_EXTENDED: c_uint = 0x100;
    const ACL_FIRST_ENTRY: c_int = 0;
    const ACL_NEXT_ENTRY: c_int = -1;
    const ACL_EXTENDED_ALLOW: c_uint = 1;
    const ID_TYPE_UID: c_int = 0;

    /// `ACL_WRITE_DATA`, `ACL_DELETE`, `ACL_APPEND_DATA`, `ACL_DELETE_CHILD`, `ACL_WRITE_ATTRIBUTES`,
    /// `ACL_WRITE_EXTATTRIBUTES`, `ACL_WRITE_SECURITY` and `ACL_CHANGE_OWNER`.
    const CHANGE: u64 = 1 << 2 | 1 << 4 | 1 << 5 | 1 << 6 | 1 << 8 | 1 << 10 | 1 << 12 | 1 << 13;

    extern "C" {
        fn acl_get_fd_np(fd: c_int, kind: c_uint) -> *mut c_void;
        fn acl_get_entry(acl: *mut c_void, which: c_int, entry: *mut *mut c_void) -> c_int;
        fn acl_get_tag_type(entry: *mut c_void, tag: *mut c_uint) -> c_int;
        fn acl_get_permset_mask_np(entry: *mut c_void, mask: *mut u64) -> c_int;
        fn acl_get_qualifier(entry: *mut c_void) -> *mut c_void;
        fn acl_free(object: *mut c_void) -> c_int;
        fn mbr_uuid_to_id(uuid: *const u8, id: *mut u32, kind: *mut c_int) -> c_int;
    }

    /// Refuses an entry that allows anyone but the owner to change the file. Entries that only deny, or only allow
    /// reading, do not matter.
    pub fn check(file: &File) -> Result<(), String> {
        // SAFETY: the descriptor is open for the call.
        let acl = unsafe { acl_get_fd_np(file.as_raw_fd(), ACL_TYPE_EXTENDED) };

        if acl.is_null() {
            // No extended list (ENOENT), or a volume that has none to give (ENOTSUP): the mode bits are all there is.
            return match std::io::Error::last_os_error().raw_os_error() {
                Some(libc::ENOENT | libc::ENOTSUP | libc::EINVAL) => Ok(()),
                _ => {
                    Err("the user-level config file has an access list that cannot be read".into())
                }
            };
        }

        let verdict = judge(acl);

        // SAFETY: `acl` came from `acl_get_fd_np`.
        unsafe { acl_free(acl) };

        verdict
    }

    fn judge(acl: *mut c_void) -> Result<(), String> {
        // SAFETY: `geteuid` takes no argument and cannot fail.
        let me = unsafe { libc::geteuid() };
        let mut which = ACL_FIRST_ENTRY;

        loop {
            let mut entry: *mut c_void = std::ptr::null_mut();

            // SAFETY: `acl` is a live list; `entry` is written on success.
            if unsafe { acl_get_entry(acl, which, &mut entry) } != 0 {
                return Ok(());
            }

            which = ACL_NEXT_ENTRY;

            let (mut tag, mut mask) = (0 as c_uint, 0u64);

            // SAFETY: `entry` is a live entry of `acl`.
            let known = unsafe {
                acl_get_tag_type(entry, &mut tag) == 0
                    && acl_get_permset_mask_np(entry, &mut mask) == 0
            };

            if !known {
                return Err(
                    "the user-level config file has an access list that cannot be read".into(),
                );
            }

            if tag != ACL_EXTENDED_ALLOW || mask & CHANGE == 0 {
                continue;
            }

            // SAFETY: the qualifier of an entry is a 16-byte identifier, freed below.
            let qualifier = unsafe { acl_get_qualifier(entry) };
            let (mut id, mut kind) = (0u32, 0 as c_int);
            let owner = !qualifier.is_null()
                // SAFETY: `qualifier` points at the 16 bytes of a `guid_t`.
                && unsafe { mbr_uuid_to_id(qualifier as *const u8, &mut id, &mut kind) } == 0
                && kind == ID_TYPE_UID
                && id == me;

            if !qualifier.is_null() {
                // SAFETY: `qualifier` came from `acl_get_qualifier`.
                unsafe { acl_free(qualifier) };
            }

            if !owner {
                return Err(
                    "the user-level config file has an access list entry that lets someone else change it".into(),
                );
            }
        }
    }
}

#[cfg(windows)]
fn check_access(file: &File, _metadata: &std::fs::Metadata) -> Result<(), String> {
    windows_acl::check(file)
}

#[cfg(windows)]
mod windows_acl {
    use std::ffi::c_void;
    use std::fs::File;
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Foundation::{
        CloseHandle, LocalFree, ERROR_SUCCESS, GENERIC_ALL, GENERIC_WRITE, HANDLE,
    };
    use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        AclSizeInformation, CreateWellKnownSid, EqualSid, GetAce, GetAclInformation, GetLengthSid,
        GetTokenInformation, TokenUser, WinBuiltinAdministratorsSid, WinLocalSystemSid,
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
        OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SECURITY_MAX_SID_SIZE, TOKEN_QUERY,
        TOKEN_USER, WELL_KNOWN_SID_TYPE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_APPEND_DATA, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, FILE_WRITE_EA, WRITE_DAC,
        WRITE_OWNER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    const ACCESS_DENIED_ACE_TYPE: u8 = 1;

    /// What lets a principal change the file or take it over: write or append data, extended attributes and attributes,
    /// delete, change the access list, change the owner, and the generic write and all rights.
    const CHANGE: u32 = FILE_WRITE_DATA
        | FILE_APPEND_DATA
        | FILE_WRITE_EA
        | FILE_WRITE_ATTRIBUTES
        | DELETE
        | WRITE_DAC
        | WRITE_OWNER
        | GENERIC_WRITE
        | GENERIC_ALL;

    /// A security identifier held in memory of our own.
    struct Sid(Vec<u8>);

    impl Sid {
        fn well_known(kind: WELL_KNOWN_SID_TYPE) -> Option<Sid> {
            let mut buffer = vec![0u8; SECURITY_MAX_SID_SIZE as usize];
            let mut size = buffer.len() as u32;

            // SAFETY: the buffer is `size` bytes and the domain is not asked for.
            let made = unsafe {
                CreateWellKnownSid(
                    kind,
                    std::ptr::null_mut(),
                    buffer.as_mut_ptr().cast(),
                    &mut size,
                )
            };

            (made != 0).then_some(Sid(buffer))
        }

        fn as_psid(&self) -> PSID {
            self.0.as_ptr() as PSID
        }
    }

    fn same(left: PSID, right: PSID) -> bool {
        // SAFETY: both point at valid security identifiers that outlive the call.
        unsafe { EqualSid(left, right) != 0 }
    }

    /// The user the agent runs as.
    fn current_user() -> Option<Sid> {
        let mut token: HANDLE = std::ptr::null_mut();

        // SAFETY: the current process pseudo-handle is always valid; `token` is closed below.
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return None;
        }

        let mut needed = 0u32;

        // SAFETY: a first call with no buffer only reports the size needed.
        unsafe { GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed) };

        let mut buffer = vec![0u8; needed as usize];
        // SAFETY: the buffer is `needed` bytes.
        let read = unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        };

        // SAFETY: `token` came from `OpenProcessToken`.
        unsafe { CloseHandle(token) };

        if read == 0 || buffer.len() < std::mem::size_of::<TOKEN_USER>() {
            return None;
        }

        // SAFETY: a successful read left a `TOKEN_USER` at the start of the buffer.
        let user = unsafe { &*(buffer.as_ptr() as *const TOKEN_USER) };
        let sid = user.User.Sid;

        // SAFETY: the identifier is valid for as long as `buffer` is, and `GetLengthSid` says how long it is.
        let copy =
            unsafe { std::slice::from_raw_parts(sid as *const u8, GetLengthSid(sid) as usize) }
                .to_vec();

        Some(Sid(copy))
    }

    pub fn check(file: &File) -> Result<(), String> {
        let refuse = |why: &str| Err(format!("the user-level config file {why}"));
        let mut owner: PSID = std::ptr::null_mut();
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();

        // SAFETY: the handle is open for the call; the descriptor it returns is freed below.
        let status = unsafe {
            GetSecurityInfo(
                file.as_raw_handle() as HANDLE,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner,
                std::ptr::null_mut(),
                &mut dacl,
                std::ptr::null_mut(),
                &mut descriptor,
            )
        };

        if status != ERROR_SUCCESS {
            return refuse("has an access list that cannot be read");
        }

        let result = judge(owner, dacl);

        // SAFETY: the descriptor was allocated by `GetSecurityInfo`.
        unsafe { LocalFree(descriptor as *mut c_void) };

        match result {
            Ok(()) => Ok(()),
            Err(why) => refuse(why),
        }
    }

    fn judge(owner: PSID, dacl: *mut ACL) -> Result<(), &'static str> {
        let person =
            current_user().ok_or("cannot be judged: the user running the agent is unknown")?;
        let administrators =
            Sid::well_known(WinBuiltinAdministratorsSid).ok_or("cannot be judged")?;
        let system = Sid::well_known(WinLocalSystemSid).ok_or("cannot be judged")?;
        let trusted = [person.as_psid(), administrators.as_psid(), system.as_psid()];

        if owner.is_null()
            || !(same(owner, person.as_psid()) || same(owner, administrators.as_psid()))
        {
            return Err("is not owned by the user running the agent");
        }

        // No access list at all gives everyone full access.
        if dacl.is_null() {
            return Err("has no access list, so everyone can change it");
        }

        let mut size = ACL_SIZE_INFORMATION {
            AceCount: 0,
            AclBytesInUse: 0,
            AclBytesFree: 0,
        };

        // SAFETY: `size` is the structure the information class asks for.
        let read = unsafe {
            GetAclInformation(
                dacl,
                (&mut size as *mut ACL_SIZE_INFORMATION).cast(),
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                AclSizeInformation,
            )
        };

        if read == 0 {
            return Err("has an access list that cannot be read");
        }

        for index in 0..size.AceCount {
            let mut entry: *mut c_void = std::ptr::null_mut();

            // SAFETY: `index` is below the entry count the list reported.
            if unsafe { GetAce(dacl, index, &mut entry) } == 0 || entry.is_null() {
                return Err("has an access list that cannot be read");
            }

            // SAFETY: every entry starts with its header.
            let header = unsafe { &*(entry as *const ACE_HEADER) };

            match header.AceType {
                // A refusal can only narrow what the entries that allow give.
                ACCESS_DENIED_ACE_TYPE => {}
                ACCESS_ALLOWED_ACE_TYPE => {
                    // SAFETY: an allow entry is an `ACCESS_ALLOWED_ACE`; its identifier starts at `SidStart`.
                    let allowed = unsafe { &*(entry as *const ACCESS_ALLOWED_ACE) };
                    let sid = std::ptr::addr_of!(allowed.SidStart) as PSID;

                    if allowed.Mask & CHANGE != 0 && !trusted.iter().any(|known| same(sid, *known))
                    {
                        return Err("can be changed by someone other than its owner");
                    }
                }
                _ => return Err("has an access rule this check cannot judge"),
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    #[test]
    fn a_missing_file_is_none_and_a_big_one_is_refused() {
        let dir = TestDir::new("trusted-config-size").canonical();
        let file = dir.join("agent.json");

        assert_eq!(read(&file), Ok(None));

        std::fs::write(&file, "x".repeat(MAX_FILE_BYTES as usize)).unwrap();
        assert!(read(&file).is_ok_and(|bytes| bytes.is_some()));

        std::fs::write(&file, "x".repeat(MAX_FILE_BYTES as usize + 1)).unwrap();
        assert!(read(&file).unwrap_err().contains("too large"));
    }

    #[cfg(unix)]
    #[test]
    fn a_file_others_can_write_is_refused_one_they_can_only_read_is_not_and_a_pipe_does_not_hang() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TestDir::new("trusted-config-mode").canonical();
        let file = dir.join("agent.json");
        let set =
            |mode| std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode)).unwrap();

        std::fs::write(&file, "{}").unwrap();

        for mode in [0o666, 0o620, 0o602] {
            set(mode);

            let reason = read(&file).unwrap_err();

            assert!(reason.contains("can be written"), "{mode:o}: {reason}");
        }

        // It holds no secret: a file others may read works.
        for mode in [0o600, 0o644] {
            set(mode);
            assert_eq!(read(&file), Ok(Some(b"{}".to_vec())), "{mode:o}");
        }

        // A pipe in its place is refused without waiting for a writer.
        std::fs::remove_file(&file).unwrap();

        let fifo = std::ffi::CString::new(file.to_str().unwrap()).unwrap();

        // SAFETY: a valid NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert!(read(&file).unwrap_err().contains("not a regular file"));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_good_file_is_followed_and_judged_by_what_it_leads_to() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TestDir::new("trusted-config-link").canonical();
        let (real, link) = (dir.join("real.json"), dir.join("agent.json"));

        std::fs::write(&real, "{}").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(read(&link).is_ok_and(|bytes| bytes.is_some()));

        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(read(&link).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_entry_that_lets_everyone_write_refuses_the_file_though_its_mode_is_600() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;

        let dir = TestDir::new("trusted-config-acl").canonical();
        let file = dir.join("agent.json");
        let chmod = |args: &[&str]| {
            let out = Command::new("chmod")
                .args(args)
                .arg(&file)
                .output()
                .unwrap();

            assert!(out.status.success(), "{out:?}");
        };

        std::fs::write(&file, "{}").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(
            read(&file).is_ok_and(|bytes| bytes.is_some()),
            "the control"
        );

        // Entries that only read, or only deny, change nothing.
        chmod(&["+a", "everyone allow read"]);
        chmod(&["+a", "everyone deny write"]);
        assert!(
            read(&file).is_ok(),
            "an entry that does not let anyone write"
        );

        // The owner's own entry is no one else.
        let me = std::env::var("USER").unwrap();

        chmod(&["+a", &format!("user:{me} allow write")]);
        assert!(read(&file).is_ok(), "an entry for the owner");

        chmod(&["+a", "everyone allow write,append"]);

        let reason = read(&file).unwrap_err();

        assert!(reason.contains("lets someone else change"), "{reason}");
    }

    #[cfg(windows)]
    #[test]
    fn a_file_only_its_owner_can_change_is_trusted_and_one_that_everyone_can_write_is_not() {
        use std::process::Command;

        let dir = TestDir::new("trusted-config-acl").canonical();
        let file = dir.join("agent.json");

        std::fs::write(&file, "{}").unwrap();

        // The access list a new file inherits from the person's own folders.
        assert!(read(&file).is_ok_and(|bytes| bytes.is_some()));

        // `*S-1-1-0` is Everyone, `(W)` is write.
        let granted = Command::new("icacls")
            .arg(&file)
            .args(["/grant", "*S-1-1-0:(W)"])
            .output()
            .unwrap();

        assert!(granted.status.success(), "{granted:?}");

        let reason = read(&file).unwrap_err();

        assert!(reason.contains("changed by someone other"), "{reason}");
    }
}
