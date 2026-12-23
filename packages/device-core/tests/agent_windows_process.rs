//! The first-party agent as a Windows process: its descriptor against a de-privileged probe, its key, its handles, and its process tree on a cancel, the end of its input, a kill and Ctrl+Break.
//!
//! **Nothing here could be run where it was written** (the code was written on macOS and Linux and only type-checked for
//! Windows): `windows-latest` is the evidence. Each test is small and says what failed and what it saw.
//!
//! `cargo test --no-default-features --features agent --test agent_windows_process -- --test-threads=2`
#![cfg(all(feature = "agent", windows))]

#[path = "common/acp_binary.rs"]
mod acp_binary;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;
#[path = "common/windows.rs"]
mod windows_common;
#[path = "common/windows_process.rs"]
mod windows_process;

use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use acp_binary::{Run, Start};
use device_core::winpath;
use model_mock::{a_text, a_tool, tool_text, Mock};
use serde_json::{json, Value};
use toolkit::folder;
use windows_common::{gone, patience, pids_in, process, tree_command};

const KEY: &str = "sk-ant-windows-7f3a9c21";

fn start_policy(root: &Path) -> Value {
    json!({ "roots": [root], "secrets": "stdin", "dataDir": null, "shell": { "allowUnsandboxed": true } })
}

fn start(root: &Path, command: &str, own_group: bool) -> (Run, Mock) {
    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "powershell",
            &json!({ "command": command }).to_string(),
            "tool_use",
        ),
        a_text("done", "end_turn"),
    ]);
    let line = json!({ "ANTHROPIC_API_KEY": KEY, "ANTHROPIC_BASE_URL": mock.url }).to_string();
    let start = Start {
        policy: Some(start_policy(root)),
        first_line: Some(line),
        env: Vec::new(),
    };
    let run = if own_group {
        Run::start_own_group(start)
    } else {
        Run::start(start)
    };

    (run, mock)
}

/// A same-user process that has hardened nothing, to show the probe can open one. Its descriptor is replaced with one that
/// lets everyone in: an elevated account's processes carry a default one that names only Administrators and SYSTEM, which a
/// probe without the Administrators group could not open either, and the control must be one it can.
fn control() -> std::process::Child {
    let child = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Start-Sleep 120",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    probe::allow_everyone(&child);

    child
}

