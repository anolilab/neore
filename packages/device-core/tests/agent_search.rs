//! `search` and `find_files`, the search tools of the `s4a` arm: in the process, no shell, bounded, and confined as the read
//! tools are (approved folders only, no link followed, nothing a secret-looking name holds is opened or listed), leaving out
//! what a `.gitignore` lists.
//!
//! `cargo test --no-default-features --features agent --test agent_search`
#![cfg(all(feature = "agent", unix))]

#[path = "common/acp_client.rs"]
mod acp_client;
#[path = "common/http_mock.rs"]
mod http_mock;
#[path = "common/model_mock.rs"]
mod model_mock;
#[path = "common/toolkit.rs"]
mod toolkit;
#[path = "common/wait.rs"]
mod wait;

use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};

use acp_client::{stop_reason, Client};
use device_core::agent::{Ctx, Scrubber, Toolkit};
use model_mock::{a_text, a_tool, tool_results, Mock};
use serde_json::{json, Value};
use toolkit::{agent, armed, armed_with, call as run, ctx, folder, put as write, refused, tool};

fn search(kit: &Arc<Toolkit>, root: &Path, input: Value) -> String {
    toolkit::ok(run(kit, root, "search", input))
}

/// The `path:line:` part of every match line of a reply.
fn hits(reply: &str) -> Vec<&str> {
    reply
        .lines()
        .filter(|line| !line.starts_with('[') && line.contains(": "))
        .map(|line| line.split_once(": ").unwrap().0)
        .collect()
}

// --- what it finds -----------------------------------------------------------------------------------------------

#[test]
fn text_is_found_with_its_file_and_line_and_the_names_are_those_read_file_takes() {
    let dir = folder("search-basic");
    let kit = armed(&dir);

    write(
        &dir,
        "src/a.rs",
        "fn one() {}\r\nfn needle(x: i32) {}\r\nfn three() {}\r\n",
    );
    write(&dir, "src/b.py", "NEEDLE = 1\nprint(1)\n# needle again\n");
    write(&dir, "README.md", "no hit here\n");

    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    assert!(reply.starts_with("2 match(es) in 2 file(s)"), "{reply}");
    assert_eq!(hits(&reply), ["src/a.rs:2", "src/b.py:3"], "{reply}");
    // A line of a CRLF file is shown without its carriage return.
    assert!(
        reply.contains("src/a.rs:2: fn needle(x: i32) {}\n"),
        "{reply}"
    );

    // Case is folded only when asked; a pattern is plain text, never an expression.
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "needle", "ignore_case": true })
        ))
        .len(),
        3
    );
    assert!(search(&kit, &dir, json!({ "pattern": "n.*dle" })).starts_with("no matches"));
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "needle", "path": "src/b.py" })
        )),
        ["src/b.py:3"]
    );
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "needle", "ignore_case": true, "glob": "*.py" })
        )),
        ["src/b.py:1", "src/b.py:3"]
    );
}

#[test]
fn file_names_are_found_by_glob_or_by_a_part_of_the_path() {
    let dir = folder("search-names");
    let kit = armed(&dir);

    for name in [
        "src/lib.rs",
        "src/net/mod.rs",
        "src/net/http.rs",
        "docs/Guide.md",
        "Cargo.toml",
    ] {
        write(&dir, name, "x\n");
    }

    let find =
        |pattern: &str| toolkit::ok(run(&kit, &dir, "find_files", json!({ "pattern": pattern })));
    let paths = |reply: String| -> Vec<String> {
        reply
            .lines()
            .skip(1)
            .filter(|line| !line.starts_with('['))
            .map(str::to_owned)
            .collect()
    };

    assert_eq!(
        paths(find("*.rs")),
        ["src/lib.rs", "src/net/http.rs", "src/net/mod.rs"]
    );
    assert_eq!(paths(find("src/**/mod.rs")), ["src/net/mod.rs"]);
    assert_eq!(paths(find("GUIDE")), ["docs/Guide.md"]);
    assert_eq!(paths(find("net/")), ["src/net/http.rs", "src/net/mod.rs"]);
    assert!(find("nothing-here").starts_with("no files"));
}

// --- bounds ------------------------------------------------------------------------------------------------------

#[test]
fn the_number_of_matches_the_width_of_a_line_and_the_size_of_the_reply_are_bounded() {
    let dir = folder("search-bounds");
    let kit = armed(&dir);

    write(&dir, "many.txt", &"hit\n".repeat(500));

    let reply = search(&kit, &dir, json!({ "pattern": "hit" }));

    assert_eq!(hits(&reply).len(), 50, "the default is 50 matches");
    assert!(
        reply.contains("the result is incomplete: the limit of 50 results was reached"),
        "{reply}"
    );
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "hit", "max_results": 3 })
        ))
        .len(),
        3
    );
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "hit", "max_results": 100_000 })
        ))
        .len(),
        200
    );

    // A long line is cut around the match, and says so at both ends.
    write(
        &dir,
        "wide.txt",
        &format!("{}FINDME{}\n", "a".repeat(5000), "b".repeat(5000)),
    );

    let wide = search(
        &kit,
        &dir,
        json!({ "pattern": "FINDME", "glob": "wide.txt" }),
    );
    let line = wide.lines().find(|line| line.contains("FINDME")).unwrap();

    assert!(
        line.chars().count() < 260,
        "{} characters",
        line.chars().count()
    );
    assert!(line.contains("…aaa") && line.ends_with("bbb…"), "{line}");

    // The whole reply stays under 16 KiB plus the closing notes, however many long lines match.
    let dir = folder("search-bytes");
    let kit = armed(&dir);

    for number in 0..100 {
        write(
            &dir,
            &format!("f{number:03}.txt"),
            &format!("{}hit\n", "x".repeat(180)),
        );
    }

    let reply = search(&kit, &dir, json!({ "pattern": "hit", "max_results": 200 }));

    assert!(reply.len() < 16 * 1024 + 600, "{} bytes", reply.len());
    assert!(
        reply.contains("the reply reached its size limit (16 KiB)")
            && !reply.contains("limit of 200 results"),
        "the byte limit is not the count limit: {reply}"
    );
}

