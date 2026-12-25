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