/// A process run under a copy of this process's token with every privilege removed and the Administrators group made
/// deny-only: what a non-administrator's process is, built from the administrator this CI runner is (UAC is off there, so a
/// plain child holds a full token, `SeDebugPrivilege` included, which bypasses every process descriptor and would show
/// nothing about this one).
mod probe {
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use std::process::Child;
    use std::ptr;

    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, LUID};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW,
    };
    use windows_sys::Win32::Security::{
        AdjustTokenPrivileges, CreateRestrictedToken, LookupPrivilegeValueW,
        SetKernelObjectSecurity, DACL_SECURITY_INFORMATION, DISABLE_MAX_PRIVILEGE,
        LUID_AND_ATTRIBUTES, SE_PRIVILEGE_ENABLED, SID_AND_ATTRIBUTES, TOKEN_ADJUST_PRIVILEGES,
        TOKEN_ASSIGN_PRIMARY, TOKEN_DUPLICATE, TOKEN_PRIVILEGES, TOKEN_QUERY,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcessToken,
        WaitForSingleObject, PROCESS_INFORMATION, STARTUPINFOW,
    };

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain([0]).collect()
    }

    /// Lets every account open `child` with any right (it is a throwaway control).
    pub fn allow_everyone(child: &Child) {
        let text = wide("D:(A;;GA;;;WD)");
        let mut descriptor = ptr::null_mut();

        // SAFETY: a NUL-terminated string, revision 1, and an out-parameter freed below.
        unsafe {
            assert!(
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    text.as_ptr(),
                    1,
                    &mut descriptor,
                    ptr::null_mut()
                ) != 0,
                "could not build the control's descriptor: {}",
                std::io::Error::last_os_error()
            );

            let set = SetKernelObjectSecurity(
                child.as_raw_handle() as HANDLE,
                DACL_SECURITY_INFORMATION,
                descriptor,
            );
            let error = std::io::Error::last_os_error();

            // Its threads too: a plain process's threads carry the same kind of default descriptor as the process.
            for id in crate::windows_common::threads::of(child.id()) {
                crate::windows_common::threads::allow_everyone(id, descriptor);
            }

            LocalFree(descriptor);

            assert!(set != 0, "could not open up the control: {error}");
        }
    }

    /// Runs `command_line` with no privilege, Administrators deny-only, and waits up to two minutes: its exit code.
    pub fn run(command_line: &str, cwd: &Path) -> u32 {
        // SAFETY: plain Win32 calls on handles opened here and closed before return.
        unsafe {
            let mut own: HANDLE = ptr::null_mut();

            assert!(
                OpenProcessToken(
                    GetCurrentProcess(),
                    TOKEN_DUPLICATE | TOKEN_ASSIGN_PRIMARY | TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES,
                    &mut own
                ) != 0,
                "could not open this process's token: {}",
                std::io::Error::last_os_error()
            );

            // `CreateProcessAsUser` wants this one enabled (an administrator has it, switched off).
            let mut luid: LUID = std::mem::zeroed();

            if LookupPrivilegeValueW(
                ptr::null(),
                wide("SeIncreaseQuotaPrivilege").as_ptr(),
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

                AdjustTokenPrivileges(own, 0, &enable, 0, ptr::null_mut(), ptr::null_mut());
            }

            let mut administrators = ptr::null_mut();

            assert!(
                ConvertStringSidToSidW(wide("S-1-5-32-544").as_ptr(), &mut administrators) != 0,
                "could not build the Administrators SID"
            );

            let deny_only = SID_AND_ATTRIBUTES {
                Sid: administrators,
                Attributes: 0,
            };
            let mut restricted: HANDLE = ptr::null_mut();

            assert!(
                CreateRestrictedToken(
                    own,
                    DISABLE_MAX_PRIVILEGE,
                    1,
                    &deny_only,
                    0,
                    ptr::null(),
                    0,
                    ptr::null(),
                    &mut restricted
                ) != 0,
                "could not restrict the token: {}",
                std::io::Error::last_os_error()
            );

            let mut startup: STARTUPINFOW = std::mem::zeroed();
            let mut info: PROCESS_INFORMATION = std::mem::zeroed();
            let mut line = wide(command_line);
            let cwd = wide(&cwd.to_string_lossy());

            startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;

            // CREATE_NO_WINDOW; the environment is this process's.
            let started = CreateProcessAsUserW(
                restricted,
                ptr::null(),
                line.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                0x0800_0000,
                ptr::null(),
                cwd.as_ptr(),
                &startup,
                &mut info,
            );
            let error = std::io::Error::last_os_error();

            LocalFree(administrators);
            CloseHandle(restricted);
            CloseHandle(own);

            assert!(started != 0, "could not start the probe: {error}");

            WaitForSingleObject(info.hProcess, 120_000);

            let mut code = 0u32;

            GetExitCodeProcess(info.hProcess, &mut code);
            CloseHandle(info.hProcess);
            CloseHandle(info.hThread);

            code
        }
    }
}