#[test]
fn a_walk_that_ran_into_a_limit_still_reads_the_files_it_found() {
    // A folder deeper than the limit is passed over; its siblings, which come later, are still read.
    let dir = folder("search-deep");
    let kit = armed(&dir);
    let chain = vec!["a"; 30].join("/");

    write(&dir, &format!("{chain}/deep.txt"), "needle deep\n");
    write(&dir, "z.txt", "needle top\n");

    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    assert_eq!(hits(&reply), ["z.txt:1"], "{reply}");
    assert!(
        reply.contains("a folder deeper than 24 levels was skipped"),
        "{reply}"
    );
}

#[test]
fn the_list_of_files_is_bounded_in_bytes_too() {
    let dir = folder("search-find-bytes");
    let kit = armed(&dir);
    let long = "n".repeat(200);

    for number in 0..150 {
        write(&dir, &format!("{long}/{long}/f{number:03}.txt"), "x\n");
    }

    let reply = toolkit::ok(run(
        &kit,
        &dir,
        "find_files",
        json!({ "pattern": "f", "max_results": 200 }),
    ));

    assert!(reply.len() < 16 * 1024 + 600, "{} bytes", reply.len());
    assert!(reply.contains("size limit"), "{reply}");
}

#[test]
fn a_cancelled_turn_ends_the_walk() {
    let dir = folder("search-cancel");
    let kit = armed(&dir);

    write(&dir, "a.txt", "needle\n");

    let reply = toolkit::ok(tool(&kit, "search").run(
        &ctx(&dir),
        json!({ "pattern": "needle" }),
        &AtomicBool::new(true),
    ));

    assert!(
        reply.starts_with("no matches") && reply.contains("the turn was cancelled"),
        "{reply}"
    );
}

// --- what it never opens or lists --------------------------------------------------------------------------------

#[test]
fn a_file_whose_name_looks_like_a_secret_is_never_searched_or_listed() {
    let dir = folder("search-secrets");
    let kit = armed(&dir);

    for name in [
        ".env",
        ".env.local",
        "server.pem",
        "tls/private.key",
        "id_rsa",
        ".ssh/config",
        ".aws/credentials",
        ".npmrc",
        ".netrc",
        "credentials.json",
        "service-account-prod.json",
        ".git/config",
        "terraform.tfvars",
    ] {
        write(&dir, name, "TOKEN=hunter2-secret\n");
    }

    write(&dir, "ok.txt", "TOKEN=public\n");
    write(&dir, ".env.example", "TOKEN=example\n");

    let reply = search(&kit, &dir, json!({ "pattern": "TOKEN" }));

    assert!(!reply.contains("hunter2"), "{reply}");
    // `.env.example` is a template the files view lists openly; this agent is as careful as `read_file`'s question is.
    assert_eq!(hits(&reply), ["ok.txt:1"], "{reply}");
    assert!(reply.contains("names that look like secrets"), "{reply}");

    // Not by name either: a listing of names shows none of them.
    let names = toolkit::ok(run(&kit, &dir, "find_files", json!({ "pattern": "*" })));

    for hidden in [
        ".env.local",
        "server.pem",
        "private.key",
        "id_rsa",
        "credentials",
        ".npmrc",
        ".netrc",
        ".git/",
        "tfvars",
        "service-account",
    ] {
        assert!(!names.contains(hidden), "{hidden} listed: {names}");
    }

    // A path that is one of them, or inside one, is refused, not searched.
    for path in [".env", ".ssh", ".aws/credentials", ".git"] {
        let error = refused(run(
            &kit,
            &dir,
            "search",
            json!({ "pattern": "TOKEN", "path": path }),
        ));

        assert!(error.contains("secrets"), "{path}: {error}");
        assert!(!error.contains("hunter2"));
    }
}

#[test]
fn a_second_name_for_a_secret_file_is_not_searched() {
    let dir = folder("search-hardlink");
    let kit = armed(&dir);

    write(&dir, ".env", "TOKEN=hunter2-secret\n");
    std::fs::hard_link(dir.join(".env"), dir.join("notes.txt")).unwrap();
    write(&dir, "plain.txt", "TOKEN=public\n");

    let reply = search(&kit, &dir, json!({ "pattern": "TOKEN" }));

    assert_eq!(hits(&reply), ["plain.txt:1"], "{reply}");
    assert!(
        !reply.contains("hunter2") && reply.contains("more than one name"),
        "{reply}"
    );
}

#[test]
fn nothing_outside_the_approved_folder_is_searched_and_no_link_is_followed() {
    let (dir, other) = (folder("search-outside"), folder("search-outside-other"));
    let kit = armed(&dir);

    write(&other, "o.txt", "needle outside\n");
    write(&other, "deep/d.txt", "needle outside deep\n");
    write(&dir, "in.txt", "needle inside\n");
    std::os::unix::fs::symlink(&other, dir.join("linked-dir")).unwrap();
    std::os::unix::fs::symlink(other.join("o.txt"), dir.join("linked-file.txt")).unwrap();

    // A walk passes both links without entering or reading them, and counts them.
    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    assert_eq!(hits(&reply), ["in.txt:1"], "{reply}");
    assert!(reply.contains("2 links"), "{reply}");
    assert!(
        !toolkit::ok(run(&kit, &dir, "find_files", json!({ "pattern": "*" }))).contains("linked")
    );

    // Asking for the other folder, or for the link itself, is refused.
    for path in [
        other.to_string_lossy().into_owned(),
        "../".to_owned(),
        "linked-dir".to_owned(),
        "linked-file.txt".to_owned(),
    ] {
        let error = refused(run(
            &kit,
            &dir,
            "search",
            json!({ "pattern": "needle", "path": path }),
        ));

        assert!(
            error.contains("outside the shared folders"),
            "{path}: {error}"
        );
    }

    assert!(refused(run(
        &kit,
        &dir,
        "find_files",
        json!({ "pattern": "*", "path": other.to_string_lossy() })
    ))
    .contains("outside"));
}

