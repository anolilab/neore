//! How long the first-party agent's file tools take, beside `rg` where there is one. Nothing here is asserted: it is a
//! measurement that is run by hand, so it is ignored, and it prints a table.
//!
//! ```text
//! cargo test --release --no-default-features --features agent --test agent_tool_latency -- --ignored --nocapture
//! ```
//!
//! Trees: this repository's root, and a generated tree of `NEORE_BENCH_FILES` (default 50,000) small files in
//! `NEORE_BENCH_TREE` (default `<temp dir>/neore-tool-latency-tree`, made on the first run and kept: delete the folder to
//! make it again). `NEORE_BENCH_ROOT` names another tree to measure instead of this repository's root. Each call is made
//! once ("first": the tree is in the page cache only if something read it lately, and this program cannot empty that
//! cache without root) and then `NEORE_BENCH_RUNS` times (default 5). Wall time moves with whatever else the machine is
//! doing, so the processor time of each call is printed too, and the load average before and after.
//!
//! A tool stops at a limit (20,000 entries, 5 s, its result cap) where `rg` does not, so a row that hit one is not a
//! like-for-like comparison: what it hit is printed beside it, and every tree is also measured on a part of it that is
//! under the entry limit (a "scope"), where both read the same files.
#![cfg(all(feature = "agent", unix))]

#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use toolkit::{armed, call};

fn setting(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

/// A word no file of any tree holds, and one that a few files of the generated tree hold. Built from two halves, so that this
/// file does not hold either whole (a search of the repository would find it here).
fn absent_word() -> String {
    format!("zzqx_{}_zzqx", "absent")
}

fn rare_word() -> String {
    format!("needle_{}_7", "marker")
}

/// A small source-like file: a few dozen short lines, so that reading one is a few KiB.
fn small_file(folder: usize, file: usize) -> String {
    let mut text = format!("// file {folder}/{file}\nuse std::fmt;\n\n");

    for line in 0..40 {
        text.push_str(&format!(
            "pub fn item_{folder}_{file}_{line}(value: u64) -> u64 {{ value.wrapping_mul({line}) + {file} }}\n"
        ));
    }

    if file == 7 {
        text.push_str(&format!(
            "// the marker that a few files hold: {}\n",
            rare_word()
        ));
    }

    text
}

/// `files` small files, 100 to a folder and 100 folders to a set (`set_0/pkg_000/src/module_000.rs`: a set is about 10,200
/// entries, under the tools' limit of 20,000), and one file of 1,000 lines. Made once.
fn generate(tree: &Path, files: usize) {
    if tree.join("bench_1000_lines.txt").is_file() {
        return;
    }

    for number in 0..files.div_ceil(100) {
        let dir = tree.join(format!("set_{}/pkg_{:03}/src", number / 100, number % 100));

        std::fs::create_dir_all(&dir).unwrap();

        for file in 0..100.min(files - number * 100) {
            std::fs::write(
                dir.join(format!("module_{file:03}.rs")),
                small_file(number, file),
            )
            .unwrap();
        }
    }

    // Last: this file says the tree is whole.
    write_thousand_lines(tree);
}

fn write_thousand_lines(tree: &Path) {
    let lines: String = (0..1000)
        .map(|line| {
            format!(
                "line {line:04} alpha of a file with a thousand lines, and some more text to it\n"
            )
        })
        .collect();

    std::fs::write(tree.join("bench_1000_lines.txt"), lines).unwrap();
}

fn median(times: &mut [Duration]) -> Duration {
    times.sort();
    times[times.len() / 2]
}

fn ms(time: Duration) -> String {
    format!("{:.1}", time.as_secs_f64() * 1000.0)
}

/// What the reply says about the limits it met: its closing notes, which name a limit only when one was hit.
fn hit(reply: &str) -> String {
    let header = reply.lines().next().unwrap_or("");
    let long = if reply.contains("lines too long for a pattern") {
        " [long lines left out]"
    } else {
        ""
    };
    let limits: Vec<&str> = reply
        .lines()
        .filter(|line| line.starts_with("[the result is incomplete"))
        .collect();

    if limits.is_empty() {
        format!("{header:.60}{long}")
    } else {
        format!(
            "{header:.40}{long} {}",
            limits
                .join(" ")
                .replace("[the result is incomplete: ", "[")
                .replace("; give a narrower path or glob]", "]")
        )
    }
}

struct Table {
    tree: String,
}

impl Table {
    fn row(&self, what: &str, runs: usize, mut each: impl FnMut() -> String) {
        let (started, cpu_before) = (Instant::now(), cpu());
        let said = each();
        let first = started.elapsed();
        let first_cpu = cpu() - cpu_before;
        let (mut times, mut cpus): (Vec<Duration>, Vec<Duration>) = (0..runs)
            .map(|_| {
                let (started, cpu_before) = (Instant::now(), cpu());

                each();

                (started.elapsed(), cpu() - cpu_before)
            })
            .unzip();
        let (low, high) = (
            times.iter().min().copied().unwrap(),
            times.iter().max().copied().unwrap(),
        );

        println!(
            "| {} | {what} | {} ({}) | {} | {}-{} | {} | {said} |",
            self.tree,
            ms(first),
            ms(first_cpu),
            ms(median(&mut times)),
            ms(low),
            ms(high),
            ms(median(&mut cpus)),
        );
    }
}

/// The processor time this process and the children it waited for have used: wall time moves with whatever else the
/// machine is doing, this much less so.
fn cpu() -> Duration {
    let time = |who| {
        // SAFETY: `getrusage` only writes the structure it is given.
        let usage = unsafe {
            let mut usage: libc::rusage = std::mem::zeroed();

            libc::getrusage(who, &mut usage);
            usage
        };
        let of =
            |value: libc::timeval| Duration::new(value.tv_sec as u64, value.tv_usec as u32 * 1000);

        of(usage.ru_utime) + of(usage.ru_stime)
    };

    time(libc::RUSAGE_SELF) + time(libc::RUSAGE_CHILDREN)
}

fn uptime() -> String {
    Command::new("uptime")
        .output()
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        .unwrap_or_default()
}

/// `rg` over `path` with the output thrown away; what the tools leave out by their own rules is left out by asking (a hidden
/// file is read, `.git` is not).
fn rg(path: &Path, args: &[&str]) -> String {
    let status = Command::new("rg")
        .args(["--hidden", "-g", "!.git", "--no-messages"])
        .args(args)
        .arg(path)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("rg");

    format!("exit {}", status.code().unwrap_or(-1))
}

/// The calls on `scope` (a folder below `root`; empty for the whole tree, which the tools stop in at their limits).
fn measure(name: &str, root: &Path, scope: &str, runs: usize) {
    let kit = armed(root);
    let table = Table {
        tree: format!("{name}, {}", if scope.is_empty() { "whole" } else { scope }),
    };
    let tool = |tool: &'static str, input: Value| {
        let (kit, root) = (&kit, root);
        let mut input = input;

        if !scope.is_empty() {
            input["path"] = json!(scope);
        }

        move || match call(kit, root, tool, input.clone()) {
            Ok(reply) => hit(&reply),
            Err(error) => format!("error: {error:.60}"),
        }
    };
    let (path, absent, rare) = (root.join(scope), absent_word(), rare_word());

    // A word no file holds (every file is read), and one that nearly every source file does (the reply fills at once).
    for (label, word) in [("absent word", absent.as_str()), ("common word", "use ")] {
        table.row(
            &format!("search, {label}"),
            runs,
            tool("search", json!({ "pattern": word })),
        );
        table.row(&format!("rg -F, {label}"), runs, || {
            rg(&path, &["-F", "-n", word])
        });
        table.row(&format!("rg -F -j1, {label}"), runs, || {
            rg(&path, &["-F", "-n", "-j1", word])
        });
    }

    table.row(
        "search, rare word",
        runs,
        tool("search", json!({ "pattern": rare })),
    );
    // The walk alone: nothing is opened for a name that nothing matches.
    table.row(
        "find_files, no name matches (the walk alone)",
        runs,
        tool("find_files", json!({ "pattern": absent })),
    );
    table.row(
        "find_files *.rs",
        runs,
        tool("find_files", json!({ "pattern": "*.rs" })),
    );
    table.row("rg --files -g *.rs", runs, || {
        rg(&path, &["--files", "-g", "*.rs"])
    });
    table.row("list", runs, tool("list", json!({})));
}