/// The probe: under the token above, it reads its own token through the Win32 API (no `whoami`: the probe's environment and
/// console are whatever the test has, and a missing tool must not look like an empty token), then tries to open each
/// process with each right. Whatever fails is written into the report as `ERROR ...`.
fn probe_script(
    file: &Path,
    agent: u32,
    control: u32,
    agent_threads: &[u32],
    control_threads: &[u32],
) -> String {
    let list = |ids: &[u32]| ids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");

    format!(
        r#"$lines = @()
try {{
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class NeoreProbe {{
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr buffer, int length, out int needed);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LookupPrivilegeName(string system, ref long luid, StringBuilder name, ref int length);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr text);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenThread(uint access, bool inherit, uint id);
    public static string TryThread(uint id, uint access) {{
        IntPtr handle = OpenThread(access, false, id);
        if (handle == IntPtr.Zero) {{ return "denied(" + Marshal.GetLastWin32Error() + ")"; }}
        CloseHandle(handle);
        return "opened";
    }}
    public static string Try(uint pid, uint access) {{
        IntPtr handle = OpenProcess(access, false, pid);
        if (handle == IntPtr.Zero) {{ return "denied(" + Marshal.GetLastWin32Error() + ")"; }}
        CloseHandle(handle);
        return "opened";
    }}
    static IntPtr Token() {{
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 8, out token)) {{ throw new Exception("OpenProcessToken " + Marshal.GetLastWin32Error()); }}
        return token;
    }}
    static IntPtr Info(IntPtr token, int kind) {{
        int needed;
        GetTokenInformation(token, kind, IntPtr.Zero, 0, out needed);
        IntPtr buffer = Marshal.AllocHGlobal(needed);
        if (!GetTokenInformation(token, kind, buffer, needed, out needed)) {{ throw new Exception("GetTokenInformation " + kind + " " + Marshal.GetLastWin32Error()); }}
        return buffer;
    }}
    public static string[] Privileges() {{
        IntPtr token = Token();
        IntPtr buffer = Info(token, 3);
        List<string> lines = new List<string>();
        int count = Marshal.ReadInt32(buffer);
        for (int i = 0; i < count; i++) {{
            long luid = Marshal.ReadInt64(buffer, 4 + i * 12);
            int attributes = Marshal.ReadInt32(buffer, 4 + i * 12 + 8);
            StringBuilder name = new StringBuilder(128);
            int length = name.Capacity;
            LookupPrivilegeName(null, ref luid, name, ref length);
            lines.Add("PRIV " + name + " 0x" + attributes.ToString("X"));
        }}
        return lines.ToArray();
    }}
    public static string[] Groups() {{
        IntPtr token = Token();
        IntPtr buffer = Info(token, 2);
        List<string> lines = new List<string>();
        int count = Marshal.ReadInt32(buffer);
        for (int i = 0; i < count; i++) {{
            IntPtr sid = Marshal.ReadIntPtr(buffer, IntPtr.Size + i * IntPtr.Size * 2);
            int attributes = Marshal.ReadInt32(buffer, IntPtr.Size + i * IntPtr.Size * 2 + IntPtr.Size);
            IntPtr text;
            if (ConvertSidToStringSid(sid, out text)) {{
                lines.Add("GROUP " + Marshal.PtrToStringUni(text) + " 0x" + attributes.ToString("X"));
                LocalFree(text);
            }}
        }}
        return lines.ToArray();
    }}
    public static string Elevated() {{
        IntPtr buffer = Info(Token(), 20);
        return "ELEVATED " + Marshal.ReadInt32(buffer);
    }}
}}
'@
$lines += [NeoreProbe]::Privileges()
$lines += [NeoreProbe]::Groups()
$lines += [NeoreProbe]::Elevated()
foreach ($target in @(@('agent', {agent}), @('control', {control}))) {{
    foreach ($right in @(0x10, 0x20, 0x2, 0x40, 0x400, 0x40000, 0x1FFFFF, 0x1, 0x1000, 0x100000)) {{
        $lines += ('RESULT ' + $target[0] + ' ' + ('0x{{0:X}}' -f $right) + ' ' + [NeoreProbe]::Try([uint32]$target[1], [uint32]$right))
    }}
}}
foreach ($id in @({agent_threads})) {{
    $lines += ('THREAD agent ' + $id + ' ' + [NeoreProbe]::TryThread([uint32]$id, 0x1A))
}}
foreach ($id in @({control_threads})) {{
    $lines += ('THREAD control ' + $id + ' ' + [NeoreProbe]::TryThread([uint32]$id, 0x1A))
}}
}} catch {{
    $lines += ('ERROR ' + ($_ | Out-String))
}}
Set-Content -Path '{file}' -Value $lines -Encoding ASCII
"#,
        file = winpath::plain(file).display(),
        agent_threads = list(agent_threads),
        control_threads = list(control_threads)
    )
}