// --- ignore rules ------------------------------------------------------------------------------------------------

#[test]
fn the_files_a_gitignore_lists_are_left_out_with_its_negations_and_nested_overrides() {
    let dir = folder("search-ignore");
    let kit = armed(&dir);

    write(
        &dir,
        ".gitignore",
        "*.log\nbuild/\n!keep.log\n/rooted.txt\n# a comment\n\n",
    );
    write(&dir, "sub/.gitignore", "!important.log\nlocal-only.txt\n");

    for name in [
        "a.log",
        "keep.log",
        "rooted.txt",
        "build/out.txt",
        "src/build/inner.txt",
        "sub/important.log",
        "sub/other.log",
        "sub/local-only.txt",
        "sub/rooted.txt",
        "shown.txt",
    ] {
        write(&dir, name, "mark\n");
    }

    let found = |path: &str| {
        let mut files = hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "mark", "path": path }),
        ))
        .iter()
        .map(|hit| hit.rsplit_once(':').unwrap().0.to_owned())
        .collect::<Vec<_>>();

        files.sort();
        files
    };

    // `*.log` is overridden by `!keep.log`; `build/` is a folder rule (at any depth); `/rooted.txt` only at the top; the
    // nested file brings `important.log` back and hides `local-only.txt` below it.
    assert_eq!(
        found(""),
        [
            "keep.log",
            "shown.txt",
            "sub/important.log",
            "sub/rooted.txt"
        ]
    );

    // A search that starts below the top still obeys the rules above it.
    assert_eq!(found("sub"), ["sub/important.log", "sub/rooted.txt"]);

    // What a .gitignore left out is counted, not named.
    assert!(
        search(&kit, &dir, json!({ "pattern": "mark" })).contains("listed by a .gitignore"),
        "the count of left-out entries is missing"
    );

    // The rules apply to names too, and an explicit file is searched whatever they say.
    let names = toolkit::ok(run(&kit, &dir, "find_files", json!({ "pattern": "*.log" })));

    assert!(
        names.contains("keep.log") && !names.contains("a.log") && !names.contains("other.log"),
        "{names}"
    );
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "mark", "path": "a.log" })
        )),
        ["a.log:1"]
    );
}

#[test]
fn a_gitignore_that_is_a_link_is_not_followed() {
    let (dir, other) = (
        folder("search-ignore-link"),
        folder("search-ignore-link-other"),
    );
    let kit = armed(&dir);

    write(&other, "rules", "*.txt\n");
    std::os::unix::fs::symlink(other.join("rules"), dir.join(".gitignore")).unwrap();
    write(&dir, "a.txt", "mark\n");

    assert_eq!(
        hits(&search(&kit, &dir, json!({ "pattern": "mark" }))),
        ["a.txt:1"]
    );
}

#[test]
fn binary_and_large_files_are_left_out_and_counted() {
    let dir = folder("search-binary");
    let kit = armed(&dir);

    std::fs::write(dir.join("b.bin"), b"mark\0\x01\x02").unwrap();
    std::fs::write(
        dir.join("big.txt"),
        format!("mark\n{}", "x".repeat(1024 * 1024 + 10)),
    )
    .unwrap();
    write(&dir, "t.txt", "mark\n");

    let reply = search(&kit, &dir, json!({ "pattern": "mark" }));

    assert_eq!(hits(&reply), ["t.txt:1"], "{reply}");
    assert!(
        reply.contains("2 binary files or files over 1 MiB"),
        "{reply}"
    );
}

// --- a search is not a read, and needs no question ---------------------------------------------------------------

#[test]
fn a_search_gives_no_right_to_overwrite_and_works_in_plan_mode() {
    let dir = folder("search-not-a-read");
    let kit = armed(&dir);

    write(&dir, "a.txt", "mark\n");
    search(&kit, &dir, json!({ "pattern": "mark" }));

    let error = refused(toolkit::call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "a.txt", "content": "z\n" }),
    ));

    assert!(error.contains("not read whole"), "{error}");

    let plan = Ctx {
        read_only: true,
        ..ctx(&dir)
    };

    for (name, input) in [
        ("search", json!({ "pattern": "mark" })),
        ("find_files", json!({ "pattern": "a" })),
    ] {
        let found = tool(&kit, name);

        assert!(
            !found.needs_permission(&plan, &input),
            "{name} asks in plan mode"
        );
        assert!(!found.needs_permission(&ctx(&dir), &input), "{name} asks");
        found.run(&plan, input, &AtomicBool::new(false)).unwrap();
    }
}

#[test]
fn a_call_over_acp_runs_without_a_question_and_is_shown_as_a_search() {
    let dir = folder("search-acp");

    write(&dir, "a.txt", "alpha\nbeta needle\n");

    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "search",
            &json!({ "pattern": "needle" }).to_string(),
            "tool_use",
        ),
        a_text("done", "end_turn"),
    ]);
    let kit = armed(&dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());
    let id = client.prompt(&session, "find it");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");

    let (text, is_error) = tool_results(&mock).remove(0);

    assert!(!is_error && text.contains("a.txt:2: beta needle"), "{text}");

    let call = client
        .updates()
        .into_iter()
        .find(|update| update["sessionUpdate"] == "tool_call")
        .unwrap();

    assert_eq!(
        (call["kind"].as_str(), call["title"].as_str()),
        (Some("search"), Some("Search \"needle\""))
    );
    assert!(client
        .frames()
        .iter()
        .all(|frame| frame["method"] != "session/request_permission"));
}

