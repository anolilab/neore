//! The result cap of arm `s3a` (`toolkit/spill.rs`): a result over the cap is its head, its tail and the path of a file that
//! holds the whole text, in the agent's own folder and nowhere an approved folder reaches; the file holds no secret; a read
//! the cap cut does not make a file known whole; without a cap nothing changes.
//!
//! `cargo test --no-default-features --features agent --test agent_result_cap`
#![cfg(all(feature = "agent", unix))]

#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;
#[allow(dead_code)]
#[path = "common/vectors.rs"]
mod vectors;

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use device_core::agent::{Arms, ContextPolicy, Ctx, Scrubber, Toolkit};
use serde_json::{json, Value};
use toolkit::{ctx, folder, ok, policy, refused, tool};
use vectors::Sandbox;

const SECRET: &str = "sk-ant-secret-0123456789abcdef";

fn armed(root: &Path, scrubber: Scrubber) -> Arc<Toolkit> {
    Toolkit::with_arms(
        policy(root).resolve(),
        scrubber,
        Arms {
            s3a: true,
            ..Arms::default()
        },
    )
}

fn capped(root: &Path, cap: Option<usize>) -> Ctx {
    Ctx {
        result_cap: cap,
        ..ctx(root)
    }
}

fn run(kit: &Arc<Toolkit>, ctx: &Ctx, name: &str, input: Value) -> Result<String, String> {
    tool(kit, name).run(ctx, input, &AtomicBool::new(false))
}

/// A file of 3,000 numbered lines, about 100,000 bytes when read, with `middle` on line 1,500.
fn big_file(root: &Path, middle: &str) -> PathBuf {
    let text: String = (1..=3000)
        .map(|n| {
            if n == 1500 {
                format!("{middle}\n")
            } else {
                format!("line {n:04} of the file\n")
            }
        })
        .collect();
    let path = root.join("big.txt");

    std::fs::write(&path, text).unwrap();

    path
}

/// The file a capped result names.
fn kept_path(result: &str) -> PathBuf {
    let after = result
        .split("] is in ")
        .nth(1)
        .or_else(|| result.split(") is in ").nth(1));
    let after = after.unwrap_or_else(|| {
        panic!(
            "no path in: {}",
            &result[result.len().saturating_sub(300)..]
        )
    });

    PathBuf::from(after.split(';').next().unwrap())
}

#[test]
fn a_result_over_the_cap_is_head_tail_and_a_path_to_the_whole() {
    let dir = folder("cap-basic");
    let kit = armed(&dir, Scrubber::default());

    big_file(&dir, "the middle line");

    let input = json!({ "path": "big.txt", "limit": 2000 });
    let whole = ok(run(&kit, &capped(&dir, None), "read_file", input.clone()));
    let result = ok(run(&kit, &capped(&dir, Some(20_000)), "read_file", input));

    assert!(whole.len() > 20_000);
    assert!(result.len() <= 20_000, "{}", result.len());
    assert!(result.starts_with("     1\tline 0001"), "the head is kept");
    assert!(result.contains("[… ") && result.contains("bytes left out of the middle …]"));
    assert!(
        result.contains("lines 1 to 2000 of 3000"),
        "the tail's own note survives"
    );

    let file = kept_path(&result);

    // The file is in the agent's own folder, by its real path, and in no approved folder.
    assert_eq!(file, std::fs::canonicalize(&file).unwrap());
    assert!(!file.starts_with(&dir));
    assert!(file.starts_with(
        std::fs::canonicalize(std::env::var("HOME").unwrap())
            .unwrap()
            .join(".neore")
            .join("agent")
    ));
    // The file holds the whole result as the tool made it (and the note that a cut read is not a whole one).
    assert!(std::fs::read_to_string(&file).unwrap().starts_with(&whole));

    // read_file may read it, in parts, and the part holds what the cap left out.
    let part = ok(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "read_file",
        json!({ "path": file, "offset": 1495, "limit": 10 }),
    ));

    assert!(part.contains("the middle line"), "{part}");
    assert!(!part.contains("bytes left out"), "a small read is whole");
}