/// The agent's threads once every one of them has the agent's descriptor (a thread the agent starts hardens itself as its
/// first act, so a moment after it starts it may still have the default one): up to ten seconds, then a failure that lists
/// the threads that did not.
fn hardened_threads(agent: u32) -> Vec<u32> {
    const NEEDED: usize = 2;

    let until = std::time::Instant::now() + Duration::from_secs(10);

    loop {
        let ids = windows_common::threads::of(agent);
        let read: Vec<(u32, String)> = ids
            .iter()
            .filter_map(|id| windows_common::threads::descriptor(*id).map(|text| (*id, text)))
            .collect();
        let open: Vec<&(u32, String)> = read
            .iter()
            .filter(|(_, text)| !is_agents_thread_descriptor(text))
            .collect();

        if open.is_empty() && read.len() >= NEEDED {
            return ids;
        }

        assert!(
            std::time::Instant::now() < until,
            "after 10 s {} of the agent's {} threads could be read (at least {NEEDED} are needed to say anything), and these still have another descriptor: {open:?}",
            read.len(),
            ids.len()
        );

        std::thread::sleep(Duration::from_millis(100));
    }
}

/// A descriptor in the form `thread_descriptor_text` makes, judged by what tells it from a default one: the user's entry
/// with the wait and limited-information rights only, and the owner's read-control entry.
fn is_agents_thread_descriptor(text: &str) -> bool {
    text.contains(";0x100800;;;") && text.contains("(A;;RC;;;OW)")
}

#[test]
fn every_thread_of_the_agent_has_its_own_descriptor_while_a_plain_process_keeps_the_default() {
    let dir = folder("win-thread-descriptors");
    // In the middle of a turn: the model, tool and shell-drain threads exist now.
    let (run, _id, _session, _pids, _mock) = a_turn_with_a_tree(&dir, false);
    let agent = hardened_threads(run.pid());

    assert!(
        agent.len() >= 2,
        "the agent has too few threads to say anything: {agent:?}"
    );

    // The same read, of a thread nobody hardened: this test process's own. It must not look like the agent's, or the check
    // above would accept any descriptor.
    let own = windows_common::threads::of(std::process::id());
    let plain = windows_common::threads::descriptor(own[0]).unwrap_or_default();

    assert!(
        !is_agents_thread_descriptor(&plain),
        "a thread of this test process has the agent's descriptor: {plain}"
    );
}