// --- findings of the review: scrubbing, the question, bounded matching, every reason, patterns --------------------

const HELD_KEY: &str = "sk-test-held-key-0123456789";

#[test]
fn a_held_key_is_removed_from_a_matched_line_before_the_line_is_cut() {
    let dir = folder("search-scrub");
    let kit = armed_with(&dir, Scrubber::new([HELD_KEY.to_owned()]));

    // The key starts a few characters before the cut at 200 and ends after it.
    write(
        &dir,
        "a.txt",
        &format!("needle {}{HELD_KEY}{}\n", "a".repeat(185), "b".repeat(40)),
    );

    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    assert_eq!(hits(&reply), ["a.txt:1"], "{reply}");
    assert!(
        !reply.contains("sk-test"),
        "a half of the key reached the reply: {reply}"
    );
}

#[test]
fn a_folder_that_looks_secret_is_asked_about_as_read_file_asks_and_below_it_names_are_left_out() {
    let base = folder("search-ask");

    for (folder_name, asks) in [
        (".ssh", true),
        (".aws", true),
        (".gnupg", true),
        ("gcloud", true),
        ("plain", false),
    ] {
        let root = base.join(folder_name);

        write(&root, "notes.txt", "needle\n");
        write(&root, "id_rsa", "needle secret\n");

        let kit = armed(&root);

        for name in ["search", "find_files"] {
            let input = json!({ "pattern": "needle" });

            assert_eq!(
                tool(&kit, name).needs_permission(&ctx(&root), &input),
                asks,
                "{name} in {folder_name}"
            );
        }

        // After the question, the folder is searched, and the names that look like secrets inside it are still left out.
        let reply = search(&kit, &root, json!({ "pattern": "needle" }));

        assert_eq!(hits(&reply), ["notes.txt:1"], "{folder_name}: {reply}");
    }

    // A path inside an ordinary folder that names a secret folder asks nothing: the call is refused instead.
    let root = base.join("project");

    write(&root, ".ssh/config", "needle\n");

    let kit = armed(&root);

    assert!(!tool(&kit, "search").needs_permission(&ctx(&root), &json!({ "pattern": "n" })));
    assert!(refused(run(
        &kit,
        &root,
        "search",
        json!({ "pattern": "needle", "path": ".ssh" })
    ))
    .contains("secrets"));
}

#[test]
fn a_gitignore_made_to_make_matching_expensive_is_cut_off_and_the_reply_says_so() {
    let dir = folder("search-slow-gitignore");
    let kit = armed(&dir);

    // About 256 KiB of rules that each take many steps on a name of a's: 17 s before matching was bounded.
    write(&dir, ".gitignore", &"*a*a*a*a*a*b\n".repeat(20_000));

    for number in 0..400 {
        write(&dir, &format!("{}{number}.txt", "a".repeat(60)), "needle\n");
    }

    let started = Instant::now();
    let reply = toolkit::ok(run(
        &kit,
        &dir,
        "find_files",
        json!({ "pattern": "*", "max_results": 200 }),
    ));

    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}: {reply}",
        started.elapsed()
    );
    assert!(
        reply.contains("not all .gitignore rules applied")
            && reply.contains("reached its work limit"),
        "{reply}"
    );

    // The same for a search, which must still read the files it found.
    let started = Instant::now();
    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    assert!(started.elapsed() < Duration::from_secs(5));
    assert!(
        reply.contains("match(es)") && reply.contains("reached its work limit"),
        "{reply}"
    );
}

#[test]
fn every_reason_a_result_is_incomplete_is_in_the_reply_and_an_exact_fit_is_not_one() {
    let dir = folder("search-reasons");
    let kit = armed(&dir);
    let chain = vec!["a"; 30].join("/");

    // A folder too deep to enter AND more matches than the reply holds: both are said.
    write(&dir, &format!("{chain}/deep.txt"), "needle deep\n");
    write(&dir, "many.txt", &"needle\n".repeat(60));

    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    assert_eq!(hits(&reply).len(), 50, "{reply}");
    assert!(
        reply.contains("a folder deeper than 24 levels was skipped")
            && reply.contains("the limit of 50 results was reached"),
        "{reply}"
    );

    // As many files as asked for is not a cut; one more is.
    let dir = folder("search-exact");
    let kit = armed(&dir);

    for name in ["a.txt", "b.txt", "c.txt"] {
        write(&dir, name, "x\n");
    }

    let find = |most: u32| {
        toolkit::ok(run(
            &kit,
            &dir,
            "find_files",
            json!({ "pattern": "txt", "max_results": most }),
        ))
    };

    assert!(!find(3).contains("incomplete"), "{}", find(3));
    assert!(find(2).contains("the limit of 2 results was reached"));
    assert!(
        !search(&kit, &dir, json!({ "pattern": "x", "max_results": 3 })).contains("incomplete")
    );
    assert!(search(&kit, &dir, json!({ "pattern": "x", "max_results": 2 })).contains("incomplete"));
}

#[test]
fn a_folder_with_more_entries_than_a_walk_reads_is_reported_incomplete_whatever_order_it_lists_in()
{
    let dir = folder("search-entries");
    let kit = armed(&dir);

    for number in 0..20_100 {
        std::fs::write(dir.join(format!("f{number:05}.txt")), "needle\n").unwrap();
    }

    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    // Which files were read depends on the volume's listing order; that some were, and that it is incomplete, does not.
    assert!(!hits(&reply).is_empty(), "{reply}");
    assert!(
        reply.contains("the entry limit (20000) was reached, so a folder listing was cut short"),
        "{reply}"
    );
    assert!(!reply.contains("[0 file(s) searched"), "{reply}");
}