/// The tools that work on one file of 1,000 lines.
fn one_file(tree: &Path, runs: usize) {
    // A file an earlier run left changed is made again, so that a rerun starts where the first did.
    write_thousand_lines(tree);

    let kit = armed(tree);
    let table = Table {
        tree: "one file".to_owned(),
    };
    let file = "bench_1000_lines.txt";

    table.row("read_file, 1,000 lines", runs, || {
        match call(&kit, tree, "read_file", json!({ "path": file })) {
            Ok(reply) => format!("{} bytes", reply.len()),
            Err(error) => format!("error: {error:.60}"),
        }
    });

    let mut flip = false;

    table.row("edit_file, one line of 1,000", runs, || {
        let (from, to) = if flip {
            ("beta", "alpha")
        } else {
            ("alpha", "beta")
        };

        flip = !flip;

        match call(
            &kit,
            tree,
            "edit_file",
            json!({
                "path": file,
                "old_string": format!("line 0500 {from} of"),
                "new_string": format!("line 0500 {to} of"),
            }),
        ) {
            Ok(reply) => format!("{:.40}", reply.lines().next().unwrap_or("")),
            Err(error) => format!("error: {error:.60}"),
        }
    });

    write_thousand_lines(tree);
}

#[test]
#[ignore = "a measurement, run by hand"]
fn how_long_the_file_tools_take() {
    let runs = setting("NEORE_BENCH_RUNS", 5);
    let files = setting("NEORE_BENCH_FILES", 50_000);
    let repo: PathBuf = std::env::var_os("NEORE_BENCH_ROOT").map_or_else(
        || {
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .canonicalize()
                .unwrap()
        },
        PathBuf::from,
    );
    let tree = std::env::var_os("NEORE_BENCH_TREE").map_or_else(
        || std::env::temp_dir().join("neore-tool-latency-tree"),
        PathBuf::from,
    );

    std::fs::create_dir_all(&tree).unwrap();

    let tree = tree.canonicalize().unwrap();

    assert!(
        !tree.starts_with(&repo) || std::env::var_os("NEORE_BENCH_ROOT").is_some(),
        "the generated tree belongs outside the repository"
    );

    let started = Instant::now();

    generate(&tree, files);

    println!(
        "tree ready in {:?}: {}\nload before: {}",
        started.elapsed(),
        tree.display(),
        uptime()
    );
    println!(
        "| tree | call | first, wall (cpu) ms | median of {runs}, wall ms | min-max wall ms | median cpu ms | what it said or hit |"
    );
    println!("|---|---|---|---|---|---|---|");

    // Scopes under the entry limit come first, then the whole tree, where the tools stop at their limits.
    for scope in ["packages/device-core/src", "apps/web/src", ""] {
        measure("repository", &repo, scope, runs);
    }

    let name = format!("{files} small files");

    for scope in ["set_0", ""] {
        measure(&name, &tree, scope, runs);
    }

    one_file(&tree, runs);

    println!("load after: {}", uptime());
}