#[test]
fn the_cap_is_exact_at_its_boundary_and_absent_without_one() {
    let dir = folder("cap-edge");
    let kit = armed(&dir, Scrubber::default());

    big_file(&dir, "m");

    let input = json!({ "path": "big.txt", "limit": 2000 });
    let whole = ok(run(&kit, &capped(&dir, None), "read_file", input.clone()));
    let at = ok(run(
        &kit,
        &capped(&dir, Some(whole.len())),
        "read_file",
        input.clone(),
    ));
    let under = ok(run(
        &kit,
        &capped(&dir, Some(whole.len() - 1)),
        "read_file",
        input,
    ));

    assert_eq!(at, whole, "a result of exactly the cap is not cut");
    assert!(
        under.contains("bytes left out of the middle"),
        "one byte over is"
    );
}

#[test]
fn the_whole_text_file_holds_no_secret() {
    let dir = folder("cap-secret");
    let kit = armed(&dir, Scrubber::new([SECRET.to_owned()]));

    big_file(&dir, &format!("key = {SECRET}"));

    let result = ok(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "read_file",
        json!({ "path": "big.txt", "limit": 2000 }),
    ));
    let saved = std::fs::read_to_string(kept_path(&result)).unwrap();

    assert!(!saved.contains(SECRET), "the secret reached the file");
    assert!(
        saved.contains("key = [secret removed]"),
        "the line is there without it"
    );
}

#[test]
fn a_read_the_cap_cut_does_not_make_the_file_known_whole() {
    let dir = folder("cap-whole");
    let kit = armed(&dir, Scrubber::default());

    big_file(&dir, "m");
    // Read in full but shown cut: the model never saw line 1,500, so it may not replace the file as if it had.
    ok(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "read_file",
        json!({ "path": "big.txt", "limit": 2000 }),
    ));
    ok(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "read_file",
        json!({ "path": "big.txt", "offset": 2001, "limit": 2000 }),
    ));

    let error = refused(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "write_file",
        json!({ "path": "big.txt", "content": "x" }),
    ));

    assert!(error.contains("not read whole"), "{error}");

    // The same reads with no cap do make it known whole: only the cap changed the outcome.
    ok(run(
        &kit,
        &capped(&dir, None),
        "read_file",
        json!({ "path": "big.txt", "limit": 2000 }),
    ));
    ok(run(
        &kit,
        &capped(&dir, None),
        "read_file",
        json!({ "path": "big.txt", "offset": 2001, "limit": 2000 }),
    ));
    ok(run(
        &kit,
        &capped(&dir, None),
        "write_file",
        json!({ "path": "big.txt", "content": "x" }),
    ));
}

#[test]
fn reading_a_kept_result_never_keeps_another_copy() {
    let dir = folder("cap-reread");
    let kit = armed(&dir, Scrubber::default());

    big_file(&dir, "m");

    let first = ok(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "read_file",
        json!({ "path": "big.txt", "limit": 2000 }),
    ));
    let file = kept_path(&first);
    let folder_of = file.parent().unwrap().to_path_buf();
    let before = std::fs::read_dir(&folder_of).unwrap().count();
    // The kept file has 2,000 numbered lines again: more than the cap, read whole.
    let again = ok(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "read_file",
        json!({ "path": file, "limit": 2000 }),
    ));

    assert!(again.contains("bytes left out of the middle"));
    assert!(
        again.contains("a smaller limit and an offset"),
        "{}",
        &again[again.len() - 200..]
    );
    assert!(!again.contains("is in "), "no new path");
    assert_eq!(std::fs::read_dir(&folder_of).unwrap().count(), before);
}

/// A shell command runs only where a sandbox confines it; elsewhere the test says so and does not run.
fn shell_here() -> bool {
    if vectors::sandbox() == Sandbox::Confines {
        return true;
    }

    eprintln!("skipping: this machine has no confining shell sandbox");

    false
}