#[test]
fn a_pattern_with_a_line_break_is_refused_with_the_reason() {
    let dir = folder("search-newline");
    let kit = armed(&dir);

    write(&dir, "a.txt", "one\ntwo\n");

    for pattern in ["one\ntwo", "one\r\ntwo", "one\n"] {
        let error = refused(run(&kit, &dir, "search", json!({ "pattern": pattern })));

        assert!(error.contains("matching is per line"), "{error}");
    }
}

#[test]
fn glob_forms_that_used_to_miss_quietly_match_or_say_why_not() {
    let dir = folder("search-globs");
    let kit = armed(&dir);

    write(&dir, "src/a.rs", "needle\n");
    write(&dir, "app/[id]/page.tsx", "needle\n");
    write(&dir, "app/i/other.tsx", "needle\n");

    let found = |pattern: &str| -> Vec<String> {
        toolkit::ok(run(&kit, &dir, "find_files", json!({ "pattern": pattern })))
            .lines()
            .skip(1)
            .filter(|line| !line.starts_with('['))
            .map(str::to_owned)
            .collect()
    };

    // A leading ./ is dropped; a folder called [id] matches as written, and a class still works.
    assert_eq!(found("./src/*.rs"), ["src/a.rs"]);
    assert_eq!(found("app/[id]/page.tsx"), ["app/[id]/page.tsx"]);
    assert_eq!(found("[id]/page"), ["app/[id]/page.tsx"]);
    assert_eq!(
        found("app/[id]/*.tsx"),
        ["app/[id]/page.tsx", "app/i/other.tsx"]
    );
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "needle", "glob": "app/[id]/page.tsx" })
        )),
        ["app/[id]/page.tsx:1"]
    );

    // What cannot be read is an error that says why, for both tools, never an empty answer. (A name with no wildcard is a
    // part of a path to `find_files`, so a trailing / or a ! is only an error where the pattern is a glob.)
    for (glob, why, both) in [
        ("src/{a,{b,c}}.rs", "nested braces", true),
        ("src/{a,b", "never closed", true),
        ("src/{a,}.rs", "empty", true),
        ("src/*/", "ends with /", true),
        ("!src/*", "starts with !", true),
        ("src/", "ends with /", false),
        ("!src", "starts with !", false),
    ] {
        let error = refused(run(
            &kit,
            &dir,
            "search",
            json!({ "pattern": "needle", "glob": glob }),
        ));

        assert!(error.contains(why), "search {glob}: {error}");

        if both {
            let error = refused(run(&kit, &dir, "find_files", json!({ "pattern": glob })));

            assert!(error.contains(why), "{glob}: {error}");
        }
    }
}

#[test]
fn a_gitignore_that_is_not_utf8_or_too_long_or_has_rules_that_cannot_be_used_is_read_as_far_as_it_can_be_and_says_so(
) {
    // One byte that is not UTF-8 does not drop the file.
    let dir = folder("search-gitignore-lossy");
    let kit = armed(&dir);

    std::fs::write(dir.join(".gitignore"), b"\xff\n*.log\n").unwrap();
    write(&dir, "a.log", "needle\n");
    write(&dir, "b.txt", "needle\n");

    assert_eq!(
        hits(&search(&kit, &dir, json!({ "pattern": "needle" }))),
        ["b.txt:1"]
    );

    // A rule with more than six stars is counted, not dropped quietly.
    write(
        &dir,
        ".gitignore",
        &format!("*.log\n{}.tmp\n", "*a".repeat(7)),
    );

    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    assert_eq!(hits(&reply), ["b.txt:1"], "{reply}");
    assert!(
        reply.contains("1 .gitignore rule(s) are not applied"),
        "{reply}"
    );

    // A file over the limit is read to its last whole line: `*.log` cut to `*` would have listed everything.
    let dir = folder("search-gitignore-long");
    let kit = armed(&dir);
    let limit = 256 * 1024;
    let padding = "pp\n".repeat((limit - 1) / 3);

    assert_eq!(
        padding.len(),
        limit - 1,
        "the next byte is the limit's last"
    );
    write(&dir, ".gitignore", &format!("{padding}*.log\n"));
    write(&dir, "a.log", "needle\n");
    write(&dir, "b.txt", "needle\n");

    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    assert_eq!(hits(&reply), ["a.log:1", "b.txt:1"], "{reply}");
    assert!(
        reply.contains("1 .gitignore file(s) over 256 KiB were read only to their last whole line"),
        "{reply}"
    );
}

#[test]
fn a_nul_anywhere_in_a_file_makes_it_binary_and_it_is_counted() {
    let dir = folder("search-late-nul");
    let kit = armed(&dir);
    let mut bytes = b"needle\n".to_vec();

    bytes.extend(vec![b'x'; 20_000]);
    bytes.push(0);
    std::fs::write(dir.join("late.bin"), bytes).unwrap();

    let reply = search(&kit, &dir, json!({ "pattern": "needle" }));

    assert!(reply.starts_with("no matches"), "{reply}");
    assert!(
        reply.contains("1 binary files or files over 1 MiB"),
        "{reply}"
    );
}

// --- `regex`: a regular expression matched per line ----------------------------------------------------------------

fn regex(kit: &Arc<Toolkit>, root: &Path, pattern: &str) -> String {
    search(kit, root, json!({ "pattern": pattern, "regex": true }))
}

