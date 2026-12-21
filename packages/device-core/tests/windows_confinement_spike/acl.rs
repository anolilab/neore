//! A grant that is made by walking the tree, one object at a time, instead of by the system's propagation. Each object is
//! opened without following a link, refused when it is a reparse point or a file with more than one name, has its original
//! DACL recorded (the whole tree, in the journal, before the first change), and gets the new DACL set directly on the open
//! handle, which does not run inheritance again. A restore sets the recorded text back, so the descriptor is the original to
//! the flag. Probe code, not the mechanism.

use std::path::{Path, PathBuf};
use std::ptr;

use serde::{Deserialize, Serialize};
use windows_sys::Win32::Foundation::{LocalFree, HANDLE};
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW,
};
use windows_sys::Win32::Security::{
    GetKernelObjectSecurity, SetKernelObjectSecurity, DACL_SECURITY_INFORMATION,
    LABEL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, READ_CONTROL, WRITE_DAC,
};

use crate::sys::{describe, last_error, wide, wide_ptr_to_string, Owned, Result, Sid};

#[derive(Serialize, Deserialize, Clone)]
pub struct Object {
    pub path: PathBuf,
    pub dir: bool,
    /// The DACL as text, with its flags (`P`, `AI`, `AR`), exactly as the system gave it.
    pub original: String,
}

#[derive(Default)]
pub struct Plan {
    pub objects: Vec<Object>,
    /// What was left out, and why.
    pub skipped: Vec<(PathBuf, String)>,
}

struct Facts {
    reparse: bool,
    links: u32,
    dir: bool,
}

fn open(path: &Path, access: u32) -> Result<Owned> {
    // SAFETY: a NUL-terminated path; the flags open the object itself (a reparse point is not followed) and allow a folder.
    let handle = unsafe {
        CreateFileW(
            wide(path.as_os_str()).as_ptr(),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            ptr::null_mut(),
        )
    };

    if handle as isize == -1 {
        return Err(format!(
            "open {}: {}",
            path.display(),
            describe(last_error())
        ));
    }

    Ok(Owned(handle))
}

fn facts(handle: &Owned) -> Result<Facts> {
    // SAFETY: a zeroed structure the call fills, and an open handle.
    let (info, ok) = unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        let ok = GetFileInformationByHandle(handle.0, &mut info);

        (info, ok)
    };

    if ok == 0 {
        return Err(format!(
            "read the file information: {}",
            describe(last_error())
        ));
    }

    Ok(Facts {
        reparse: info.dwFileAttributes & 0x400 != 0,
        links: info.nNumberOfLinks,
        dir: info.dwFileAttributes & 0x10 != 0,
    })
}

/// An open object's descriptor as text, read raw: `GetKernelObjectSecurity` returns what the object stores. The helpers that
/// take a name or call `GetSecurityInfo` mark inherited entries by comparing with the parent's present descriptor, so the same
/// object reads differently once its parent has changed; a restore compared that way is not a restore.
fn raw_text(handle: HANDLE, info: u32) -> Result<String> {
    let mut needed = 0u32;

    // SAFETY: the first call only asks how much room the descriptor needs.
    unsafe { GetKernelObjectSecurity(handle, info, ptr::null_mut(), 0, &mut needed) };

    if needed == 0 {
        return Err(format!("read the descriptor: {}", describe(last_error())));
    }

    // Eight-byte aligned, as a descriptor is.
    let mut buffer = vec![0u64; (needed as usize).div_ceil(8)];

    // SAFETY: a buffer of at least `needed` bytes and an open handle.
    if unsafe {
        GetKernelObjectSecurity(
            handle,
            info,
            buffer.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(format!("read the descriptor: {}", describe(last_error())));
    }

    let mut text: *mut u16 = ptr::null_mut();

    // SAFETY: the descriptor above and an out-parameter freed below.
    let converted = unsafe {
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            buffer.as_ptr() as PSECURITY_DESCRIPTOR,
            1,
            info,
            &mut text,
            ptr::null_mut(),
        )
    };

    if converted == 0 {
        return Err(format!(
            "write the descriptor as text: {}",
            describe(last_error())
        ));
    }

    let result = wide_ptr_to_string(text);

    // SAFETY: allocated by the conversion, freed once.
    unsafe { LocalFree(text.cast()) };

    Ok(result)
}

