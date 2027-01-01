//! `usage::read` against real processes, on every system: a tree of this test binary started again, and what a sample may cost.

use std::io::{BufRead, BufReader, Read};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::time::{Duration, Instant};

use device_core::usage::{self, stop, Identity, Request, Stopped, Usage};

fn read(roots: &[u32], known: &[Identity]) -> std::io::Result<Vec<Usage>> {
    usage::read(&Request {
        roots,
        known,
        groups: &[],
        disk: true,
    })
}

/// Which part of the tree a copy of this binary plays; unset in the run that tests.
const ROLE: &str = "NEORE_USAGE_ROLE";
const HELD_KB: u64 = 64 * 1024;
const OURS: usize = 50;
/// A program written in JavaScript has about this many. The shells and small tools between them have one.
const THREADS: usize = 12;

/// This binary again as `role`. Whatever its place in the tree, it ends once nobody holds the other end of its input.
fn start(role: &str, input: Stdio) -> Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "plays_its_role", "--nocapture"])
        .env(ROLE, role)
        .stdin(input)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap()
}

fn wait_for_end_of_input() {
    let _ = std::io::stdin().read_to_end(&mut Vec::new());
}

/// Reads what the other says after `word`, past the lines of the test harness.
fn heard(output: &mut BufReader<ChildStdout>, word: &str) -> u32 {
    let mut line = String::new();

    loop {
        line.clear();
        assert_ne!(output.read_line(&mut line).unwrap(), 0, "it ended early");

        if let Some(at) = line.find(word) {
            return line[at + word.len()..].trim().parse().unwrap();
        }
    }
}

/// Not a test of its own: what the copies of this binary run.
#[test]
fn plays_its_role() {
    match std::env::var(ROLE).as_deref() {
        // Uses the processor for a while and ends.
        Ok("burner") => {
            let begun = Instant::now();
            let mut value = 1u64;

            while begun.elapsed() < Duration::from_millis(400) {
                value = std::hint::black_box(value.wrapping_mul(31));
            }
        }
        // Holds memory that no other process has.
        Ok("holder") => {
            let held = vec![7u8; HELD_KB as usize * 1024];

            println!("holds {}", std::process::id());
            wait_for_end_of_input();
            std::hint::black_box(&held);
        }
        // The root: one child that has ended, one that runs.
        Ok("root") => {
            assert!(start("burner", Stdio::null()).wait().unwrap().success());

            let mut holder = start("holder", Stdio::inherit());
            let pid = heard(&mut BufReader::new(holder.stdout.take().unwrap()), "holds ");

            println!("root {pid}");
            wait_for_end_of_input();
            let _ = holder.wait();
        }
        Ok("many") => {
            let children: Vec<Child> = (1..OURS)
                .map(|index| {
                    start(
                        if index % 2 == 0 {
                            "idle"
                        } else {
                            "idle with threads"
                        },
                        Stdio::inherit(),
                    )
                })
                .collect();

            for mut child in children {
                heard(&mut BufReader::new(child.stdout.take().unwrap()), "idle ");
            }

            println!("root 0");
            wait_for_end_of_input();
        }
        Ok(role @ ("idle" | "idle with threads")) => {
            for _ in 1..if role == "idle" { 1 } else { THREADS } {
                std::thread::spawn(|| std::thread::sleep(Duration::from_secs(600)));
            }

            println!("idle 0");
            wait_for_end_of_input();
        }
        _ => return,
    }

    // Without the test harness's closing words, which nobody reads any more.
    std::process::exit(0);
}

struct Tree {
    /// Closed by the drop, which ends the whole tree.
    _input: ChildStdin,
    root: Child,
}

fn tree(role: &str) -> (Tree, u32) {
    let mut root = start(role, Stdio::piped());
    let input = root.stdin.take().unwrap();
    let said = heard(&mut BufReader::new(root.stdout.take().unwrap()), "root ");

    (
        Tree {
            _input: input,
            root,
        },
        said,
    )
}

fn row(rows: &[Usage], pid: u32) -> &Usage {
    rows.iter()
        .find(|row| row.id.pid == pid)
        .unwrap_or_else(|| panic!("{pid} is not in {rows:?}"))
}