/// The most a regular expression can cost one call. A pattern is matched against a line of at most 8 KiB (a longer one is
/// counted and left out), the clock is read every 4 KiB matched, and a program may compile to 128 KiB at most; this tries
/// patterns that compile near that limit on text where the library's fast engine gives up (a Unicode word boundary on non-ASCII
/// text): one line of 8 KiB, a file of 128 of them (1 MiB), and one line of 1 MiB (left out). It prints the time of each call
/// and what the reply said; the processor time in `measure`'s table is the figure to trust on a loaded machine.
#[test]
#[ignore = "a measurement, run by hand"]
fn how_long_a_regular_expression_takes_on_the_longest_lines() {
    let dir = toolkit::folder("latency-regex-line");
    let kit = armed(&dir);
    let line = |unit: &str, bytes: usize| unit.repeat(bytes / unit.len());

    // Compiling a pattern is before the clock and cannot be cancelled; the 500 characters bound it. The slowest found: full-range
    // classes, which case folding expands.
    toolkit::put(&dir, "tiny.txt", "a\n");

    for fold in [false, true] {
        let classes = r"[\x01-\x{10FFFF}]".repeat(29);
        let started = Instant::now();
        let cpu_before = cpu();
        let reply = call(
            &kit,
            &dir,
            "search",
            json!({ "pattern": classes, "regex": true, "ignore_case": fold, "path": "tiny.txt" }),
        );

        println!(
            "| compile, 29 classes of the whole range, ignore_case {fold} | {} | {} | {} |",
            ms(started.elapsed()),
            ms(cpu() - cpu_before),
            reply.map_or_else(|error| format!("refused: {error:.40}"), |_| "ok".into())
        );
    }

    for (name, unit) in [
        ("letters", "a"),
        ("words", "word "),
        ("mixed", "aZ9_ é-"),
        ("unicode", "abc dé "),
        ("é only", "é"),
    ] {
        for (shape, text) in [
            ("1 line of 8 KiB", format!("{}\n", line(unit, 8 * 1024))),
            (
                "128 lines of 8 KiB",
                format!("{}\n", line(unit, 8 * 1024 - 1)).repeat(128),
            ),
            ("1 line of 1 MiB", format!("{}\n", line(unit, 1_040_000))),
        ] {
            toolkit::put(&dir, "line.txt", &text);

            for pattern in [
                "zzqx",
                r"\bq\w*\d\b",
                r"(a|b|c|d|e|f|g|h)+x",
                r"[a-z]{1,100}q",
                r"^(\w+\s?)*$",
                r"(a+)+$",
                r"\w+\d+\s+\w+q",
                r"(?i)\b(?:alpha|beta|gamma|delta|epsilon|zeta|eta|theta)\w*x",
                r"\b[a-z]{1,100}[0-9]",
                r"(?i)\b[a-z]{1,100}[0-9]",
                r"\w+\s+\w+\d",
                r"\b.{1,100}\bq",
                r"(?:[a-zé ]?\b?){100}q",
                r"(?:\b[a-zé ]?){200}q",
                r"(?i)(?:(?:\b|\B)?a?){360}q",
            ] {
                let (started, cpu_before) = (Instant::now(), cpu());
                let reply = call(
                    &kit,
                    &dir,
                    "search",
                    json!({ "pattern": pattern, "regex": true, "path": "line.txt" }),
                );
                let (time, cpu_time) = (started.elapsed(), cpu() - cpu_before);

                println!(
                    "| {name}, {shape} | `{pattern}` | {} | {} | {} |",
                    ms(time),
                    ms(cpu_time),
                    match &reply {
                        Ok(reply) => hit(reply),
                        Err(error) => format!("refused: {error:.60}"),
                    }
                );
            }
        }
    }
}