/// The DACL of an open object, as text.
pub fn dacl_text(handle: HANDLE) -> Result<String> {
    raw_text(handle, DACL_SECURITY_INFORMATION)
}

/// The owner, the DACL and the mandatory label of an object (a link is not followed), as text.
pub fn descriptor_text(path: &Path) -> Result<String> {
    let handle = open(path, READ_CONTROL | FILE_READ_ATTRIBUTES)?;

    raw_text(
        handle.0,
        OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
    )
    .or_else(|_| {
        raw_text(
            handle.0,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        )
    })
}

/// Sets the DACL of an open object from text, on the handle: no inheritance is run again.
pub fn set_dacl_text(handle: HANDLE, text: &str) -> Result<()> {
    let mut descriptor: PSECURITY_DESCRIPTOR = ptr::null_mut();

    // SAFETY: a NUL-terminated string, revision 1, and an out-parameter freed below.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            crate::sys::wide_str(text).as_ptr(),
            1,
            &mut descriptor,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(format!("read the DACL text: {}", describe(last_error())));
    }

    // SAFETY: an open handle with WRITE_DAC and the descriptor above.
    let set = unsafe { SetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, descriptor) };
    let error = last_error();

    // SAFETY: allocated by the conversion, freed once.
    unsafe { LocalFree(descriptor) };

    if set == 0 {
        return Err(format!("set the DACL: {}", describe(error)));
    }

    Ok(())
}

/// Splits the ACEs of a DACL text into its header (`D:` and flags) and the text of each ACE, without the parentheses.
fn split(text: &str) -> Option<(&str, Vec<&str>)> {
    let first = text.find('(')?;
    let mut aces = Vec::new();
    let (mut depth, mut start) = (0usize, 0usize);

    for (index, character) in text.char_indices().skip(first) {
        match character {
            '(' => {
                if depth == 0 {
                    start = index + 1;
                }

                depth += 1;
            }
            ')' => {
                depth = depth.checked_sub(1)?;

                if depth == 0 {
                    aces.push(&text[start..index]);
                }
            }
            _ => {}
        }
    }

    Some((&text[..first], aces))
}

fn flags_of(ace: &str) -> &str {
    ace.split(';').nth(1).unwrap_or("")
}

fn trustee_of(ace: &str) -> &str {
    ace.split(';').nth(5).unwrap_or("")
}

fn join(header: &str, aces: &[&str]) -> String {
    format!(
        "{header}{}",
        aces.iter()
            .map(|ace| format!("({ace})"))
            .collect::<String>()
    )
}

/// The DACL text with an allow entry for `sid` added after the explicit entries and before the inherited ones.
pub fn with_ace(original: &str, sid: &str, mask: u32, dir: bool) -> Option<String> {
    let (header, aces) = split(original)?;
    let new = format!("A;{};0x{mask:x};;;{sid}", if dir { "OICI" } else { "" });
    let mut all: Vec<&str> = aces.clone();
    let at = all
        .iter()
        .position(|ace| flags_of(ace).contains("ID"))
        .unwrap_or(all.len());

    all.insert(at, &new);

    Some(join(header, &all))
}

/// The DACL text without any entry that names `sid`; `None` when there was none.
pub fn without_ace(text: &str, sid: &str) -> Option<String> {
    let (header, aces) = split(text)?;
    let kept: Vec<&str> = aces
        .iter()
        .copied()
        .filter(|ace| trustee_of(ace) != sid)
        .collect();

    (kept.len() != aces.len()).then(|| join(header, &kept))
}