#[test]
fn reads_a_tree_and_what_is_left_of_it() {
    let (mut tree, holder) = tree("root");
    let root = tree.root.id();
    let rows = read(&[root, holder], &[]).unwrap();

    assert_eq!(rows.len(), 2, "the tree alone, each process once: {rows:?}");
    assert_eq!(row(&rows, root).parent, std::process::id());
    assert_eq!(row(&rows, holder).parent, root);
    // The kernel keeps 15 letters of it on Linux and more elsewhere.
    assert!(
        row(&rows, holder).name.starts_with("usage-"),
        "{:?}",
        row(&rows, holder)
    );

    let held = row(&rows, holder).figures.as_ref().unwrap();

    assert!((HELD_KB..HELD_KB * 2).contains(&held.memory_kb), "{held:?}");

    // Of about 0.4 seconds, less on a busy computer. A wrong unit would be far off: 41 times on Apple silicon.
    let reaped = row(&rows, root).figures.as_ref().unwrap().reaped;

    if cfg!(windows) {
        assert_eq!(reaped, None);
    } else {
        assert!((0.02..1.0).contains(&reaped.unwrap()), "{reaped:?}");
    }

    // Every process tells what it read of a disk but on Windows; none of these has to have read any.
    assert_eq!(held.disk.is_some(), !cfg!(windows), "{held:?}");

    // The root goes, and its child stays: only who knows the child finds it, by pid and start.
    let known = row(&rows, holder).id;
    let other = Identity {
        started: known.started + 1,
        ..known
    };

    tree.root.kill().unwrap();
    tree.root.wait().unwrap();

    // Windows can list a process for a moment after it was waited for, with its memory already given back.
    let begun = Instant::now();
    let mut left = read(&[root], &[other]).unwrap();

    while cfg!(windows) && !left.is_empty() && begun.elapsed() < Duration::from_secs(10) {
        std::thread::sleep(Duration::from_millis(10));
        left = read(&[root], &[other]).unwrap();
    }

    assert_eq!(left, []);
    assert_eq!(read(&[root], &[known]).unwrap()[0].id, known);

    // Or by the group it kept, which only macOS lists. Of this test's own group, as nothing here makes another.
    let grouped = usage::read(&Request {
        groups: &[row(&rows, holder).group],
        ..Request::default()
    })
    .unwrap();

    assert_eq!(
        grouped.iter().any(|row| row.id == known),
        cfg!(target_os = "macos")
    );
}

/// An agent as the desktop starts it on Linux. Only where the systemd of a logged-in person answers and counts the memory of a scope,
/// which it does not on a CI runner.
#[cfg(target_os = "linux")]
#[test]
fn reads_a_scope_as_one_with_what_ended_in_it() {
    let scope = |name: &str| {
        let mut command = Command::new("systemd-run");

        command.args(["--user", "--scope", "--quiet", "--collect"]);
        command.args(["-p", "MemoryHigh=50%", &format!("--unit={name}")]);
        command
    };

    if !scope("neore-usage-probe")
        .args(["/bin/sh", "-c"])
        .arg("test -e /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.stat")
        .status()
        .is_ok_and(|status| status.success())
    {
        eprintln!("left out: no scope can be had here");
        return;
    }

    let mut root = scope(&format!("neore-agent-{}.scope", std::process::id()))
        .arg(std::env::current_exe().unwrap())
        .args(["--exact", "plays_its_role", "--nocapture"])
        .env(ROLE, "root")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let holder = heard(&mut BufReader::new(root.stdout.take().unwrap()), "root ");
    let rows = read(&[root.id(), holder], &[]).unwrap();
    // The child was seen by itself before: it is there once, and still only in the figures of the scope.
    let known = read(&[root.id()], &[row(&rows, holder).id]).unwrap();

    drop(root.stdin.take());
    root.wait().unwrap();

    let (whole, member) = (row(&rows, root.id()), row(&rows, holder));
    let figures = whole.figures.as_ref().unwrap();

    assert!(
        (HELD_KB..HELD_KB * 2).contains(&figures.memory_kb),
        "{whole:?}"
    );
    assert!((0.2..2.0).contains(&figures.cpu), "{whole:?}");
    assert_eq!((whole.within, member.within), (None, Some(root.id())));
    assert_eq!(rows.len(), 2, "each process once: {rows:?}");
    assert_eq!(known.len(), 2, "each process once: {known:?}");
    assert_eq!(row(&known, holder).within, Some(root.id()));
}

#[test]
fn stops_the_process_that_was_meant_and_no_other() {
    let (mut tree, holder) = tree("root");
    let rows = read(&[tree.root.id()], &[]).unwrap();
    let (root, holder) = (row(&rows, tree.root.id()).id, row(&rows, holder).id);
    // The same pid, given to another process: what a list from a moment ago would name.
    let another = Identity {
        started: holder.started + 1,
        ..holder
    };

    assert_eq!(stop(another, false), Stopped::Gone);
    assert_eq!(stop(another, true), Stopped::Gone);
    assert_eq!(read(&[root.pid], &[]).unwrap().len(), 2, "both still run");

    // This process never, and nothing that every process stands below.
    let own = read(&[std::process::id()], &[]).unwrap()[0].id;

    assert_eq!(stop(own, true), Stopped::Refused);
    assert_eq!(
        stop(Identity { pid: 1, started: 0 }, true),
        Stopped::Refused
    );
    assert_eq!(
        stop(Identity { pid: 0, started: 0 }, true),
        Stopped::Refused
    );

    assert_eq!(stop(holder, false), Stopped::Signalled);

    let begun = Instant::now();

    while read(&[], &[holder])
        .unwrap()
        .iter()
        .any(|row| !row.has_ended)
    {
        assert!(begun.elapsed() < Duration::from_secs(10), "it still runs");
        std::thread::sleep(Duration::from_millis(20));
    }

    assert_eq!(stop(root, true), Stopped::Signalled);
    assert!(!tree.root.wait().unwrap().success());
    assert_eq!(stop(root, true), Stopped::Gone);
}