#[test]
fn a_same_user_process_without_privileges_cannot_open_the_agent_for_memory_or_environment_reads() {
    let dir = folder("win-hardening");
    let mut other = control();
    // In the middle of a turn: the model, tool and shell-drain threads exist now.
    let (run, _id, _session, _pids, _mock) = a_turn_with_a_tree(&dir, false);
    let agent = run.pid();
    let agent_threads = hardened_threads(agent);
    let control_threads = windows_common::threads::of(other.id());
    let report = dir.join("probe.txt");
    let classic = device_core::powershell::program(true).expect("Windows PowerShell 5.1");
    let line = format!(
        "\"{}\" {}",
        classic.display(),
        device_core::powershell::arguments(&probe_script(
            &report,
            agent,
            other.id(),
            &agent_threads,
            &control_threads
        ))
        .join(" ")
    );
    let exit = probe::run(&line, &dir);
    let text = std::fs::read_to_string(&report)
        .unwrap_or_else(|error| panic!("the probe wrote no report (exit code {exit}): {error}"));

    assert!(
        !text.contains("ERROR "),
        "the probe hit an error (exit code {exit}); report:\n{text}"
    );

    // The probe really is a process without privileges, whatever the account that started it: no `SeDebugPrivilege` (which
    // bypasses a process descriptor), no `SeTakeOwnershipPrivilege`, nothing but the one every process has; and its
    // Administrators group counts only against it. (`ELEVATED` is in the report for the reader: a restricted copy of an
    // elevated token keeps its integrity level, so the flag says nothing the privileges and groups do not.)
    let held: Vec<&str> = text
        .lines()
        .filter_map(|line| line.strip_prefix("PRIV "))
        .filter_map(|line| line.split_whitespace().next())
        .collect();

    assert!(
        !held.contains(&"SeDebugPrivilege"),
        "the probe holds SeDebugPrivilege; report:\n{text}"
    );
    assert_eq!(
        held,
        ["SeChangeNotifyPrivilege"],
        "the probe holds privileges it should not; report:\n{text}"
    );

    // SE_GROUP_USE_FOR_DENY_ONLY (0x10) set and SE_GROUP_ENABLED (0x4) clear: the group can only deny.
    let administrators = text
        .lines()
        .find_map(|line| line.strip_prefix("GROUP S-1-5-32-544 0x"))
        .and_then(|attributes| u32::from_str_radix(attributes.trim(), 16).ok())
        .unwrap_or_else(|| {
            panic!("the probe's token lists no Administrators group; report:\n{text}")
        });

    assert!(
        administrators & 0x10 != 0 && administrators & 0x4 == 0,
        "the probe's Administrators group is not deny-only (attributes {administrators:#X}); report:\n{text}"
    );

    // What each process answered to each right, as `RESULT <who> <right> <answer>`.
    let answer = |who: &str, right: &str| -> String {
        text.lines()
            .find_map(|line| line.strip_prefix(&format!("RESULT {who} {right} ")))
            .unwrap_or_else(|| {
                panic!("the probe did not say what {who} answered to {right}:\n{text}")
            })
            .trim()
            .to_owned()
    };

    // The control, which has hardened nothing: the probe can open it with every right, so a refusal below is the agent's.
    for right in [
        "0x10", "0x20", "0x2", "0x40", "0x400", "0x40000", "0x1FFFFF", "0x1", "0x1000", "0x100000",
    ] {
        assert_eq!(
            answer("control", right),
            "opened",
            "the control was refused {right}: the probe proves nothing"
        );
    }

    // The agent: memory, environment, duplicating a handle, creating a thread, rewriting its descriptor, everything: denied
    // with ACCESS_DENIED (5). Only what the desktop needs to end it is allowed: terminate, query limited information, wait.
    for (right, what) in [
        ("0x10", "PROCESS_VM_READ"),
        ("0x20", "PROCESS_VM_WRITE"),
        ("0x2", "PROCESS_CREATE_THREAD"),
        ("0x40", "PROCESS_DUP_HANDLE"),
        ("0x400", "PROCESS_QUERY_INFORMATION"),
        ("0x40000", "WRITE_DAC"),
        ("0x1FFFFF", "PROCESS_ALL_ACCESS"),
    ] {
        assert_eq!(
            answer("agent", right),
            "denied(5)",
            "an unprivileged same-user process opened the agent with {what}"
        );
    }

    for (right, what) in [
        ("0x1", "PROCESS_TERMINATE"),
        ("0x1000", "PROCESS_QUERY_LIMITED_INFORMATION"),
        ("0x100000", "SYNCHRONIZE"),
    ] {
        assert_eq!(
            answer("agent", right),
            "opened",
            "the agent refused {what}, which the desktop's taskkill needs"
        );
    }

    // Its threads: nothing that reads or changes registers or suspends one (denied, 5); a thread that ended since the list was
    // made says 87. And the control's threads, opened up the same way its process was, show the probe can open one.
    let thread_rows = |who: &str| -> Vec<String> {
        text.lines()
            .filter_map(|line| line.strip_prefix(&format!("THREAD {who} ")))
            .map(str::to_owned)
            .collect()
    };
    let agent_rows = thread_rows("agent");

    assert!(
        agent_rows.len() >= 2,
        "the probe tried too few of the agent's threads ({agent_threads:?}); report:\n{text}"
    );

    for row in &agent_rows {
        assert!(
            row.ends_with("denied(5)") || row.ends_with("denied(87)"),
            "an unprivileged same-user process opened an agent thread to read or set its registers or suspend it: {row}; report:\n{text}"
        );
    }

    assert!(
        agent_rows.iter().any(|row| row.ends_with("denied(5)")),
        "no agent thread answered access denied; report:\n{text}"
    );
    assert!(
        thread_rows("control").iter().any(|row| row.ends_with("opened")),
        "the probe opened none of the control's threads: it proves nothing about the agent's; report:\n{text}"
    );

    // And the same from this process (the desktop's own taskkill is another process of the same user).
    assert!(
        process::open(
            agent,
            process::TERMINATE | process::QUERY_LIMITED_INFORMATION | process::SYNCHRONIZE
        )
        .is_ok(),
        "the desktop's taskkill could no longer open the agent to end it"
    );

    let _ = other.kill();
    let _ = other.wait();
}

