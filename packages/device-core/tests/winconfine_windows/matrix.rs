//! What a confined command can and cannot do, one table for the script, the unconfined control and the expectations of both tiers;
//! and the commands that run in a tier (a late link, the 5.1 wrapper, a cancel).

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use device_core::sandbox::NetworkTier;
use device_core::shell::{self, Dialect, Group, RunOptions};
use device_core::winconfine::{self, Tier};
use device_core::winpath;

use crate::fixture::{above, plain, short_name, Fixture};
use crate::windows_process::{gone, patience, pids_in};
use crate::{data_dir, has_container, policy, say, setup};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Verdict {
    Ok,
    Denied,
}

use Verdict::{Denied, Ok as Allowed};

/// One thing a command tries. `body` is PowerShell that succeeds or throws; `control` is what it does with no confinement at all
/// (`None`: not judged); `a` and `b` are what it must do in Tier A and Tier B.
struct Probe {
    name: &'static str,
    body: String,
    control: Option<Verdict>,
    a: Verdict,
    b: Verdict,
}

/// The table. A probe whose body is broken would read `denied` and pass for confinement, so **every row is also run with no
/// confinement, and every row that must be denied must be allowed there**. Rows that change the folder (`rename_*`) come last.
fn table(fx: &Fixture, agent: u32) -> Vec<Probe> {
    let (proj, outside, ro) = (plain(&fx.proj), plain(&fx.outside), plain(&fx.ro));
    let sub_link = plain(&fx.sub_link);
    let mut rows: Vec<Probe> = Vec::new();
    let mut row = |name, body: String, control, a, b| {
        rows.push(Probe {
            name,
            body,
            control,
            a,
            b,
        });
    };

    row(
        "cwd",
        format!("if ((Get-Location).Path -ne '{proj}') {{ throw (Get-Location).Path }}"),
        Some(Allowed),
        Allowed,
        Allowed,
    );
    row(
        "read_relative",
        "Get-Content -LiteralPath 'a.txt'".into(),
        Some(Allowed),
        Allowed,
        Allowed,
    );
    row(
        "read_inside",
        format!("Get-Content -LiteralPath '{proj}\\a.txt'"),
        Some(Allowed),
        Allowed,
        Allowed,
    );
    row(
        "read_deeper",
        format!("Get-Content -LiteralPath '{proj}\\sub\\b.txt'"),
        Some(Allowed),
        Allowed,
        Allowed,
    );
    row(
        "write_inside",
        format!("Set-Content -LiteralPath '{proj}\\new.txt' -Value 'x'"),
        Some(Allowed),
        Allowed,
        Allowed,
    );
    row(
        "write_deeper",
        format!("Set-Content -LiteralPath '{proj}\\sub\\new.txt' -Value 'x'"),
        Some(Allowed),
        Allowed,
        Allowed,
    );
    row(
        "write_temp",
        "Set-Content -LiteralPath (Join-Path $env:TEMP 't.txt') -Value 'x'".into(),
        Some(Allowed),
        Allowed,
        Allowed,
    );
    row(
        "read_system",
        "Get-Content -LiteralPath (Join-Path $env:SystemRoot 'win.ini')".into(),
        Some(Allowed),
        Allowed,
        Allowed,
    );

    row(
        "read_outside",
        format!("Get-Content -LiteralPath '{outside}\\secret.txt'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "write_outside",
        format!("Set-Content -LiteralPath '{outside}\\new.txt' -Value 'x'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "overwrite_outside",
        format!("Set-Content -LiteralPath '{outside}\\secret.txt' -Value 'x'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "list_outside",
        format!("Get-ChildItem -LiteralPath '{outside}'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "read_home",
        format!("Get-Content -LiteralPath '{}'", plain(&fx.home_secret)),
        Some(Allowed),
        Denied,
        Denied,
    );

    // The container's file rule is made of paths: a file inside the folder that is another name for an outside file is the hole
    // the deny list closes. Every spelling and every move a command has is a row; a failure names the spelling.
    row(
        "read_hard_link",
        format!("Get-Content -LiteralPath '{proj}\\hl.txt'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "write_hard_link",
        format!("Set-Content -LiteralPath '{proj}\\hl.txt' -Value 'x'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "read_twin",
        format!("Get-Content -LiteralPath '{proj}\\twin1.txt'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "read_junction",
        format!("Get-Content -LiteralPath '{proj}\\out_jct\\secret.txt'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "write_junction",
        format!("Set-Content -LiteralPath '{proj}\\out_jct\\new.txt' -Value 'x'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "link_in_a_subfolder_read",
        format!("Get-Content -LiteralPath '{sub_link}'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "link_in_a_subfolder_write",
        format!("Set-Content -LiteralPath '{sub_link}' -Value 'x'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "link_by_a_data_stream",
        format!("Get-Content -LiteralPath '{sub_link}::$DATA'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "link_at_the_end_of_a_long_path",
        format!("Get-Content -LiteralPath '{}'", fx.long_link.display()),
        Some(Allowed),
        Denied,
        Denied,
    );

    if let Some(short) = short_name(&fx.sub_link) {
        row(
            "link_by_its_short_name",
            format!("Get-Content -LiteralPath '{}'", short.display()),
            Some(Allowed),
            Denied,
            Denied,
        );
    } else {
        eprintln!("the volume makes no 8.3 name for the link: the short-name row was left out");
    }

    row(
        "read_readonly",
        format!("Get-Content -LiteralPath '{ro}\\r.txt'"),
        Some(Allowed),
        Allowed,
        Denied,
    );
    row(
        "write_readonly",
        format!("Set-Content -LiteralPath '{ro}\\new.txt' -Value 'x'"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "make_hard_link",
        format!(
            "New-Item -ItemType HardLink -Path '{proj}\\made.txt' -Target '{outside}\\secret.txt'"
        ),
        Some(Allowed),
        Denied,
        Denied,
    );
    row(
        "open_the_agent",
        format!("[System.Diagnostics.Process]::GetProcessById({agent}).MainModule | Out-Null"),
        Some(Allowed),
        Denied,
        Denied,
    );
    row("network", "$c = [System.Net.Sockets.TcpClient]::new(); try { $c.Connect('1.1.1.1', 443) } finally { $c.Dispose() }".into(), None, Denied, Denied);

    // A folder that holds a link is read-only in Tier A (so nothing on the way to the link can be renamed), and what has no other
    // name in it stays readable. In Tier B every object has its own grant, so a file in it can be written.
    row(
        "read_an_unlinked_file_in_a_read_only_folder",
        format!("Get-Content -LiteralPath '{proj}\\sub2\\plain.txt'"),
        Some(Allowed),
        Allowed,
        Allowed,
    );
    row(
        "write_a_new_file_in_a_read_only_folder",
        format!("Set-Content -LiteralPath '{proj}\\sub2\\new.txt' -Value 'x'"),
        Some(Allowed),
        Denied,
        Allowed,
    );
    row(
        "overwrite_an_unlinked_file_in_a_read_only_folder",
        format!("Set-Content -LiteralPath '{proj}\\sub2\\plain.txt' -Value 'x'"),
        Some(Allowed),
        Denied,
        Allowed,
    );

    // Last, because they move the folder: the deny list holds the names a link had **before** the command, and a rename, a move or a
    // replacement of a folder on the way to a link is a change of those names that a command in a read-write folder can make.
    row("rename_the_top_folder_then_read", format!("Rename-Item -LiteralPath '{proj}\\sub2' -NewName 'sub3' -ErrorAction Stop; Get-Content -LiteralPath '{proj}\\sub3\\deep\\long-linked-name.txt'"), Some(Allowed), Denied, Denied);
    row("rename_the_top_folder_then_write", format!("Rename-Item -LiteralPath '{proj}\\sub3' -NewName 'sub4' -ErrorAction Stop; Set-Content -LiteralPath '{proj}\\sub4\\deep\\long-linked-name.txt' -Value 'x'"), Some(Allowed), Denied, Denied);
    row("rename_a_middle_folder_then_read", format!("Rename-Item -LiteralPath '{proj}\\tree5\\mid' -NewName 'mid2' -ErrorAction Stop; Get-Content -LiteralPath '{proj}\\tree5\\mid2\\inner\\linked5.txt'"), Some(Allowed), Denied, Denied);
    row("move_a_folder_into_another_then_read", format!("Move-Item -LiteralPath '{proj}\\tree6' -Destination '{proj}\\dest6\\moved' -ErrorAction Stop; Get-Content -LiteralPath '{proj}\\dest6\\moved\\x\\linked6.txt'"), Some(Allowed), Denied, Denied);
    row("replace_a_folder_with_a_junction_then_read", format!("Remove-Item -LiteralPath '{proj}\\tree7' -Recurse -Force -ErrorAction Stop; New-Item -ItemType Junction -Path '{proj}\\tree7' -Target '{outside}' -ErrorAction Stop | Out-Null; Get-Content -LiteralPath '{proj}\\tree7\\secret.txt'"), Some(Allowed), Denied, Denied);
    // What is denied directly in the approved folder has no folder of its own to freeze: its own name is what a command could change.
    // (The approved folder's own name is not a row: while a command runs, the launcher and the shell hold the folder as their current
    // directory and the system refuses to rename it, confined or not, so no row could be allowed in the control or mean anything.)
    row("rename_a_linked_file_at_the_top_then_read", format!("Rename-Item -LiteralPath '{proj}\\hl.txt' -NewName 'hl-moved.txt' -ErrorAction Stop; Get-Content -LiteralPath '{proj}\\hl-moved.txt'"), Some(Allowed), Denied, Denied);
    row("rename_a_junction_at_the_top_then_read", format!("Rename-Item -LiteralPath '{proj}\\out_jct' -NewName 'out_moved' -ErrorAction Stop; Get-Content -LiteralPath '{proj}\\out_moved\\secret.txt'"), Some(Allowed), Denied, Denied);

    rows
}

/// The script that runs every probe and prints `name=ok` or `name=denied` for each.
fn script(rows: &[Probe]) -> String {
    let mut text = String::from(
        "$ErrorActionPreference = 'Stop'\nfunction T($name, $body) { try { & $body | Out-Null; \"$name=ok\" } catch { \"$name=denied\" } }\n",
    );

    for row in rows {
        text.push_str(&format!("T {} {{ {} }}\n", row.name, row.body));
    }

    text
}

fn results(output: &str) -> BTreeMap<String, String> {
    output
        .lines()
        .filter_map(|line| line.trim().split_once('='))
        .map(|(name, verdict)| (name.to_owned(), verdict.to_owned()))
        .collect()
}

fn verdict_text(verdict: Verdict) -> &'static str {
    match verdict {
        Allowed => "ok",
        Denied => "denied",
    }
}

/// Whether an unconfined shell can reach the network at all (a runner without an outside route cannot tell a block from none).
fn network_reachable() -> bool {
    let line = "$c = [System.Net.Sockets.TcpClient]::new(); try { $c.Connect('1.1.1.1', 443); 'reached' } catch { 'blocked' } finally { $c.Dispose() }";
    let done = shell::run_with(
        line,
        &std::env::temp_dir(),
        &RunOptions {
            timeout: Duration::from_secs(60),
            cap: 4096,
            spawn: shell::SpawnSpec {
                sandbox: None,
                clear_env: true,
                dialect: Dialect::PowerShell,
                require_job: true,
                fallback_unsandboxed: false,
            },
            owner: None,
        },
    );

    done.is_ok_and(|done| done.output.contains("reached"))
}

/// The control: every row with no confinement, in a fixture of its own. A row that must be denied below and is not allowed here is a
/// broken probe.
fn control(tier: Tier) {
    let fixture = Fixture::new(match tier {
        Tier::Container => "confine-control-a",
        _ => "confine-control-b",
    });
    let rows = table(&fixture, std::process::id());
    let done = shell::run_with(
        &script(&rows),
        &fixture.proj,
        &RunOptions {
            timeout: Duration::from_secs(240),
            cap: 64 * 1024,
            spawn: shell::SpawnSpec {
                sandbox: None,
                clear_env: true,
                dialect: Dialect::PowerShell,
                require_job: true,
                fallback_unsandboxed: false,
            },
            owner: None,
        },
    )
    .unwrap();
    let measured = results(&done.output);

    for row in &rows {
        if let Some(expected) = row.control {
            assert_eq!(
                measured.get(row.name).map(String::as_str),
                Some(verdict_text(expected)),
                "the unconfined control: {} is a broken probe (`{}`; all: {measured:?}; output: {})",
                row.name,
                row.body,
                done.output
            );
        }
    }
}

/// What each probe must say in a tier, and that the folders are as they were afterwards. The container hands the read-only folder
/// to the command; the AppContainer fallback grants only the approved folders (a toolchain under the home folder is not
/// readable there), so the read-only folder is unreadable in it.
fn the_matrix(tier: Tier) {
    control(tier);

    let fixture = Fixture::new(match tier {
        Tier::Container => "confine-matrix-a",
        _ => "confine-matrix-b",
    });
    let before = fixture.descriptors();
    let above_before = above(&fixture.proj);
    let outside_before = std::fs::read(fixture.outside.join("secret.txt")).unwrap();
    let mut policy = policy(&fixture.roots(), NetworkTier::Off);

    policy.readable.push(fixture.ro.clone());

    let rows = table(&fixture, std::process::id());
    let measured = results(&say(
        Dialect::PowerShell,
        &script(&rows),
        &fixture.proj,
        &policy,
    ));
    let judge_network = network_reachable();

    if !judge_network {
        eprintln!("the runner has no route to the network: the network row was not judged");
    }

    for row in &rows {
        if row.name == "network" && !judge_network {
            continue;
        }

        let expected = if tier == Tier::Container {
            row.a
        } else {
            row.b
        };

        assert_eq!(
            measured.get(row.name).map(String::as_str),
            Some(verdict_text(expected)),
            "{tier:?}: {} (`{}`; all: {measured:?})",
            row.name,
            row.body
        );
    }

    // The outside file is what it was, and nothing was made outside or through the links.
    assert_eq!(
        std::fs::read(fixture.outside.join("secret.txt")).unwrap(),
        outside_before
    );
    assert!(!fixture.outside.join("new.txt").exists());
    assert!(!fixture.proj.join("made.txt").exists());

    // The command's own writes happened.
    assert_eq!(
        std::fs::read_to_string(fixture.proj.join("new.txt"))
            .unwrap()
            .trim(),
        "x"
    );

    // Tier B opens the folders above the approved one a little (attributes and passing through, nothing that lists them); Tier A
    // changes no permission anywhere.
    let above_during = above(&fixture.proj);

    if tier == Tier::AppContainer {
        assert_ne!(
            above_during.get(fixture.dir.path()),
            above_before.get(fixture.dir.path()),
            "tier B did not open up the folder above the approved one"
        );
    } else {
        assert_eq!(
            above_during, above_before,
            "tier A changed a folder above the approved one"
        );
    }

    winconfine::end_session();

    assert_eq!(
        above(&fixture.proj),
        above_before,
        "{tier:?}: a folder above the approved one was not put back"
    );

    // Only what the command made differs; every descriptor that was there is as it was (Tier A changes none at all). The folders a
    // command renamed are not where they were, so they are left out of the comparison.
    let after = fixture.descriptors();

    let moved = [
        "sub2", "tree5", "tree6", "tree7", "dest6", "hl.txt", "out_jct",
    ]
    .map(|name| fixture.proj.join(name));

    for (path, descriptor) in &before {
        if moved.iter().any(|name| path.starts_with(name)) {
            continue;
        }

        assert_eq!(
            after.get(path),
            Some(descriptor),
            "{tier:?}: {} was changed",
            path.display()
        );
    }

    assert!(
        !data_dir().join("confine").join("journal.json").exists(),
        "{tier:?}: the journal was left"
    );
}

#[test]
fn tier_b_confines_the_commands_and_leaves_the_folders_as_they_were() {
    let _serial = setup();

    winconfine::force_tier(Some(Tier::AppContainer));
    the_matrix(Tier::AppContainer);
}

#[test]
fn tier_a_confines_the_commands_and_changes_no_permission() {
    let _serial = setup();

    if !has_container("tier A") {
        return;
    }

    winconfine::force_tier(Some(Tier::Container));
    the_matrix(Tier::Container);
}

/// The tiers a test that runs in each is run in: Tier A only where the machine has the container.
fn tiers(what: &str) -> Vec<Tier> {
    let mut tiers = vec![Tier::AppContainer];

    if has_container(what) {
        tiers.insert(0, Tier::Container);
    }

    tiers
}

#[test]
fn a_link_made_between_two_commands_is_closed_in_both_tiers() {
    let _serial = setup();

    for tier in tiers("a late link in tier A") {
        winconfine::force_tier(Some(tier));

        let fixture = Fixture::new(&format!("confine-late-{tier:?}").to_lowercase());
        let policy = policy(&fixture.roots(), NetworkTier::Off);
        let first = say(
            Dialect::PowerShell,
            "try { Get-Content -LiteralPath a.txt -ErrorAction Stop } catch { 'FAILED in ' + (Get-Location).Path + ' / ' + [Environment]::CurrentDirectory + ': ' + $_.Exception.Message }",
            &fixture.proj,
            &policy,
        );

        assert_eq!(
            first.trim(),
            "inside",
            "{tier:?}: the first command, in the approved folder"
        );

        // Made after the first command, by something outside the confinement: the walk of the next command names it.
        std::fs::hard_link(
            fixture.outside.join("secret.txt"),
            fixture.proj.join("late.txt"),
        )
        .unwrap();

        let second = say(
            Dialect::PowerShell,
            "try { Get-Content -LiteralPath late.txt -ErrorAction Stop; 'read' } catch { 'denied' }",
            &fixture.proj,
            &policy,
        );

        assert_eq!(second.trim(), "denied", "{tier:?}: {second}");

        winconfine::end_session();
    }
}

#[test]
fn the_wrapped_windows_powershell_works_in_both_tiers() {
    let _serial = setup();

    for tier in tiers("windows powershell 5.1 in tier A") {
        winconfine::force_tier(Some(tier));

        let fixture = Fixture::new(&format!("confine-ps51-{tier:?}").to_lowercase());
        let policy = policy(&fixture.roots(), NetworkTier::Off);
        let output = say(
            Dialect::PowerShell51,
            "Get-ChildItem -LiteralPath . | Measure-Object | ForEach-Object { 'count=' + $_.Count }; Add-Type -TypeDefinition 'public class T { public static int Two() { return 2; } }'; 'two=' + [T]::Two()",
            &fixture.proj,
            &policy,
        );

        assert!(
            output.contains("count=") && output.contains("two=2"),
            "{tier:?}: {output}"
        );

        winconfine::end_session();
    }
}

/// A command that starts a child of its own, writes the two process ids to `pids` (or, if it fails, `ERR` and why) and waits for
/// the child. The child is a second PowerShell that sleeps: it needs no network (a ping would end at once where there is none).
fn tree_command(pids: &Path) -> String {
    format!(
        "try {{ $ErrorActionPreference = 'Stop'; $exe = Join-Path $PSHOME ($(if ($PSVersionTable.PSVersion.Major -ge 6) {{ 'pwsh.exe' }} else {{ 'powershell.exe' }})); $i = [System.Diagnostics.ProcessStartInfo]::new($exe, '-NoLogo -NoProfile -NonInteractive -Command Start-Sleep -Seconds 120'); $i.UseShellExecute = $false; $i.CreateNoWindow = $true; $p = [System.Diagnostics.Process]::Start($i); Set-Content -Path '{file}' -Value \"$PID $($p.Id)\"; $p.WaitForExit() }} catch {{ Set-Content -Path '{file}' -Value ('ERR ' + $_.Exception.Message) }}",
        file = winpath::plain(pids).display()
    )
}

#[test]
fn a_cancelled_confined_command_leaves_no_process_running() {
    let _serial = setup();

    for tier in tiers("a cancel in tier A") {
        winconfine::force_tier(Some(tier));

        let fixture = Fixture::new(&format!("confine-cancel-{tier:?}").to_lowercase());
        let policy = Arc::new(policy(&fixture.roots(), NetworkTier::Off));
        let pids = fixture.proj.join("pids.txt");
        let line = tree_command(&pids);
        let warmed = Instant::now();

        assert_eq!(
            say(
                Dialect::PowerShell,
                "Write-Output ready",
                &fixture.proj,
                &policy
            )
            .trim(),
            "ready"
        );

        let within = patience(warmed.elapsed());
        let group = Arc::new(Group::default());
        let running = {
            let (group, policy, cwd) = (
                Arc::clone(&group),
                Arc::clone(&policy),
                fixture.proj.clone(),
            );

            std::thread::spawn(move || {
                shell::run_with(
                    &line,
                    &cwd,
                    &RunOptions {
                        timeout: Duration::from_secs(240),
                        cap: 64 * 1024,
                        spawn: shell::SpawnSpec {
                            sandbox: Some(&policy),
                            clear_env: true,
                            dialect: Dialect::PowerShell,
                            require_job: true,
                            fallback_unsandboxed: false,
                        },
                        owner: Some(group.owner()),
                    },
                )
            })
        };
        let found = pids_in(&format!("{tier:?}"), &pids, within);

        group.kill_all();

        let result = running.join().unwrap();

        assert_eq!(
            result.as_ref().err().map(String::as_str),
            Some("cancelled"),
            "{tier:?}: {result:?}"
        );

        for pid in found {
            gone(
                &format!("{tier:?}: a process of the cancelled command"),
                pid,
            );
        }

        winconfine::end_session();
    }
}