#[test]
fn a_regular_expression_matches_anchors_alternatives_word_boundaries_and_classes_per_line() {
    let dir = folder("search-regex");
    let kit = armed(&dir);

    write(
        &dir,
        "a.rs",
        "fn name() {}\nlet rename = 1;\nconst FOO: u8 = 1;\nconst BAR: u8 = 2;\nlet x = 42;\n   indented\n",
    );

    // Alternation.
    assert_eq!(hits(&regex(&kit, &dir, "FOO|BAR")), ["a.rs:3", "a.rs:4"]);
    // A word boundary: `rename` holds `name`, and is not the word.
    assert_eq!(hits(&regex(&kit, &dir, r"\bname\b")), ["a.rs:1"]);
    assert_eq!(
        hits(&search(&kit, &dir, json!({ "pattern": "name" }))),
        ["a.rs:1", "a.rs:2"]
    );
    // Anchors are the line's own: `^` is the start of each line, `$` its end, and leading blanks are part of it.
    assert_eq!(hits(&regex(&kit, &dir, r"^fn ")), ["a.rs:1"]);
    assert_eq!(hits(&regex(&kit, &dir, r"=\s*4\d;$")), ["a.rs:5"]);
    assert_eq!(hits(&regex(&kit, &dir, r"^\s+indented$")), ["a.rs:6"]);
    // Classes and counted repeats.
    assert_eq!(hits(&regex(&kit, &dir, r"\d{2}")), ["a.rs:5"]);
    assert_eq!(
        hits(&regex(&kit, &dir, r"[A-Z]{3}: u8")),
        ["a.rs:3", "a.rs:4"]
    );
    // What a plain search takes as text is an expression only with `regex`.
    assert!(search(&kit, &dir, json!({ "pattern": "FOO|BAR" })).starts_with("no matches"));
    assert!(
        search(&kit, &dir, json!({ "pattern": "FOO|BAR", "regex": false }))
            .starts_with("no matches")
    );
}

#[test]
fn a_regular_expression_is_case_sensitive_unless_ignore_case_is_true_and_finds_unicode_case() {
    let dir = folder("search-regex-case");
    let kit = armed(&dir);

    write(&dir, "a.txt", "Needle\nNEEDLE\nneedle\nGRÜSSE\nstraße\n");

    assert_eq!(hits(&regex(&kit, &dir, "needle")), ["a.txt:3"]);
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "needle", "regex": true, "ignore_case": true })
        )),
        ["a.txt:1", "a.txt:2", "a.txt:3"]
    );
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "grüsse", "regex": true, "ignore_case": true })
        )),
        ["a.txt:4"]
    );
    // An inline flag works as it does in the library.
    assert_eq!(hits(&regex(&kit, &dir, "(?i)NEEDLE")).len(), 3);
}

#[test]
fn an_invalid_regular_expression_is_refused_with_one_short_line_that_names_the_problem() {
    let dir = folder("search-regex-invalid");
    let kit = armed(&dir);

    write(&dir, "a.txt", "text\n");

    for (pattern, says) in [
        ("(unclosed", "unclosed group"),
        ("[a-", "unclosed character class"),
        ("a{2,1}", "repetition"),
        (r"(?=look)ahead", "look-around"),
        (r"(a)\1", "backreference"),
        ("*x", "repetition operator missing expression"),
    ] {
        let error = refused(run(
            &kit,
            &dir,
            "search",
            json!({ "pattern": pattern, "regex": true }),
        ));

        assert!(
            error.starts_with("invalid regular expression: ") && error.contains(says),
            "{pattern}: {error}"
        );
        assert!(
            !error.contains('\n') && error.chars().count() < 300,
            "{pattern}: {error}"
        );
    }
}

#[test]
fn a_pattern_that_compiles_too_large_is_refused_as_too_large_and_a_long_one_as_too_long() {
    let dir = folder("search-regex-large");
    let kit = armed(&dir);

    write(&dir, "a.txt", "text\n");

    // A counted repeat of a class that holds a Unicode word is a program of many thousand states.
    let error = refused(run(
        &kit,
        &dir,
        "search",
        json!({ "pattern": r"(\w{1,200}){1,200}", "regex": true }),
    ));

    assert!(error.contains("too large"), "{error}");
    assert!(!error.contains('\n'), "{error}");

    let error = refused(run(
        &kit,
        &dir,
        "search",
        json!({ "pattern": "a".repeat(501), "regex": true }),
    ));

    assert!(error.contains("at most 500 characters"), "{error}");
}

#[test]
fn a_pattern_that_backtracks_in_other_engines_finishes_at_once_on_a_long_line() {
    let dir = folder("search-regex-catastrophic");
    let kit = armed(&dir);

    // `(a+)+$` takes exponential time in an engine that backtracks, on a line of a's that ends in something else.
    write(&dir, "long.txt", &format!("{}b\nend\n", "a".repeat(8_000)));

    for pattern in ["(a+)+$", "(a|aa)+$", "(a*)*b$", "^(a+)+c"] {
        let started = Instant::now();
        let reply = regex(&kit, &dir, pattern);

        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{pattern} took {:?}",
            started.elapsed()
        );
        assert!(reply.contains("file(s) searched"), "{reply}");
    }

    // And the answer is right: the first finds the line it cannot match at its end, and not the second line.
    assert_eq!(hits(&regex(&kit, &dir, "(a+)+b$")), ["long.txt:1"]);
}

#[test]
fn a_long_line_of_unicode_text_cannot_make_a_pattern_run_past_the_time_limit() {
    let dir = folder("search-regex-long-unicode");
    let kit = armed(&dir);

    // One line of about 1 MiB: text with a non-ASCII letter takes a Unicode word boundary off the library's fast engine, and
    // these patterns then took seconds to minutes on it (`\b.{0,500}\bq`: 8.8 s).
    write(
        &dir,
        "wide.txt",
        &format!("{}\nx q here\n", "abc dé ".repeat(130_000)),
    );

    for pattern in [
        r"\b.{1,100}\bq",
        r"(?:[a-zé ]?\b?){100}q",
        r"(?:\b[a-zé ]?){200}q",
    ] {
        let started = Instant::now();
        let reply = regex(&kit, &dir, pattern);

        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{pattern} took {:?}",
            started.elapsed()
        );
        // The line is left out, counted and said, and the lines below it are searched.
        assert_eq!(hits(&reply), ["wide.txt:2"], "{pattern}: {reply}");
        assert!(
            reply.contains("1 lines too long for a pattern (search for them as plain text)"),
            "{pattern}: {reply}"
        );
    }

    // The larger ones of these are refused, as too large, and at once.
    for pattern in [r"\b.{0,500}\bq", r"(?:[a-zé ]?\b?){900}q"] {
        let started = Instant::now();
        let error = refused(run(
            &kit,
            &dir,
            "search",
            json!({ "pattern": pattern, "regex": true }),
        ));

        assert!(error.contains("too large"), "{pattern}: {error}");
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    // A plain search reaches the same line.
    assert_eq!(
        hits(&search(&kit, &dir, json!({ "pattern": "dé abc" }))),
        ["wide.txt:1"]
    );
}