fn visit(path: &Path, plan: &mut Plan) {
    let handle = match open(path, READ_CONTROL | FILE_READ_ATTRIBUTES) {
        Ok(handle) => handle,
        Err(error) => {
            plan.skipped.push((path.to_path_buf(), error));

            return;
        }
    };
    let known = match facts(&handle) {
        Ok(known) => known,
        Err(error) => {
            plan.skipped.push((path.to_path_buf(), error));

            return;
        }
    };

    if known.reparse {
        plan.skipped.push((
            path.to_path_buf(),
            "reparse point (junction or symbolic link)".into(),
        ));

        return;
    }

    if !known.dir && known.links > 1 {
        plan.skipped.push((
            path.to_path_buf(),
            format!("file with {} names (hard links)", known.links),
        ));

        return;
    }

    match dacl_text(handle.0) {
        Ok(text) if split(&text).is_some() => plan.objects.push(Object {
            path: path.to_path_buf(),
            dir: known.dir,
            original: text,
        }),
        Ok(text) => plan
            .skipped
            .push((path.to_path_buf(), format!("no entry list: {text}"))),
        Err(error) => plan.skipped.push((path.to_path_buf(), error)),
    }

    drop(handle);

    if known.dir {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                visit(&entry.path(), plan);
            }
        }
    }
}

/// Walks `root` and records, for every object that may be changed, its original DACL; the rest is listed with the reason.
pub fn plan(root: &Path) -> Plan {
    let mut plan = Plan::default();

    visit(root, &mut plan);

    plan
}

/// Sets the entry on one object, after checking that it is still what the plan saw (no link, one name, the same DACL).
pub fn apply(object: &Object, sid: &Sid, mask: u32) -> Result<()> {
    let handle = open(
        &object.path,
        READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
    )?;
    let known = facts(&handle)?;

    if known.reparse || (!known.dir && known.links > 1) {
        return Err("became a link after the plan".into());
    }

    let current = dacl_text(handle.0)?;

    if current != object.original {
        return Err(format!(
            "changed after the plan: planned {} / now {}",
            object.original, current
        ));
    }

    let new = with_ace(&current, &sid.text(), mask, object.dir).ok_or("no entry list")?;

    set_dacl_text(handle.0, &new)
}

/// Sets `text` as the DACL of `path` (a restore), unless it already is.
pub fn restore(path: &Path, text: &str) -> Result<bool> {
    let handle = open(path, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES)?;

    if dacl_text(handle.0)? == text {
        return Ok(false);
    }

    set_dacl_text(handle.0, text)?;

    let now = dacl_text(handle.0)?;

    if now == text {
        return Ok(true);
    }

    // The auto-inherited flag is not kept unless the request for it comes with the descriptor: ask again that way.
    if let Some(rest) = text.strip_prefix("D:") {
        set_dacl_text(handle.0, &format!("D:AR{rest}"))?;

        let again = dacl_text(handle.0)?;

        if again == text {
            return Ok(true);
        }

        return Err(format!("restored form differs: wanted {text}, got {again}"));
    }

    Err(format!("restored form differs: wanted {text}, got {now}"))
}

/// Removes the entries of `sid` from `path` where there are any; says whether it changed anything.
pub fn strip(path: &Path, sid: &str) -> Result<bool> {
    let handle = open(path, READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES)?;
    let known = facts(&handle)?;

    if known.reparse {
        return Ok(false);
    }

    match without_ace(&dacl_text(handle.0)?, sid) {
        Some(text) => set_dacl_text(handle.0, &text).map(|()| true),
        None => Ok(false),
    }
}

/// Every object under `root` (links not entered), for the sweep of what was made while a grant was in place.
pub fn walk(root: &Path, out: &mut Vec<PathBuf>) {
    out.push(root.to_path_buf());

    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };

    for entry in entries.flatten() {
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => walk(&entry.path(), out),
            _ => out.push(entry.path()),
        }
    }
}

/// What a path-based rule cannot see through: files with more than one name and reparse points under `root` (not entered).
pub fn names(root: &Path) -> Vec<(PathBuf, String)> {
    let mut found = Vec::new();

    scan(root, &mut found);

    found
}

fn scan(path: &Path, found: &mut Vec<(PathBuf, String)>) {
    let Ok(handle) = open(path, FILE_READ_ATTRIBUTES) else {
        return;
    };
    let Ok(known) = facts(&handle) else {
        return;
    };

    if known.reparse {
        found.push((path.to_path_buf(), "reparse point".into()));

        return;
    }

    if !known.dir && known.links > 1 {
        found.push((path.to_path_buf(), format!("{} names", known.links)));
    }

    drop(handle);

    if known.dir {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                scan(&entry.path(), found);
            }
        }
    }
}