const FORTY_THOUSAND: &str = "head -c 40000 /dev/zero | tr '\\0' 'x'";

#[test]
fn a_result_over_the_cap_is_cut_whether_it_is_a_shell_result_or_an_error() {
    let dir = folder("cap-bash");
    let kit = armed(&dir, Scrubber::default());

    if shell_here() {
        let text = ok(run(
            &kit,
            &capped(&dir, Some(10_000)),
            "bash",
            json!({ "command": "i=0; while [ $i -lt 4000 ]; do echo \"output line $i\"; i=$((i+1)); done; exit 3" }),
        ));

        assert!(text.len() <= 10_000, "{}", text.len());
        assert!(
            text.starts_with("exit code 3"),
            "the head keeps what says how it ended"
        );
        assert!(
            text.contains("output line 3999"),
            "the tail keeps the last lines"
        );
        assert!(std::fs::read_to_string(kept_path(&text))
            .unwrap()
            .contains("output line 2000"));
    }

    // An error that echoes a long name is as long as the name, and is cut the same way.
    let name = "n".repeat(30_000);
    let error = refused(run(
        &kit,
        &capped(&dir, Some(10_000)),
        "read_file",
        json!({ "path": name }),
    ));

    assert!(error.len() <= 10_000, "{}", error.len());
    assert!(error.contains("bytes left out of the middle"), "{error}");
    assert!(std::fs::read_to_string(kept_path(&error))
        .unwrap()
        .contains(&"n".repeat(1_000)));
}

/// What `bash` has always answered for 40,000 bytes of output: the first and last 15,000 of it, how many it left out, and where
/// the whole is kept.
fn old_answer(path: &str) -> String {
    format!(
        "{}\n[… 10000 bytes of output left out …]\n{}\n[the whole output (40000 bytes) is in {path}; read it with read_file and an offset]",
        "x".repeat(15_000),
        "x".repeat(15_000)
    )
}

#[test]
fn without_the_arm_bash_cuts_and_keeps_its_output_exactly_as_it_always_did() {
    if !shell_here() {
        return;
    }

    let dir = folder("cap-bash-off");
    let kit = Toolkit::new(policy(&dir).resolve(), Scrubber::default());
    let text = ok(run(
        &kit,
        &capped(&dir, None),
        "bash",
        json!({ "command": FORTY_THOUSAND }),
    ));
    let file = kept_path(&text);

    assert!(file.ends_with("bash-1.txt"), "{}", file.display());
    assert_eq!(text, old_answer(&file.to_string_lossy()));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "x".repeat(40_000));
}

#[test]
fn with_the_arm_a_shell_result_is_still_cut_once_by_the_shell_and_never_again_by_the_cap() {
    if !shell_here() {
        return;
    }

    let dir = folder("cap-bash-on");
    let kit = armed(&dir, Scrubber::default());
    // The smallest cap the policy ever makes: its floor.
    let cap = ContextPolicy::default().result_cap(1);
    let text = ok(run(
        &kit,
        &capped(&dir, Some(cap)),
        "bash",
        json!({ "command": FORTY_THOUSAND }),
    ));
    let file = kept_path(&text);

    assert!(
        text.len() <= cap && !text.contains("left out of the middle"),
        "{}",
        text.len()
    );
    assert_eq!(text, old_answer(&file.to_string_lossy()));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "x".repeat(40_000));
}

#[test]
fn the_default_cap_follows_the_window_between_its_floor_and_its_ceiling() {
    let policy = ContextPolicy::default();

    assert_eq!(
        policy.result_cap(128_000),
        38_400,
        "10% of the window, three bytes to a token"
    );
    assert_eq!(policy.result_cap(200_000), 60_000);
    assert_eq!(policy.result_cap(1), policy.cap_floor);
    assert_eq!(
        policy.result_cap(10_000_000),
        160_000,
        "never over the ceiling"
    );
}

// --- every tool's result, the folder it is kept in, and who may read it ----------------------------------------------------