#[test]
fn a_match_in_a_line_over_the_width_is_shown_around_the_match_and_cut_as_a_plain_one_is() {
    let dir = folder("search-regex-width");
    let kit = armed(&dir);
    let line = format!("{}needle42{}", "x".repeat(300), "y".repeat(300));

    write(&dir, "wide.txt", &format!("{line}\n"));

    let shown = |input: Value| {
        let reply = search(&kit, &dir, input);

        reply
            .lines()
            .find(|line| line.starts_with("wide.txt:1: "))
            .unwrap()
            .split_once(": ")
            .unwrap()
            .1
            .to_owned()
    };
    let plain = shown(json!({ "pattern": "needle42" }));
    let pattern = shown(json!({ "pattern": r"needle\d+", "regex": true }));

    assert!(pattern.contains("needle42"), "{pattern}");
    // Cut the same way: 200 characters around the match, with an ellipsis on each side.
    assert_eq!(pattern, plain);
    assert_eq!(pattern.chars().count(), 202);

    // A match in a multi-byte line starts at the right character, not the right byte.
    write(
        &dir,
        "wide-utf8.txt",
        &format!("{}needle\n", "é".repeat(400)),
    );

    let reply = regex(&kit, &dir, "needle");
    let text = reply
        .lines()
        .find(|line| line.starts_with("wide-utf8.txt:1: "))
        .unwrap();

    assert!(text.contains("needle"), "{text}");
}

#[test]
fn the_reply_of_a_regular_expression_is_bounded_in_results_and_bytes_as_a_plain_one_is() {
    let dir = folder("search-regex-bounds");
    let kit = armed(&dir);

    write(&dir, "many.txt", &"hit 1\n".repeat(500));

    let reply = regex(&kit, &dir, r"hit \d");

    assert_eq!(hits(&reply).len(), 50, "{reply}");
    assert!(
        reply.contains("the limit of 50 results was reached"),
        "{reply}"
    );

    let wide = format!("{}\n", "long hit 1 ".repeat(30));

    write(&dir, "wide.txt", &wide.repeat(200));

    let reply = search(
        &kit,
        &dir,
        json!({ "pattern": "long hit", "regex": true, "path": "wide.txt", "max_results": 200 }),
    );

    assert!(reply.len() < 20 * 1024, "{}", reply.len());
    assert!(reply.contains("size limit (16 KiB)"), "{reply}");
}

#[test]
fn a_regular_expression_with_a_line_break_is_refused_as_a_plain_one_is() {
    let dir = folder("search-regex-newline");
    let kit = armed(&dir);

    write(&dir, "a.txt", "one\ntwo\n");

    for pattern in ["one\ntwo", "one\r\ntwo", r"one\ntwo", r"one\r", "one\n"] {
        let error = refused(run(
            &kit,
            &dir,
            "search",
            json!({ "pattern": pattern, "regex": true }),
        ));

        assert!(error.contains("matching is per line"), "{pattern}: {error}");
    }

    // An escaped backslash before an `n` is a backslash and a letter.
    write(&dir, "b.txt", "a\\nb\n");

    assert_eq!(hits(&regex(&kit, &dir, r"a\\nb")), ["b.txt:1"]);
}

#[test]
fn a_regular_expression_reads_only_what_a_plain_search_reads() {
    let dir = folder("search-regex-confined");
    let kit = armed_with(&dir, Scrubber::new([HELD_KEY.to_owned()]));
    let other = folder("search-regex-confined-outside");

    write(&dir, "ok.txt", "TOKEN=ok\n");
    write(&dir, ".env", "TOKEN=hunter2\n");
    write(&dir, "id_rsa", "TOKEN=hunter2\n");
    write(&dir, ".git/config", "TOKEN=hunter2\n");
    write(&dir, ".gitignore", "ignored/\n*.log\n");
    write(&dir, "ignored/a.txt", "TOKEN=ignored\n");
    write(&dir, "a.log", "TOKEN=ignored\n");
    write(&other, "o.txt", "TOKEN=outside\n");
    write(&dir, "key.txt", &format!("TOKEN={HELD_KEY}\n"));
    std::os::unix::fs::symlink(&other, dir.join("linked-dir")).unwrap();
    std::os::unix::fs::symlink(other.join("o.txt"), dir.join("linked-file.txt")).unwrap();

    let reply = regex(&kit, &dir, r"^TOKEN=\S+");

    assert_eq!(hits(&reply), ["key.txt:1", "ok.txt:1"], "{reply}");
    assert!(!reply.contains("hunter2"), "{reply}");
    assert!(
        !reply.contains("outside") && !reply.contains("ignored"),
        "{reply}"
    );
    assert!(!reply.contains("sk-test"), "{reply}");
    assert!(reply.contains("names that look like secrets"), "{reply}");
    assert!(reply.contains("links"), "{reply}");
    assert!(reply.contains("listed by a .gitignore"), "{reply}");

    // A pattern is matched on the text the model may see: no part of a held key can be found, a character at a time or not.
    for pattern in [
        r"held-key-\d+",
        r"sk-test-held-key-01234[5-9]",
        r"^TOKEN=sk-",
    ] {
        assert!(
            regex(&kit, &dir, pattern).starts_with("no matches"),
            "{pattern}"
        );
    }

    // A start path that is a secret or outside is refused whatever the pattern.
    for path in [
        ".env",
        ".git",
        "../search-regex-confined-outside",
        "linked-file.txt",
    ] {
        refused(run(
            &kit,
            &dir,
            "search",
            json!({ "pattern": "TOKEN", "regex": true, "path": path }),
        ));
    }
}

