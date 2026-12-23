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

    for secret in [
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
        assert!(!names.contains(secret), "{secret} listed: {names}");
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