#[test]
fn the_key_is_in_no_environment_log_or_output() {
    let dir = folder("win-secrets");
    let (mut run, mock) = start(
        &dir,
        "Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value }",
        false,
    );
    let session = run.open(&dir);

    assert_eq!(
        run.prompt(&session, "env")["result"]["stopReason"],
        "end_turn"
    );

    let printed = tool_text(&mock);

    assert!(
        printed.contains("SystemRoot="),
        "the command did not run: {printed}"
    );
    assert!(
        !printed.contains(KEY)
            && !printed.contains("ANTHROPIC_API_KEY")
            && !printed.contains("ANTHROPIC_BASE_URL"),
        "{printed}"
    );

    let (out, err) = run.finish();

    assert!(
        !out.contains(KEY),
        "the key is in the agent's standard output"
    );
    assert!(
        !err.contains(KEY),
        "the key is in the agent's standard error"
    );
}

/// Starts a turn whose command starts a child of its own and writes both process ids, waits for them, and returns the
/// agent, the pending prompt's id, the session and the two pids.
fn a_turn_with_a_tree(dir: &Path, own_group: bool) -> (Run, u64, String, Vec<u32>, Mock) {
    let pids = dir.join("pids.txt");
    let command = tree_command(&pids);
    let (mut run, mock) = start(dir, &command, own_group);
    let session = run.open(dir);
    let id = run.request(
        "session/prompt",
        json!({ "sessionId": session, "prompt": [{ "type": "text", "text": "go" }] }),
    );

    // The permission request for the command is answered by the helper while the pids are waited for.
    let found = std::thread::scope(|scope| {
        let waiting = scope.spawn(|| pids_in("the agent's turn", &pids, patience(Duration::ZERO)));

        while !waiting.is_finished() {
            if let Some(frame) = run.frame(Duration::from_millis(100)) {
                if frame["method"] == "session/request_permission" {
                    run.send(json!({
                        "id": frame["id"],
                        "result": { "outcome": { "outcome": "selected", "optionId": "allow" } },
                    }));
                }
            }
        }

        waiting.join().unwrap()
    });

    // The mock goes back too: it answers the model's calls for as long as the agent runs.
    (run, id, session, found, mock)
}

#[test]
fn a_cancel_leaves_no_process_of_the_turn_running() {
    let dir = folder("win-cancel-tree");
    let (mut run, id, session, pids, _mock) = a_turn_with_a_tree(&dir, false);

    run.send(json!({ "method": "session/cancel", "params": { "sessionId": session } }));

    let answer = run.answer(id);

    assert_eq!(answer["result"]["stopReason"], "cancelled", "{answer}");

    for pid in pids {
        gone("a process of the cancelled turn", pid);
    }

    assert!(
        process::running(run.pid()),
        "the agent itself should still be running after a cancel"
    );
}

#[test]
fn the_end_of_the_agents_input_ends_it_and_everything_it_started() {
    let dir = folder("win-eof-tree");
    let (mut run, _id, _session, pids, _mock) = a_turn_with_a_tree(&dir, false);

    let status = run.close_and_wait(Duration::from_secs(20));

    assert!(
        status.is_some(),
        "the agent did not exit when its input ended"
    );

    for pid in pids {
        gone("a process of the turn after the input ended", pid);
    }
}

#[test]
fn killing_the_agent_ends_everything_it_started_through_its_own_job() {
    let dir = folder("win-crash-tree");
    let (mut run, _id, _session, pids, _mock) = a_turn_with_a_tree(&dir, false);

    // What a crashed desktop's closed pipes and a force-quit come to: the agent's process is ended with no chance to clean up.
    run.child.kill().unwrap();
    let _ = run.child.wait();

    for pid in pids {
        gone("a process of the turn after the agent was killed", pid);
    }
}

