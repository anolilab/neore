//! What the runner is: the OS build, the account's privileges, whether UAC is on, the optional features, the firewall. Every
//! number a Tier A decision rests on is written down here, verbatim, before any probe runs.

use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::report::{block, fact};

/// Runs a program and returns its exit code and output, killing it after `timeout`.
pub fn capture(program: &str, args: &[&str], timeout: Duration) -> String {
    let child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match child {
        Ok(child) => child,
        Err(error) => return format!("could not start {program}: {error}"),
    };
    let started = Instant::now();
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    // Drain on threads so a full pipe cannot stall the child.
    let out = std::thread::spawn(move || {
        let mut text = String::new();

        if let Some(pipe) = stdout.as_mut() {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);

            text = String::from_utf8_lossy(&bytes).into_owned();
        }

        text
    });
    let err = std::thread::spawn(move || {
        let mut text = String::new();

        if let Some(pipe) = stderr.as_mut() {
            let mut bytes = Vec::new();
            let _ = pipe.read_to_end(&mut bytes);

            text = String::from_utf8_lossy(&bytes).into_owned();
        }

        text
    });
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break format!("exit {:?}", status.code()),
            Ok(None) if started.elapsed() > timeout => {
                let _ = child.kill();
                let _ = child.wait();

                break format!("killed after {} s", timeout.as_secs());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(error) => break format!("wait failed: {error}"),
        }
    };
    let (out, err) = (
        out.join().unwrap_or_default(),
        err.join().unwrap_or_default(),
    );

    format!(
        "{status} in {} ms\n--- stdout ---\n{}\n--- stderr ---\n{}",
        started.elapsed().as_millis(),
        out.trim_end(),
        err.trim_end()
    )
}

pub fn powershell(script: &str, timeout: Duration) -> String {
    capture(
        "powershell.exe",
        &[
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ],
        timeout,
    )
}

pub fn run() {
    // One PowerShell start for everything: each start costs up to twenty seconds on the arm64 runner.
    let script = r#"
function H($t) { "`n=== $t ===" }
H 'os: .NET OSVersion'
[System.Environment]::OSVersion | Format-List *
H 'os: registry'
Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' | Select-Object ProductName, DisplayVersion, ReleaseId, CurrentBuild, CurrentBuildNumber, UBR, EditionID, InstallationType, BuildLabEx | Format-List
H 'os: CIM'
Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber, OSArchitecture, OperatingSystemSKU, ProductType | Format-List
'PROCESSOR_ARCHITECTURE=' + $env:PROCESSOR_ARCHITECTURE
'NUMBER_OF_PROCESSORS=' + $env:NUMBER_OF_PROCESSORS
H 'account'
$p = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
'IsInRole(Administrators)=' + $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
'User=' + $p.Identity.Name
Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' | Select-Object EnableLUA, ConsentPromptBehaviorAdmin, FilterAdministratorToken, LocalAccountTokenFilterPolicy | Format-List
& "$env:SystemRoot\System32\whoami.exe" /groups
& "$env:SystemRoot\System32\whoami.exe" /priv
H 'virtualisation, services and the container files'
Get-CimInstance Win32_ComputerSystem | Select-Object Manufacturer, Model, HypervisorPresent | Format-List
Get-Service vmcompute, hvhost, vmms, BFE, mpssvc -ErrorAction SilentlyContinue | Select-Object Name, Status, StartType | Format-Table -AutoSize | Out-String
foreach ($f in 'processmodel.dll','computecore.dll','computenetwork.dll','vmcompute.dll','wcifs.sys','bindflt.sys','wcnfs.sys','cldflt.sys','WindowsSandbox.exe','wsb.exe') { $path = Join-Path $env:SystemRoot ('System32\' + $f); if ($f -like '*.sys') { $path = Join-Path $env:SystemRoot ('System32\drivers\' + $f) }; $f + ' ' + (Test-Path $path) }
H 'firewall'
try { Get-NetFirewallProfile | Select-Object Name, Enabled, DefaultInboundAction, DefaultOutboundAction | Format-Table -AutoSize | Out-String } catch { 'Get-NetFirewallProfile failed: ' + $_.Exception.Message }
H 'file system and the temp folder'
Get-Volume | Select-Object DriveLetter, FileSystem, Size | Format-Table -AutoSize | Out-String
& "$env:SystemRoot\System32\fsutil.exe" 8dot3name query C:
'TEMP=' + $env:TEMP
'USERPROFILE=' + $env:USERPROFILE
(Get-Acl $env:TEMP).Sddl
(Get-Acl $env:USERPROFILE).Sddl
H 'powershell'
$PSVersionTable | Format-List
'PSModuleAnalysisCachePath=' + $env:PSModuleAnalysisCachePath
'pwsh 7 present: ' + (Test-Path 'C:\Program Files\PowerShell\7\pwsh.exe')
"#;
    let text = powershell(script, Duration::from_secs(180));

    fact(
        "env",
        "runner facts (one PowerShell start)",
        "powershell -Command …",
        "",
        &text.lines().take(4).collect::<Vec<_>>().join(" / "),
    );
    block("env: runner facts", &text);
}