/// The arms of `armed` and `s4a` (`search`, `find_files`): their replies are bounded below the smallest cap the policy
/// makes, so these tests give the call a cap of their own size.
fn armed_with_search(root: &Path, scrubber: Scrubber) -> Arc<Toolkit> {
    Toolkit::with_arms(
        policy(root).resolve(),
        scrubber,
        Arms {
            s3a: true,
            s4a: true,
            ..Arms::default()
        },
    )
}

/// `count` files in `sub`, each with a line that holds `needle`.
fn many_files(root: &Path, sub: &str, count: usize) {
    std::fs::create_dir_all(root.join(sub)).unwrap();

    for n in 0..count {
        std::fs::write(
            root.join(sub)
                .join(format!("file-with-a-long-name-{n:04}.txt")),
            format!("line {n} has the needle in it\n"),
        )
        .unwrap();
    }
}

/// A folder that is removed when it goes out of scope, a panic included.
struct Removed(PathBuf);

impl Drop for Removed {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The folder the agent keeps what it cut in, read off the path a capped result names.
fn scratch_of(result: &str) -> PathBuf {
    kept_path(result).parent().unwrap().to_path_buf()
}

fn files_in(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();

    names.sort();

    names
}

#[test]
fn a_large_list_or_search_result_is_kept_whole_and_a_small_one_is_not() {
    let dir = folder("cap-list-search");
    let kit = armed_with_search(&dir, Scrubber::default());
    let cap = capped(&dir, Some(4_000));

    many_files(&dir, "big", 300);
    many_files(&dir, "small", 3);

    // A small result is whole, and nothing is written for it: the first file kept is still the first.
    let small = ok(run(&kit, &cap, "list", json!({ "path": "small" })));
    let small_hits = ok(run(
        &kit,
        &cap,
        "search",
        json!({ "pattern": "needle", "path": "small" }),
    ));

    assert!(!small.contains("left out") && !small_hits.contains("left out"));

    let listing = ok(run(&kit, &cap, "list", json!({ "path": "big" })));
    let whole = std::fs::read_to_string(kept_path(&listing)).unwrap();

    assert!(listing.len() <= 4_000, "{}", listing.len());
    assert!(listing.contains("bytes left out of the middle"));
    assert!(
        kept_path(&listing).ends_with("result-1.txt"),
        "the small results kept nothing: {}",
        kept_path(&listing).display()
    );
    assert!(whole.len() > 4_000 && whole.contains("file-with-a-long-name-0150.txt"));
    assert!(
        listing.contains(&format!("the whole result ({} bytes) is in ", whole.len())),
        "the pointer says what and where"
    );

    let hits = ok(run(
        &kit,
        &cap,
        "search",
        json!({ "pattern": "needle", "path": "big", "max_results": 200 }),
    ));
    let saved = std::fs::read_to_string(kept_path(&hits)).unwrap();

    assert!(hits.len() <= 4_000 && hits.contains("bytes left out of the middle"));
    assert!(saved.contains("file-with-a-long-name-0100.txt"));
    // Both are in the one folder of this agent.
    assert_eq!(scratch_of(&listing), scratch_of(&hits));
    kit.shutdown();
}

#[test]
fn a_kept_result_is_private_and_in_this_agents_own_folder() {
    use std::os::unix::fs::PermissionsExt;

    let dir = folder("cap-private");
    let kit = armed(&dir, Scrubber::default());

    big_file(&dir, "m");

    let result = ok(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "read_file",
        json!({ "path": "big.txt", "limit": 2000 }),
    ));
    let file = kept_path(&result);
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    let name = file
        .parent()
        .unwrap()
        .file_name()
        .unwrap()
        .to_string_lossy();

    assert_eq!(mode(&file), 0o600);
    assert_eq!(mode(file.parent().unwrap()), 0o700);
    assert!(
        name.starts_with(&format!("agent-{}-", std::process::id())),
        "{name}"
    );
    assert_eq!(
        file.parent()
            .unwrap()
            .parent()
            .unwrap()
            .file_name()
            .unwrap(),
        "tmp"
    );
    kit.shutdown();
}