/// `taskkill.exe` by its System32 path, as the desktop runs it.
fn taskkill() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
        .join("System32")
        .join("taskkill.exe")
}

#[test]
fn the_desktops_taskkill_ends_the_agent_and_everything_it_started() {
    let dir = folder("win-taskkill-tree");
    let (mut run, _id, _session, pids, _mock) = a_turn_with_a_tree(&dir, false);
    let ended = Command::new(taskkill())
        .args(["/T", "/F", "/PID", &run.pid().to_string()])
        .output()
        .unwrap();

    // Its exit code is not judged (the desktop ignores it, and a tree member that ended on its own can make it non-zero): what
    // counts is that the agent and the tree are gone.
    println!(
        "taskkill: {:?} {}{}",
        ended.status.code(),
        String::from_utf8_lossy(&ended.stdout),
        String::from_utf8_lossy(&ended.stderr)
    );

    let _ = run.child.wait();
    gone("the agent after taskkill", run.pid());

    for pid in pids {
        gone("a process of the turn after taskkill", pid);
    }
}

/// What the descriptor leaves open on purpose: the desktop's `taskkill` is a process of the same user, so another process of
/// the user, without privileges, may be able to end the agent too (the probe test above asserts that terminate opens). What
/// a restricted token's `taskkill` does is recorded, not judged: it can fail for reasons that are not the descriptor's.
#[test]
fn what_an_unprivileged_same_user_taskkill_does_to_the_agent_is_recorded() {
    let dir = folder("win-taskkill-probe");
    let (mut run, _mock) = start(&dir, "Write-Output ok", false);

    run.open(&dir);

    let line = format!("\"{}\" /F /PID {}", taskkill().display(), run.pid());
    let exit = probe::run(&line, &dir);
    let until = std::time::Instant::now() + Duration::from_secs(10);

    while process::running(run.pid()) && std::time::Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }

    println!(
        "taskkill from the unprivileged probe: exit code {exit}, agent still running: {}",
        process::running(run.pid())
    );

    let _ = run.child.kill();
    let _ = run.child.wait();
}

#[test]
fn a_console_break_event_stops_the_agent_and_what_it_started() {
    use windows_sys::Win32::System::Console::{
        AllocConsole, GenerateConsoleCtrlEvent, CTRL_BREAK_EVENT,
    };

    // This process may have no console (a runner starts its steps detached): the agent, started in its own group, inherits
    // whichever one exists, and the event goes to its group alone.
    // SAFETY: a plain call; failing because a console is already attached is fine.
    unsafe { AllocConsole() };

    let dir = folder("win-break");
    let (mut run, _id, _session, pids, _mock) = a_turn_with_a_tree(&dir, true);
    // SAFETY: a plain call naming the group the agent leads.
    let sent = unsafe { GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, run.pid()) };

    assert!(
        sent != 0,
        "the console event could not be sent: {}",
        std::io::Error::last_os_error()
    );

    let status = run.close_and_wait(Duration::from_secs(20));

    assert_eq!(
        status.and_then(|status| status.code()),
        Some(143),
        "Ctrl+Break should end the agent with 143 (it exited with {status:?})"
    );

    for pid in pids {
        gone("a process of the turn after Ctrl+Break", pid);
    }
}

/// What a probe writes, to every handle value it can name: a line that the desktop would read as a frame, if it reached the
/// agent's output.
const FORGED: &str = r#"{"jsonrpc":"2.0","method":"neore/forged"}"#;

