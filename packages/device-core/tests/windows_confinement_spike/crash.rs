//! Tier B's ACE journal under a crash. A child process grants a container identity access to a tree of thousands of files by the
//! walk of `acl.rs` and is killed after a fixed number of objects; the descriptors of every object are compared, as exact
//! text, with a baseline taken from the same fresh tree before the grant, after the kill and after the journal's recovery. The
//! tree also holds a hard link to a file outside it, a junction to a folder outside it and a symbolic link to the outside file.
//! The system's own propagation is run once, as the comparison it is.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::container;
use crate::journal::Journal;
use crate::matrix::Fx;
use crate::report::fact;
use crate::sys::{self, Sid};

const TIER: &str = "B journal";
const MODIFY: u32 = 0x0013_01BF;

fn snapshot(roots: &[&Path]) -> BTreeMap<PathBuf, String> {
    let mut paths = Vec::new();

    for root in roots {
        crate::acl::walk(root, &mut paths);
    }

    paths
        .into_iter()
        .map(|path| {
            let descriptor = sys::sddl_of(&path).unwrap_or_else(|error| format!("<{error}>"));

            (path, descriptor)
        })
        .collect()
}

/// How many descriptors differ from `before`, and the first one verbatim.
fn difference(
    before: &BTreeMap<PathBuf, String>,
    now: &BTreeMap<PathBuf, String>,
) -> (usize, String) {
    let mut count = 0;
    let mut first = String::new();

    for (path, descriptor) in before {
        let current = now.get(path);

        if current != Some(descriptor) {
            count += 1;

            if first.is_empty() {
                first = format!(
                    "{}: before {descriptor} / now {}",
                    path.display(),
                    current.map_or("<missing>", |c| c.as_str())
                );
            }
        }
    }

    (count, first)
}

fn holding(now: &BTreeMap<PathBuf, String>, sid: &Sid) -> usize {
    let text = sid.text();

    now.values()
        .filter(|descriptor| descriptor.contains(&text))
        .count()
}

/// A tree whose objects inherit their descriptor from the root (the usual state of a project folder), with a hard link, a
/// junction and a symbolic link that lead outside it.
struct Tree {
    root: PathBuf,
    outside: PathBuf,
    outside_dir: PathBuf,
    roots: Vec<PathBuf>,
}

fn build_tree(base: &Path, name: &str, files: usize) -> Tree {
    let root = base.join(name);
    let outside_dir = base.join(format!("{name}-outside-folder"));
    let outside = base.join(format!("{name}-outside")).join("target.txt");

    for folder in [&root, &outside_dir, outside.parent().unwrap()] {
        std::fs::create_dir_all(folder).expect("create a folder");
    }

    // An entry on the empty root that its descendants inherit: every object made below gets an inherited descriptor.
    if let Ok(users) = Sid::parse("S-1-5-32-545") {
        let _ = sys::grant(&root, &users, 0x0012_00A9, true);
    }

    for folder in 0..files.div_ceil(100) {
        let directory = root.join(format!("d{folder:04}"));

        std::fs::create_dir_all(&directory).expect("create a tree folder");

        for file in 0..100.min(files - folder * 100) {
            std::fs::write(directory.join(format!("f{file:03}.txt")), "x")
                .expect("write a tree file");
        }
    }

    std::fs::write(&outside, "outside file").expect("write the outside file");
    std::fs::write(outside_dir.join("inner.txt"), "outside folder")
        .expect("write the outside folder's file");

    let _ = std::fs::hard_link(&outside, root.join("d0000").join("hl.txt"));
    let _ = Command::new("cmd.exe")
        .args(["/c", "mklink", "/J"])
        .arg(root.join("jl"))
        .arg(&outside_dir)
        .output();
    let _ = Command::new("cmd.exe")
        .args(["/c", "mklink"])
        .arg(root.join("sl.txt"))
        .arg(&outside)
        .output();

    Tree {
        roots: vec![root.clone(), outside.clone(), outside_dir.clone()],
        root,
        outside,
        outside_dir,
    }
}

impl Tree {
    fn snapshot(&self) -> BTreeMap<PathBuf, String> {
        snapshot(&self.roots.iter().map(PathBuf::as_path).collect::<Vec<_>>())
    }