#[test]
fn only_this_agents_own_folder_is_readable_and_only_by_read_file() {
    let dir = folder("cap-confined");
    let kit = armed_with_search(&dir, Scrubber::default());

    big_file(&dir, "m");

    let result = ok(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "read_file",
        json!({ "path": "big.txt", "limit": 2000 }),
    ));
    let file = kept_path(&result);
    let own = file.parent().unwrap().to_path_buf();
    let plain = capped(&dir, None);
    // Another agent's folder beside it, a file outside the folder that a link inside it leads to, and a path that leaves
    // the folder by `..`.
    // A process that has ended, so that a folder this test leaves behind by a panic is one the sweep removes; the guard removes
    // it at the end of the test in any case.
    let mut ended = std::process::Command::new("true").spawn().unwrap();
    let neighbour = Removed(
        own.parent()
            .unwrap()
            .join(format!("agent-{}-1-0", ended.id())),
    );

    ended.wait().unwrap();
    // Outside the approved folder (a link inside the agent's folder to a file inside it would be an ordinary read of it).
    let elsewhere = folder("cap-confined-elsewhere");
    let outside = elsewhere.join("outside.txt");

    std::fs::create_dir_all(&neighbour.0).unwrap();
    std::fs::write(neighbour.0.join("result-1.txt"), "another agent's text").unwrap();
    std::fs::write(&outside, "outside the folder").unwrap();
    std::os::unix::fs::symlink(&outside, own.join("link.txt")).unwrap();

    // Its own file is read.
    let own_read = ok(run(
        &kit,
        &plain,
        "read_file",
        json!({ "path": file, "limit": 3 }),
    ));

    assert!(own_read.contains("line 0001"), "{own_read}");

    for refused_path in [
        neighbour.0.join("result-1.txt"),
        own.join("..")
            .join(neighbour.0.file_name().unwrap())
            .join("result-1.txt"),
        own.join("link.txt"),
    ] {
        let said = refused(run(
            &kit,
            &plain,
            "read_file",
            json!({ "path": refused_path }),
        ));

        assert!(
            !said.contains("another agent") && !said.contains("outside the folder"),
            "{said}"
        );
    }

    // No other tool reads or searches it, or writes into it. The two that would work on the same text in an approved folder are given
    // a file they can work on (a heading to outline, a text that is there once to edit), so that only where it is can refuse them.
    std::fs::write(
        own.join("notes.md"),
        "# Heading\n\nthe one and only words\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("notes.md"),
        "# Heading\n\nthe one and only words\n",
    )
    .unwrap();
    assert!(ok(run(&kit, &plain, "outline", json!({ "path": "notes.md" }))).contains("Heading"));
    ok(run(
        &kit,
        &plain,
        "edit_file",
        json!({ "path": "notes.md", "old_string": "one and only", "new_string": "same" }),
    ));

    for (tool_name, input, said) in [
        (
            "search",
            json!({ "pattern": "line", "path": own }),
            "outside the",
        ),
        (
            "search",
            json!({ "pattern": "line", "path": file }),
            "outside the",
        ),
        (
            "find_files",
            json!({ "pattern": "txt", "path": own }),
            "outside the",
        ),
        (
            "outline",
            json!({ "path": own.join("notes.md") }),
            "outside the",
        ),
        ("list", json!({ "path": own }), "outside the"),
        (
            "write_file",
            json!({ "path": own.join("new.txt"), "content": "x" }),
            "outside the",
        ),
        (
            "edit_file",
            json!({ "path": own.join("notes.md"), "old_string": "one and only", "new_string": "same" }),
            "outside the",
        ),
    ] {
        let refusal = refused(run(&kit, &plain, tool_name, input));

        assert!(refusal.contains(said), "{tool_name}: {refusal}");
    }

    assert_eq!(
        std::fs::read_to_string(own.join("notes.md")).unwrap(),
        "# Heading\n\nthe one and only words\n",
        "the file in the agent's folder is not edited"
    );

    assert!(!own.join("new.txt").exists());
    kit.shutdown();
}