#[test]
fn without_regex_a_pattern_is_plain_text_exactly_as_before() {
    let dir = folder("search-regex-default");
    let kit = armed(&dir);

    write(
        &dir,
        "a.txt",
        "a.c\nabc\nfoo|bar\nfoo\n(x)\n\\bw\\b\nNeedle\n",
    );

    // Characters an expression gives a meaning are only characters.
    for (pattern, line) in [
        ("a.c", "a.txt:1"),
        ("foo|bar", "a.txt:3"),
        ("(x)", "a.txt:5"),
        (r"\bw\b", "a.txt:6"),
    ] {
        assert_eq!(
            hits(&search(&kit, &dir, json!({ "pattern": pattern }))),
            [line]
        );
        assert_eq!(
            hits(&search(
                &kit,
                &dir,
                json!({ "pattern": pattern, "regex": false })
            )),
            [line]
        );
    }

    // An expression that is not valid is plain text, and is found where it stands.
    assert_eq!(
        hits(&search(&kit, &dir, json!({ "pattern": "(x" }))),
        ["a.txt:5"]
    );
    // Case folding is the lower-casing of both sides, as it was.
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "NEEDLE", "ignore_case": true })
        )),
        ["a.txt:7"]
    );
    // An argument that is not a boolean is not `true`.
    assert_eq!(
        hits(&search(
            &kit,
            &dir,
            json!({ "pattern": "foo|bar", "regex": "true" })
        )),
        ["a.txt:3"]
    );
}

#[test]
fn a_file_has_no_line_after_its_last_line_break_and_a_negated_class_may_hold_one() {
    let dir = folder("search-regex-lines");
    let kit = armed(&dir);

    write(&dir, "s.txt", "one\ntwo\n");
    write(&dir, "empty.txt", "");
    write(&dir, "gap.txt", "one\n\ntwo\n");
    write(&dir, "q.txt", "say \"hi\" and \"bye\"\nnone\n");

    // No phantom line after the last line break, and none in an empty file; a real empty line is found.
    assert_eq!(hits(&regex(&kit, &dir, r"^\s*$")), ["gap.txt:2"]);

    // A line break inside a negated class is allowed; one outside it is refused.
    assert_eq!(hits(&regex(&kit, &dir, r#""[^"\n]*""#)), ["q.txt:1"],);
    assert_eq!(hits(&regex(&kit, &dir, r"^[^\r\n]+$")).len(), 6);

    for pattern in [r"one\ntwo", r"[\n]", r"[^a]\n"] {
        let error = refused(run(
            &kit,
            &dir,
            "search",
            json!({ "pattern": pattern, "regex": true }),
        ));

        assert!(error.contains("matching is per line"), "{pattern}: {error}");
    }
}

#[test]
fn a_file_of_only_long_lines_does_not_say_plainly_that_nothing_matched() {
    let dir = folder("search-regex-all-long");
    let kit = armed(&dir);

    write(
        &dir,
        "min.js",
        &format!("{}needle();\n", "x".repeat(16_000)),
    );

    let reply = regex(&kit, &dir, r"needle\(");

    assert!(
        reply.starts_with("no matches in the lines that were searched"),
        "{reply}"
    );
    assert!(reply.contains("1 lines too long for a pattern"), "{reply}");
    assert!(
        reply.contains("the result is incomplete: 1 line(s) over 8 KiB were not matched"),
        "{reply}"
    );

    // Plain text reaches it, and a search that found something still says what it left out.
    assert_eq!(
        hits(&search(&kit, &dir, json!({ "pattern": "needle(" }))),
        ["min.js:1"]
    );

    write(&dir, "b.txt", "needle(\n");

    let reply = regex(&kit, &dir, r"needle\(");

    assert_eq!(hits(&reply), ["b.txt:1"], "{reply}");
    assert!(reply.contains("the result is incomplete"), "{reply}");
}

#[test]
fn a_line_is_matched_up_to_8_kib_and_left_out_above_it() {
    let dir = folder("search-regex-line-cap");
    let kit = armed(&dir);
    let line = |bytes: usize| format!("{} q\n", "x".repeat(bytes - 2));

    // Written as numbers, so that a change of the limit is a change of this test.
    write(&dir, "edge.txt", &format!("{}{}", line(8192), line(8193)));

    let reply = regex(&kit, &dir, r"\bq");

    assert_eq!(hits(&reply), ["edge.txt:1"], "{reply}");
    assert!(reply.contains("1 lines too long for a pattern"), "{reply}");
}

#[test]
fn a_held_key_with_line_breaks_keeps_the_numbers_of_the_lines_below_it_for_a_pattern() {
    let held = "sk-test-line-one\nsk-test-line-two";
    let dir = folder("search-regex-key-lines");
    let kit = armed_with(&dir, Scrubber::new([held.to_owned()]));

    write(&dir, "fix.ts", &format!("first\n{held}\nneedle\n"));

    assert_eq!(hits(&regex(&kit, &dir, "needle")), ["fix.ts:4"]);
    assert_eq!(
        hits(&search(&kit, &dir, json!({ "pattern": "needle" }))),
        ["fix.ts:4"]
    );
    assert!(regex(&kit, &dir, "line-two").starts_with("no matches"));
}