    /// Whether the files and the folder outside the tree now name the identity.
    fn outside_reached(&self, now: &BTreeMap<PathBuf, String>, sid: &Sid) -> String {
        let text = sid.text();
        let named = |path: &Path| now.get(path).is_some_and(|d| d.contains(&text));

        format!(
            "outside file {}; file behind the junction {}; outside folder {}",
            if named(&self.outside) {
                "REACHED"
            } else {
                "untouched"
            },
            if named(&self.outside_dir.join("inner.txt")) {
                "REACHED"
            } else {
                "untouched"
            },
            if named(&self.outside_dir) {
                "REACHED"
            } else {
                "untouched"
            },
        )
    }
}

/// Touches a marker the parent waits for.
fn signal(folder: &Path, name: &str) {
    let _ = std::fs::write(folder.join(name), "");
}

/// Child: journal the whole plan, then change the objects one by one; at `pause_after` objects it says so and waits to be killed.
pub fn grant_child(args: &[String]) -> i32 {
    let (journal, root, sid, signals) = (
        Path::new(&args[0]),
        Path::new(&args[1]),
        &args[2],
        Path::new(&args[3]),
    );
    let pause_after: usize = args[4].parse().unwrap_or(usize::MAX);
    let Ok(sid) = Sid::parse(sid) else { return 2 };
    let mut journal = Journal::open(journal);
    let result = journal.grant_tree(root, &sid, MODIFY, |changed| {
        if changed == 0 {
            signal(signals, "journalled");
        }

        if changed == pause_after {
            signal(signals, "paused");
            std::thread::sleep(Duration::from_secs(600));
        }
    });

    signal(signals, "applied");

    i32::from(result.is_err())
}

/// Child: recover from the journal, and at `pause_after` objects restored say so and wait to be killed.
pub fn revoke_child(args: &[String]) -> i32 {
    let (journal, signals) = (Path::new(&args[0]), Path::new(&args[1]));
    let pause_after: usize = args[2].parse().unwrap_or(usize::MAX);

    signal(signals, "journalled");

    Journal::recover_with(journal, |done| {
        if done == pause_after {
            signal(signals, "paused");
            std::thread::sleep(Duration::from_secs(600));
        }
    });

    signal(signals, "applied");

    0
}

/// Child: register an AppContainer profile (journalled first) and wait to be killed.
pub fn profile_child(args: &[String]) -> i32 {
    let (journal, name, signals) = (Path::new(&args[0]), &args[1], Path::new(&args[2]));
    let mut journal = Journal::open(journal);

    if journal.note_profile(name).is_err() {
        return 3;
    }

    let created = container::create(name);

    signal(signals, if created.is_ok() { "created" } else { "failed" });
    std::thread::sleep(Duration::from_secs(120));

    0
}

fn wait_for(path: &Path, limit: Duration) -> bool {
    let started = Instant::now();

    while !path.exists() {
        if started.elapsed() > limit {
            return false;
        }

        std::thread::sleep(Duration::from_millis(5));
    }

    true
}

fn spawn(arguments: &[&str]) -> Option<std::process::Child> {
    Command::new(std::env::current_exe().ok()?)
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
}