#[test]
fn a_secret_in_a_large_result_is_not_in_the_file_it_is_kept_in() {
    let dir = folder("cap-secret-search");
    let kit = armed_with_search(&dir, Scrubber::new([SECRET.to_owned()]));

    many_files(&dir, "big", 300);
    // A match in the part that is left out of the middle of the reply.
    std::fs::write(
        dir.join("big").join("file-with-a-long-name-0150.txt"),
        format!("the needle opens {SECRET}\n"),
    )
    .unwrap();

    let hits = ok(run(
        &kit,
        &capped(&dir, Some(4_000)),
        "search",
        json!({ "pattern": "needle", "path": "big", "max_results": 200 }),
    ));
    let saved = std::fs::read_to_string(kept_path(&hits)).unwrap();

    assert!(!hits.contains(SECRET) && !saved.contains(SECRET));
    assert!(
        saved.contains("the needle opens [secret removed]"),
        "the line is there without it"
    );
    assert!(
        saved.len() > hits.len(),
        "the file is the whole reply, the answer a part"
    );
    kit.shutdown();
}

#[test]
fn a_cancel_leaves_no_file_of_the_result_it_was_keeping() {
    let dir = folder("cap-cancel");
    let kit = armed(&dir, Scrubber::default());

    big_file(&dir, "m");

    let input = json!({ "path": "big.txt", "limit": 2000 });
    let first = ok(run(
        &kit,
        &capped(&dir, Some(20_000)),
        "read_file",
        input.clone(),
    ));
    let own = scratch_of(&first);
    let before = files_in(&own);
    let cancelled = tool(&kit, "read_file")
        .run(&capped(&dir, Some(20_000)), input, &AtomicBool::new(true))
        .unwrap();

    assert!(
        cancelled.contains("could not be saved"),
        "{}",
        &cancelled[cancelled.len() - 200..]
    );
    assert_eq!(files_in(&own), before, "no whole file and no part of one");
    kit.shutdown();
}

#[test]
fn a_key_across_the_cut_of_a_long_line_is_not_half_in_the_answer_or_the_file() {
    let dir = folder("cap-long-line");
    let kit = armed(&dir, Scrubber::new([SECRET.to_owned()]));
    // The key starts ten characters before the line is cut at 2,000 characters.
    let long = format!("{}{SECRET}{}", "a".repeat(1_990), "b".repeat(2_000));

    std::fs::write(dir.join("long.txt"), format!("{long}\nnext line\n")).unwrap();

    let input = json!({ "path": "long.txt" });
    let whole = ok(run(&kit, &capped(&dir, None), "read_file", input.clone()));

    assert!(whole.contains("[line cut at 2000 characters]"), "{whole}");
    assert!(!whole.contains("sk-ant"), "half a key is in the line");

    // Capped too: the answer is its head and tail, and the file holds the whole of it.
    let cut = ok(run(&kit, &capped(&dir, Some(1_500)), "read_file", input));
    let saved = std::fs::read_to_string(kept_path(&cut)).unwrap();

    assert!(cut.contains("bytes left out of the middle"), "{cut}");
    assert!(!cut.contains("sk-ant") && !saved.contains("sk-ant"));
    kit.shutdown();
}