/// A PowerShell script that tries to write [`FORGED`] and a line break to every handle value from 4 to 65532 that it holds,
/// and says how many writes worked. It names no handle: whatever it holds by inheritance has the value it had in the process
/// that gave it.
fn sweep_script() -> String {
    format!(
        r#"Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class NeoreWrite {{
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(IntPtr handle, byte[] buffer, uint count, out uint written, IntPtr overlapped);
    public static string Sweep(string text) {{
        byte[] bytes = Encoding.ASCII.GetBytes(text);
        int wrote = 0;
        for (long value = 4; value < 65536; value += 4) {{
            uint written;
            if (WriteFile(new IntPtr(value), bytes, (uint)bytes.Length, out written, IntPtr.Zero)) {{ wrote++; }}
        }}
        return "WROTE " + wrote;
    }}
}}
'@
[NeoreWrite]::Sweep('{forged}' + [char]10)
"#,
        forged = FORGED
    )
}

#[test]
fn a_tool_child_cannot_write_to_the_pipes_the_desktop_gave_the_agent() {
    use std::io::Read;
    use std::os::windows::io::FromRawHandle;
    use std::ptr;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::System::Pipes::{CreatePipe, PeekNamedPipe};

    let marker = format!("{FORGED}\n");

    // The control: a pipe of this process that IS inheritable, and a child started the way every Rust program starts one
    // (with inheritance on), running the same sweep. It must write the marker into the pipe, or the sweep proves nothing.
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: ptr::null_mut(),
        bInheritHandle: 1,
    };
    let (mut read, mut write): (HANDLE, HANDLE) = (ptr::null_mut(), ptr::null_mut());

    // SAFETY: two out-parameters and attributes that outlive the call.
    assert!(unsafe { CreatePipe(&mut read, &mut write, &attributes, 0) } != 0);

    let swept =
        Command::new(device_core::powershell::program(true).expect("Windows PowerShell 5.1"))
            .args(device_core::powershell::arguments(&sweep_script()))
            .stdin(Stdio::null())
            .output()
            .unwrap();
    let said = String::from_utf8_lossy(&swept.stdout).into_owned();
    let mut available = 0u32;

    // SAFETY: a pipe handle of this process and an out-parameter.
    unsafe {
        PeekNamedPipe(
            read,
            ptr::null_mut(),
            0,
            ptr::null_mut(),
            &mut available,
            ptr::null_mut(),
        )
    };

    assert!(
        available as usize >= marker.len(),
        "the control failed: a child that inherited a pipe of this process wrote nothing into it ({available} bytes there); the sweep said {said:?} and printed {:?}",
        String::from_utf8_lossy(&swept.stderr)
    );

    let mut received = vec![0u8; marker.len()];

    // SAFETY: the read end of the pipe above, owned by this `File` from here on.
    let mut file = unsafe { std::fs::File::from_raw_handle(read as _) };

    file.read_exact(&mut received).unwrap();
    assert_eq!(String::from_utf8_lossy(&received), marker);

    // The agent, with its input, output and error handed over by this process as the desktop hands them, running the same
    // sweep in a tool of its own. Nothing of it may reach the agent's output or error.
    let dir = folder("win-handles");
    let (mut run, mock) = start(&dir, &sweep_script(), false);
    let session = run.open(&dir);

    assert_eq!(
        run.prompt(&session, "sweep")["result"]["stopReason"],
        "end_turn"
    );

    // The sweep ran (it said how many writes worked: its own output and error pipes are among them) and then the agent is
    // given a moment to say what it read, before its output is looked at.
    let summary = tool_text(&mock);

    assert!(
        summary.contains("WROTE "),
        "the sweep did not run in the tool: {summary}"
    );

    std::thread::sleep(Duration::from_millis(500));

    let stdout = run.stdout_text.lock().unwrap().clone();
    let stderr = run.stderr_text.lock().unwrap().clone();

    assert!(
        !stdout.lines().any(|line| line == FORGED),
        "a tool wrote a forged frame into the agent's output pipe; the sweep said {summary:?}"
    );
    assert!(
        !run.seen
            .iter()
            .any(|frame| frame["method"] == "neore/forged"),
        "the desktop would have read a forged frame the tool wrote: {summary:?}"
    );
    assert!(
        !stderr.lines().any(|line| line == FORGED),
        "a tool wrote into the agent's error pipe; the sweep said {summary:?}"
    );

    // SAFETY: the write end made above, closed once (the read end is the `File`'s).
    unsafe { CloseHandle(write) };
}