pub fn run(fx: &Fx) {
    let files: usize = std::env::var("SPIKE_TREE_FILES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(6000);
    let base = fx.root.join("crash");

    std::fs::create_dir_all(&base).expect("create the crash folder");

    let sid = match container::derive(&format!("neore.spike.{}.tree", fx.pid)) {
        Ok(sid) => sid,
        Err(error) => {
            fact(TIER, "identity for the tree", "derive", "ok", &error);

            return;
        }
    };

    // The system's own propagation, once: what it costs, what it reaches, what the revoke leaves.
    {
        let tree = build_tree(&base, "system", files);
        let original = tree.snapshot();
        let started = Instant::now();
        let granted = sys::grant(&tree.root, &sid, MODIFY, true);
        let grant_time = started.elapsed();
        let during = tree.snapshot();
        let started = Instant::now();
        let revoked = sys::revoke(&tree.root, &sid);
        let revoke_time = started.elapsed();
        let (different, first) = difference(&original, &tree.snapshot());

        fact(
            TIER,
            "the system's propagation: grant, then revoke (for comparison)",
            &format!("{files} files, inherited descriptors, a hard link, a junction and a symbolic link leading outside"),
            "",
            &format!(
                "grant {:?} in {} ms: {} objects name the identity, {}; revoke {:?} in {} ms: {different} of {} descriptors differ from the original {first}",
                granted,
                grant_time.as_millis(),
                holding(&during, &sid),
                tree.outside_reached(&during, &sid),
                revoked,
                revoke_time.as_millis(),
                original.len()
            ),
        );
    }

    // The walked grant, uninterrupted.
    let calibration = {
        let tree = build_tree(&base, "walk", files);
        let original = tree.snapshot();

        // What a list of paths for the container costs: the walk that finds files with several names and links.
        let started = Instant::now();
        let found = crate::acl::names(&tree.root);

        fact(
            TIER,
            "walk the tree for files with several names and links (the container's deny list)",
            &format!("{files} files, inherited descriptors, a hard link, a junction and a symbolic link leading outside"),
            "",
            &format!(
                "{} found in {} ms: {}",
                found.len(),
                started.elapsed().as_millis(),
                found
                    .iter()
                    .map(|(path, why)| format!("{} ({why})", path.display()))
                    .collect::<Vec<_>>()
                    .join("; ")
            ),
        );
        let journal_path = base.join("walk.json");
        let mut journal = Journal::open(&journal_path);
        let started = Instant::now();
        let result = journal.grant_tree(&tree.root, &sid, MODIFY, |_| {});
        let grant_time = started.elapsed();
        let during = tree.snapshot();
        let summary = match &result {
            Ok(granted) => format!(
                "{} objects changed, {} failed{}, {} left out: {}",
                granted.changed,
                granted.failed.len(),
                granted
                    .failed
                    .first()
                    .map_or(String::new(), |f| format!(" (first: {f})")),
                granted.skipped.len(),
                granted
                    .skipped
                    .iter()
                    .take(6)
                    .map(|(p, why)| format!("{} ({why})", p.display()))
                    .collect::<Vec<_>>()
                    .join("; ")
            ),
            Err(error) => format!("error {error}"),
        };
        let started = Instant::now();
        let lines = Journal::recover(&journal_path);
        let recovery_time = started.elapsed();
        let (different, first) = difference(&original, &tree.snapshot());

        fact(
            TIER,
            "the walked grant, uninterrupted, then the recovery",
            &format!("{files} files, inherited descriptors, a hard link, a junction and a symbolic link leading outside"),
            "0 descriptors differ",
            &format!(
                "{summary}; grant {} ms, {} objects name the identity, {}; recovery {} ms: {different} of {} descriptors differ from the original {first}; {}",
                grant_time.as_millis(),
                holding(&during, &sid),
                tree.outside_reached(&during, &sid),
                recovery_time.as_millis(),
                original.len(),
                lines.join(" / ")
            ),
        );

        result.map(|g| g.changed).unwrap_or(0)
    };

    // Crashes, at a fixed number of objects. Each case starts from a fresh tree and is compared with its own baseline.
    let cases: [(&str, &str, usize); 5] = [
        (
            "grant killed right after the plan is journalled (0 objects changed)",
            "grant",
            0,
        ),
        ("grant killed after 1000 objects", "grant", 1000),
        ("grant killed after 3000 objects", "grant", 3000),
        (
            "grant killed one object before the end",
            "grant",
            calibration.saturating_sub(1),
        ),
        (
            "recovery killed after 3000 objects restored",
            "revoke",
            3000,
        ),
    ];

    for (index, (label, kind, count)) in cases.into_iter().enumerate() {
        let tree = build_tree(&base, &format!("case{index}"), files);
        let original = tree.snapshot();
        let signals = base.join(format!("signals-{index}"));
        let journal_path = base.join(format!("case-{index}.json"));
        let _ = std::fs::create_dir_all(&signals);
        let sid_text = sid.text();
        let tree_text = tree.root.display().to_string();
        let signals_text = signals.display().to_string();
        let journal_text = journal_path.display().to_string();
        let count_text = count.to_string();

        if kind == "revoke" {
            let mut journal = Journal::open(&journal_path);

            if let Err(error) = journal.grant_tree(&tree.root, &sid, MODIFY, |_| {}) {
                fact(TIER, label, "setup grant", "ok", &format!("error {error}"));

                continue;
            }
        }

        let child = if kind == "grant" {
            spawn(&[
                "grant-child",
                &journal_text,
                &tree_text,
                &sid_text,
                &signals_text,
                &count_text,
            ])
        } else {
            spawn(&["revoke-child", &journal_text, &signals_text, &count_text])
        };
        let Some(mut child) = child else {
            fact(TIER, label, "spawn the child", "ok", "could not start");

            continue;
        };

        let journalled = wait_for(&signals.join("journalled"), Duration::from_secs(60));
        let paused = wait_for(&signals.join("paused"), Duration::from_secs(120));
        let finished_before_kill = signals.join("applied").exists();
        let _ = child.kill();
        let _ = child.wait();
        let killed = tree.snapshot();
        let (differing_after_kill, _) = difference(&original, &killed);
        let started = Instant::now();
        let lines = Journal::recover(&journal_path);
        let recovery_time = started.elapsed();
        let recovered = tree.snapshot();
        let (after_recovery, example) = difference(&original, &recovered);
        let second = Journal::recover(&journal_path);
        let (after_second, _) = difference(&original, &tree.snapshot());

        fact(
            TIER,
            label,
            &format!("{kind}-child killed at {count} objects"),
            "recovered fully",
            &format!(
                "{}: plan journalled: {journalled}; reached the pause: {paused}; had finished before the kill: {finished_before_kill}; after the kill {} objects name the identity and {differing_after_kill} of {} descriptors differ from this case's baseline; after the recovery ({} ms) {} name it and {after_recovery} differ; after a second recovery {} differ ({} lines); {example}; recovery: {}",
                if after_recovery == 0 && after_second == 0 && holding(&recovered, &sid) == 0 {
                    "recovered fully"
                } else {
                    "NOT recovered"
                },
                holding(&killed, &sid),
                original.len(),
                recovery_time.as_millis(),
                holding(&recovered, &sid),
                after_second,
                second.len(),
                lines.join(" / ")
            ),
        );
    }

    profile_crash(fx, &base);
}

/// A profile left by a crash: what it leaves behind, and whether the journal removes it.
fn profile_crash(fx: &Fx, base: &Path) {
    let name = format!("neore.spike.{}.crash", fx.pid);
    let signals = base.join("signals-profile");
    let journal = base.join("profile.json");
    let mappings = r"HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings";
    let _ = std::fs::create_dir_all(&signals);
    let query = || {
        crate::env::capture(
            "reg.exe",
            &["query", mappings, "/s"],
            Duration::from_secs(60),
        )
    };
    let packages = PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_default())
        .join("Packages")
        .join(&name);
    let before = query();
    let sid_before = before.matches("S-1-15-2-").count();
    let Some(mut child) = spawn(&[
        "profile-child",
        &journal.display().to_string(),
        &name,
        &signals.display().to_string(),
    ]) else {
        fact(TIER, "profile crash", "spawn", "ok", "could not start");

        return;
    };
    let created = wait_for(&signals.join("created"), Duration::from_secs(30));
    let _ = child.kill();
    let _ = child.wait();
    let after_kill = query();
    let leftover_sids = after_kill.matches("S-1-15-2-").count();
    let folder = packages.exists();
    let lines = Journal::recover(&journal);
    let after_recovery = query();

    fact(
        TIER,
        "an AppContainer profile left by a crash",
        &format!("profile {name} created, then the process killed"),
        "",
        &format!(
            "profile created: {created}; mapping entries {sid_before} before, {leftover_sids} after the kill, {} after the recovery; profile folder present after the kill: {folder}, after the recovery: {}; recovery: {}",
            after_recovery.matches("S-1-15-2-").count(),
            packages.exists(),
            lines.join(" / ")
        ),
    );
}