/// The shell's capture stops at 8 MiB, which can be in the middle of a key the command printed: what could be the start of a held
/// key at the end of a cut output is dropped before it is scrubbed.
#[test]
fn a_key_cut_by_the_capture_limit_of_a_shell_is_not_half_in_the_answer_or_the_file() {
    if !shell_here() {
        return;
    }

    let dir = folder("cap-capture-limit");
    let kit = armed(&dir, Scrubber::new([SECRET.to_owned()]));
    // 8 MiB less ten bytes of filler, then the key: ten bytes of it are inside the limit.
    let command = format!(
        "head -c {} /dev/zero | tr '\\0' a; printf '%s' '{SECRET}'; echo the-end",
        8 * 1024 * 1024 - 10
    );
    let text = ok(run(
        &kit,
        &capped(&dir, None),
        "bash",
        json!({ "command": command }),
    ));
    let saved = std::fs::read_to_string(kept_path(&text)).unwrap();

    assert!(
        text.contains("cut at 8 MiB"),
        "{}",
        &text[text.len() - 200..]
    );
    assert!(
        !text.contains("sk-ant") && !saved.contains("sk-ant"),
        "half a key is in the output"
    );
    // Exactly the filler: the ten bytes of the key that the limit left are what goes.
    assert_eq!(saved.len(), 8 * 1024 * 1024 - 10);
    assert!(saved.bytes().all(|byte| byte == b'a'));
    kit.shutdown();
}

/// A key that starts and ends with the same character, cut off exactly at its end: the last byte is also what could be the start
/// of the key, so trimming that alone would leave the key short of its last character, which no scrub matches.
#[test]
fn a_whole_key_at_the_capture_limit_that_ends_as_it_begins_does_not_leave_all_but_its_last_character(
) {
    if !shell_here() {
        return;
    }

    const SYMMETRIC: &str = "qsecret-value-0123456789q";

    let dir = folder("cap-capture-symmetric");
    let kit = armed(&dir, Scrubber::new([SYMMETRIC.to_owned()]));
    // The key ends at the limit exactly, and the command goes on to print more.
    let command = format!(
        "head -c {} /dev/zero | tr '\\0' a; printf '%s' '{SYMMETRIC}'; echo more-after-the-limit",
        8 * 1024 * 1024 - SYMMETRIC.len()
    );
    let text = ok(run(
        &kit,
        &capped(&dir, None),
        "bash",
        json!({ "command": command }),
    ));
    let saved = std::fs::read_to_string(kept_path(&text)).unwrap();

    assert!(
        text.contains("cut at 8 MiB"),
        "{}",
        &text[text.len() - 200..]
    );
    assert!(
        !text.contains("secret-value") && !saved.contains("secret-value"),
        "all of the key but its last character is in the output"
    );
    assert_eq!(saved.len(), 8 * 1024 * 1024 - SYMMETRIC.len());
    assert!(saved.bytes().all(|byte| byte == b'a'));
    kit.shutdown();
}

/// The first MiB of a longer file ends inside a key: what is shown of the file does not hold half of it.
#[test]
fn a_key_at_the_end_of_the_first_mib_of_a_file_is_not_half_in_what_read_file_or_outline_shows() {
    let dir = folder("cap-first-mib");
    let kit = armed_with_search(&dir, Scrubber::new([SECRET.to_owned()]));
    // Whole lines of 100 bytes, then a heading of 66 bytes, then the key: ten bytes of it are inside the first MiB.
    let lines: String = "y".repeat(99) + "\n";
    let body = lines.repeat(10_485);
    let file = |start: &str| format!("{body}{start}{}{SECRET}\nmore\n", "h".repeat(64));

    assert_eq!(
        file("# ").find(SECRET),
        Some(1024 * 1024 - 10),
        "the key starts ten bytes before the limit"
    );
    std::fs::write(dir.join("big.md"), file("# ")).unwrap();

    let read = ok(run(
        &kit,
        &capped(&dir, None),
        "read_file",
        json!({ "path": "big.md", "offset": 10_480, "limit": 20 }),
    ));

    assert!(
        read.contains("10486\t# hhhh"),
        "the last line is there: {read}"
    );
    assert!(
        !read.contains("sk-ant"),
        "half a key is in the last line: {read}"
    );

    let outline = ok(run(
        &kit,
        &capped(&dir, None),
        "outline",
        json!({ "path": "big.md" }),
    ));

    assert!(
        outline.contains("# hhhh") && outline.contains("only the first 1 MiB"),
        "{outline}"
    );
    assert!(
        !outline.contains("sk-ant"),
        "half a key is in the outline: {outline}"
    );
    kit.shutdown();
}