#[test]
fn counts_the_processor_time_in_seconds() {
    let own = std::process::id();
    let cpu = || {
        read(&[own], &[])
            .unwrap()
            .into_iter()
            .find(|row| row.id.pid == own)
            .unwrap()
            .figures
            .unwrap()
            .cpu
    };
    let (before, used) = (cpu(), thread_seconds());

    // Long enough for the clocks that count in steps of 16 milliseconds.
    while thread_seconds() - used < 0.3 {
        std::hint::black_box(0);
    }

    let spent = cpu() - before;

    // The other tests of this run may use some too.
    assert!((0.2..3.0).contains(&spent), "{spent}");
}

/// The processor time of this thread alone: the other tests run beside it.
#[cfg(unix)]
fn thread_seconds() -> f64 {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };

    // SAFETY: an out-parameter of the right type.
    assert_eq!(
        unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut time) },
        0
    );
    time.tv_sec as f64 + time.tv_nsec as f64 / 1e9
}

#[cfg(windows)]
fn thread_seconds() -> f64 {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::{GetCurrentThread, GetThreadTimes};

    let mut times = [FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    }; 4];
    let [created, ended, kernel, user] = &mut times;

    // SAFETY: the pseudo handle of this thread and four out-parameters.
    assert_ne!(
        unsafe { GetThreadTimes(GetCurrentThread(), created, ended, kernel, user) },
        0
    );

    [*kernel, *user]
        .iter()
        .map(|time| (u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime)) as f64)
        .sum::<f64>()
        / 1e7
}

/// Programs that end with this value, also when a test fails.
struct Others(Vec<Child>);

impl Drop for Others {
    fn drop(&mut self) {
        for child in &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Starts other programs until about 800 processes run. Not on Windows, where starting one is slow: the runner's own must do.
#[cfg(unix)]
fn others() -> Others {
    let running = Command::new("/bin/ps").arg("-ax").output().unwrap().stdout;
    let running = running.iter().filter(|&&byte| byte == b'\n').count();

    Others(
        (running..800)
            .map(|_| Command::new("/bin/sleep").arg("300").spawn().unwrap())
            .collect(),
    )
}

#[cfg(windows)]
fn others() -> Others {
    Others(Vec::new())
}

/// How much more one small file of `/proc` costs here than on the computer the budget was set on, never less than 1. A sample on Linux is
/// hundreds of them, and a runner that watches every file that is opened takes several times as long for each.
#[cfg(target_os = "linux")]
fn slowness() -> f64 {
    /// Milliseconds of processor time for a file on that computer.
    const USUAL: f64 = 0.0015;
    const FILES: u32 = 2000;

    let begun = thread_seconds();

    for _ in 0..FILES {
        let mut file = std::fs::File::open("/proc/self/statm").unwrap();

        assert_ne!(file.read(&mut [0; 256]).unwrap(), 0);
    }

    let file = (thread_seconds() - begun) * 1000.0 / f64::from(FILES);

    println!("one file: {file:.4} ms of processor time");
    (file / USUAL).max(1.0)
}

#[cfg(not(target_os = "linux"))]
fn slowness() -> f64 {
    1.0
}

/// The budget of one sample: 2 milliseconds of processor time with 800 processes, 50 of them ours, and 20 on Windows.
#[test]
fn a_sample_stays_in_its_budget() {
    let (tree, _) = tree("many");
    let _others = others();
    let roots = [tree.root.id()];
    let samples = if cfg!(windows) { 40 } else { 50 };
    // The best of some rounds: another program on the computer can only make one slower.
    let best = (0..5)
        .map(|_| {
            let begun = thread_seconds();

            for _ in 0..samples {
                assert_eq!(read(&roots, &[]).unwrap().len(), OURS);
            }

            (thread_seconds() - begun) * 1000.0 / f64::from(samples)
        })
        .fold(f64::INFINITY, f64::min);

    // The app ships optimised code; this build may take twice as long.
    let budget = if cfg!(windows) { 20.0 } else { 2.0 }
        * if cfg!(debug_assertions) { 2.0 } else { 1.0 }
        * slowness();

    println!("one sample: {best:.3} ms of processor time");
    assert!(
        best <= budget,
        "one sample took {best:.3} ms of processor time"
    );
}
