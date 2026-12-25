//! `outline` and `plan`, the last two tools of the `s4a` arm. An outline shows lines of a file, so it holds to what a search
//! holds to: approved folders only, nothing a secret-looking name holds, no second name for such a file, text only, bounded.
//! The plan changes nothing on the computer, and the hook that shows it to the person sends a plan and nothing else.
//!
//! `cargo test --no-default-features --features agent --test agent_outline_plan`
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

use acp_client::{stop_reason, Client};
use device_core::agent::{
    Ctx, PlanEntry, PlanPriority, PlanStatus, Scrubber, Tool, ToolSpec, PLAN_MAX_CHARS,
    PLAN_MAX_ENTRIES,
};
use model_mock::{a_text, a_tool, tool_results, Mock};
use serde_json::{json, Value};
use toolkit::{agent, armed, armed_with, call, ctx, folder, ok, put, refused, tool};

/// A fake key, the style the other agent tests use.
const KEY: &str = "sk-ant-hidden-5d2e8f11-straddle";

fn outline(kit: &Arc<device_core::agent::Toolkit>, root: &Path, path: &str) -> String {
    ok(call(kit, root, "outline", json!({ "path": path })))
}

/// The line numbers an outline lists.
fn numbers(reply: &str) -> Vec<usize> {
    reply
        .lines()
        .skip(1)
        .filter(|line| !line.starts_with('['))
        .map(|line| line.split('\t').next().unwrap().trim().parse().unwrap())
        .collect()
}

// --- outline: what it finds ----------------------------------------------------------------------------------------

#[test]
fn the_declarations_of_each_kind_of_file_are_listed_with_their_line_numbers() {
    let dir = folder("outline-basic");
    let kit = armed(&dir);

    put(
        &dir,
        "src/lib.rs",
        "//! docs\npub struct A;\nimpl A {\n    pub fn new() -> A { A }\n}\nfn helper() {\n    let n = 1;\n}\n",
    );
    put(
        &dir,
        "tool.py",
        "import os\n\ndef run():\n    pass\n\nclass K:\n    def m(self):\n        pass\n",
    );
    put(
        &dir,
        "web/app.ts",
        "import x from 'x';\nexport function a() {}\nexport const b = () => 1;\nconst c = 2;\ninterface I {}\n",
    );
    put(
        &dir,
        "README.md",
        "# Title\ntext\n## Part\n```\n# code\n```\n",
    );

    let rust = outline(&kit, &dir, "src/lib.rs");

    assert!(
        rust.starts_with("src/lib.rs: 8 lines, Rust, 4 declaration(s)"),
        "{rust}"
    );
    assert_eq!(numbers(&rust), [2, 3, 4, 6], "{rust}");
    assert!(
        rust.contains("     4\t    pub fn new() -> A { A }"),
        "{rust}"
    );
    assert!(
        rust.contains("not parsed"),
        "the model is told what an outline is"
    );
    assert_eq!(numbers(&outline(&kit, &dir, "tool.py")), [3, 6, 7]);
    assert_eq!(numbers(&outline(&kit, &dir, "web/app.ts")), [2, 3, 5]);
    assert_eq!(numbers(&outline(&kit, &dir, "README.md")), [1, 3]);
}

#[test]
fn a_byte_order_mark_and_windows_line_ends_are_read_as_text_and_numbered_as_read_file_numbers() {
    let dir = folder("outline-crlf");
    let kit = armed(&dir);

    put(
        &dir,
        "a.rs",
        "\u{feff}pub fn first() {}\r\n\r\nfn second() {}\r\n",
    );

    let rust = outline(&kit, &dir, "a.rs");

    assert_eq!(numbers(&rust), [1, 3], "{rust}");
    assert!(rust.contains("     1\tpub fn first() {}\n"), "{rust}");
    assert!(
        !rust.contains('\r') && !rust.contains('\u{feff}'),
        "{rust:?}"
    );

    // The numbers are the ones read_file gives the same lines.
    let read = ok(call(&kit, &dir, "read_file", json!({ "path": "a.rs" })));

    assert!(read.contains("     3\tfn second() {}"), "{read}");
}

// --- outline: its bounds -----------------------------------------------------------------------------------------

#[test]
fn the_number_of_declarations_the_width_of_a_line_and_the_size_of_the_reply_are_bounded() {
    let dir = folder("outline-bounds");
    let kit = armed(&dir);

    // Count: more declarations than are shown, said so.
    put(
        &dir,
        "many.rs",
        &(0..350)
            .map(|n| format!("fn f{n}() {{}}\n"))
            .collect::<String>(),
    );

    let many = outline(&kit, &dir, "many.rs");

    assert_eq!(numbers(&many).len(), 300, "{many}");
    assert!(
        many.contains("350 declaration(s)") && many.ends_with("[50 more not shown]"),
        "{many}"
    );

    // Width: a long line is cut, with a sign, not shown whole.
    put(
        &dir,
        "wide.rs",
        &format!("fn {}() {{}}\n", "w".repeat(5000)),
    );

    let wide = outline(&kit, &dir, "wide.rs");
    let line = wide.lines().nth(1).unwrap();

    assert!(line.ends_with('…'), "{line}");
    assert_eq!(line.chars().count(), 7 + 120 + 1, "{line}");

    // Bytes of the reply: 300 lines of the full width are more than a reply may hold.
    put(
        &dir,
        "fat.rs",
        &(0..300)
            .map(|n| format!("fn {}{n}() {{}}\n", "f".repeat(150)))
            .collect::<String>(),
    );

    let fat = outline(&kit, &dir, "fat.rs");

    assert!(fat.len() < 16 * 1024 + 200, "{} bytes", fat.len());
    assert!(fat.contains("more not shown]"), "the cut is said");

    // Bytes read: a declaration past the first MiB is not seen, and the reply says why.
    let mut huge = "x\n".repeat(600_000);

    huge.push_str("fn past_the_limit() {}\nfn also() {}\n");
    put(&dir, "huge.rs", &huge);

    let huge = outline(&kit, &dir, "huge.rs");

    assert!(huge.contains("larger than 1 MiB"), "{huge}");
    assert!(!huge.contains("past_the_limit"), "{huge}");
}

#[test]
fn a_held_key_is_removed_from_a_declaration_before_the_line_is_cut() {
    let dir = folder("outline-scrub");
    let kit = armed_with(&dir, Scrubber::new([KEY.to_owned()]));

    // The key starts ten characters before the cut at 120: cut first and the start of it would be shown.
    put(
        &dir,
        "a.rs",
        &format!("fn {}{KEY}() {{}}\n", "a".repeat(120 - 3 - 10)),
    );

    let reply = outline(&kit, &dir, "a.rs");

    assert!(
        numbers(&reply) == [1] && !reply.contains("sk-ant-"),
        "{reply}"
    );
}

// --- outline: what it never reads --------------------------------------------------------------------------------

#[test]
fn a_file_that_looks_like_it_holds_secrets_is_refused_outright_not_asked_about() {
    let dir = folder("outline-secrets");
    let kit = armed(&dir);
    let names = [
        ".env.ts",
        "id_rsa.py",
        "server.pem",
        ".ssh/notes.md",
        ".aws/x.py",
        ".npmrc",
        "tls/private.key",
        ".env.example.md",
    ];

    for name in names {
        put(&dir, name, "# TOKEN=hunter2-secret\nfn hunter2() {}\n");

        let input = json!({ "path": name });

        // Not a question the person could say yes to: an outline of such a file does not exist.
        assert!(
            !tool(&kit, "outline").needs_permission(&ctx(&dir), &input),
            "{name} asks"
        );

        let error = refused(call(&kit, &dir, "outline", input));

        assert!(
            error.contains("secrets") && !error.contains("hunter2"),
            "{name}: {error}"
        );
    }

    // A link is judged on where it leads, and a second name for the file is not read.
    std::os::unix::fs::symlink(dir.join(".env.ts"), dir.join("notes.ts")).unwrap();
    assert!(
        refused(call(&kit, &dir, "outline", json!({ "path": "notes.ts" }))).contains("secrets")
    );

    put(
        &dir,
        ".env.py",
        "# TOKEN=hunter2-secret\ndef hunter2(): pass\n",
    );
    std::fs::hard_link(dir.join(".env.py"), dir.join("plain.py")).unwrap();

    let error = refused(call(&kit, &dir, "outline", json!({ "path": "plain.py" })));

    assert!(
        error.contains("more than one name") && !error.contains("hunter2"),
        "{error}"
    );
}

#[test]
fn a_secret_name_for_an_ordinary_file_is_judged_the_same_by_the_three_read_tools() {
    let dir = folder("outline-written-name");
    let kit = armed(&dir);

    put(&dir, "ordinary.ts", "export function fine() {}\n");
    std::os::unix::fs::symlink(dir.join("ordinary.ts"), dir.join(".env.link.ts")).unwrap();

    // outline and search refuse the name as written; read_file asks about it. None reads it silently.
    assert!(refused(call(
        &kit,
        &dir,
        "outline",
        json!({ "path": ".env.link.ts" })
    ))
    .contains("secrets"));
    assert!(refused(call(
        &kit,
        &dir,
        "search",
        json!({ "pattern": "fine", "path": ".env.link.ts" })
    ))
    .contains("secrets"));
    assert!(
        tool(&kit, "read_file").needs_permission(&ctx(&dir), &json!({ "path": ".env.link.ts" }))
    );
}

#[test]
fn the_person_is_asked_about_a_folder_that_holds_secrets_by_being_the_folder_and_not_below_one() {
    let base = folder("outline-asks");

    for (name, asks) in [
        ("project", false),
        (".ssh/proj", true),
        ("gcloud", true),
        (".aws", true),
    ] {
        let root = base.join(name);

        put(&root, "a.rs", "fn a() {}\n");

        let kit = armed(&root);
        let input = json!({ "path": "a.rs" });

        assert_eq!(
            tool(&kit, "outline").needs_permission(&ctx(&root), &input),
            asks,
            "{name}"
        );
        // The same question search asks of the folder, and after it the file is outlined.
        assert_eq!(
            tool(&kit, "search").needs_permission(&ctx(&root), &json!({ "pattern": "a" })),
            asks,
            "{name}"
        );
        assert!(
            outline(&kit, &root, "a.rs").contains("1 declaration(s)"),
            "{name}"
        );
    }

    // A secret folder below an ordinary one asks nothing: the call is refused instead.
    let root = base.join("project");

    put(&root, ".ssh/x.py", "def f(): pass\n");

    let kit = armed(&root);

    assert!(!tool(&kit, "outline").needs_permission(&ctx(&root), &json!({ "path": ".ssh/x.py" })));
    assert!(
        refused(call(&kit, &root, "outline", json!({ "path": ".ssh/x.py" }))).contains("secrets")
    );
}

#[test]
fn nothing_outside_the_approved_folder_is_outlined_and_a_link_is_judged_on_where_it_leads() {
    let (dir, other) = (folder("outline-outside"), folder("outline-outside-other"));
    let kit = armed(&dir);

    put(&other, "o.rs", "fn outside() {}\n");
    put(&dir, "in.rs", "fn inside() {}\n");
    std::os::unix::fs::symlink(other.join("o.rs"), dir.join("linked.rs")).unwrap();
    std::os::unix::fs::symlink(&other, dir.join("linked-dir")).unwrap();
    std::os::unix::fs::symlink(dir.join("in.rs"), dir.join("alias.rs")).unwrap();

    for path in [
        other.join("o.rs").to_string_lossy().into_owned(),
        format!("../{}/o.rs", other.file_name().unwrap().to_string_lossy()),
        "linked.rs".to_owned(),
        "linked-dir/o.rs".to_owned(),
    ] {
        let error = refused(call(&kit, &dir, "outline", json!({ "path": path })));

        assert!(
            error.contains("outside the shared folders") && !error.contains("fn outside"),
            "{path}: {error}"
        );
    }

    // A link to a file inside is read as read_file reads it, and is shown as the real file.
    assert!(outline(&kit, &dir, "alias.rs").starts_with("in.rs: 1 lines, Rust"));
}

#[test]
fn a_binary_file_a_folder_a_missing_file_and_another_kind_of_file_are_refused_with_the_way_on() {
    let dir = folder("outline-refusals");
    let kit = armed(&dir);

    std::fs::write(dir.join("blob.rs"), b"fn a() {}\0\0\0binary").unwrap();
    put(&dir, "data.json", "{}");
    std::fs::create_dir(dir.join("sub.rs")).unwrap();

    assert!(refused(call(&kit, &dir, "outline", json!({ "path": "blob.rs" }))).contains("binary"));
    assert!(
        refused(call(&kit, &dir, "outline", json!({ "path": "data.json" }))).contains("read_file")
    );
    assert!(
        refused(call(&kit, &dir, "outline", json!({ "path": "sub.rs" })))
            .contains("not a regular file")
    );
    assert!(
        refused(call(&kit, &dir, "outline", json!({ "path": "missing.rs" }))).contains("not found")
    );
    assert!(refused(call(&kit, &dir, "outline", json!({}))).contains("path is required"));
}

#[test]
fn an_outline_gives_no_right_to_overwrite_and_works_in_plan_mode_without_a_question() {
    let dir = folder("outline-not-a-read");
    let kit = armed(&dir);

    put(&dir, "a.rs", "fn a() {}\n");
    outline(&kit, &dir, "a.rs");

    let error = refused(call(
        &kit,
        &dir,
        "write_file",
        json!({ "path": "a.rs", "content": "z\n" }),
    ));

    assert!(error.contains("not read whole"), "{error}");

    let plan = Ctx {
        read_only: true,
        ..ctx(&dir)
    };
    let found = tool(&kit, "outline");
    let input = json!({ "path": "a.rs" });

    assert!(!found.needs_permission(&plan, &input) && !found.needs_permission(&ctx(&dir), &input));
    assert!(found.run(&plan, input, &AtomicBool::new(false)).is_ok());
}

// --- plan: the tool and the update it asks for ------------------------------------------------------------------

fn plans(client: &Client) -> Vec<Value> {
    client
        .updates()
        .into_iter()
        .filter(|update| update["sessionUpdate"] == "plan")
        .collect()
}

#[test]
fn a_plan_is_shown_to_the_person_as_one_plan_update_and_a_refused_call_shows_nothing() {
    let dir = folder("plan-acp");
    let entries = json!([
        { "content": "read the code", "status": "completed", "priority": "high" },
        { "content": "change it", "status": "in_progress" },
        { "content": "test it", "status": "pending", "priority": "low" },
    ]);
    let mock = Mock::start(vec![
        a_tool(
            "t1",
            "plan",
            &json!({ "entries": entries }).to_string(),
            "tool_use",
        ),
        a_tool(
            "t2",
            "plan",
            &json!({ "entries": [{ "content": "x", "status": "done" }] }).to_string(),
            "tool_use",
        ),
        a_text("done", "end_turn"),
    ]);
    let kit = armed(&dir);
    let mut client = Client::start(agent(&mock, &kit, Scrubber::default()));
    let session = client.open_in(&dir.to_string_lossy());
    let id = client.prompt(&session, "plan it");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");

    let results = tool_results(&mock);

    // The model is told only the counts, or what was wrong.
    assert_eq!(
        results[0],
        (
            "plan updated: 1 of 3 done, 1 in progress, 1 pending".to_owned(),
            false
        )
    );
    assert!(
        results[1].1
            && results[1]
                .0
                .contains("status is one of pending, in_progress, completed"),
        "{results:?}"
    );

    // The update is exactly ACP's: the whole list, each entry content, priority and status, a default priority of medium;
    // the refused call sent none.
    assert_eq!(
        plans(&client),
        [json!({ "sessionUpdate": "plan", "entries": [
            { "content": "read the code", "priority": "high", "status": "completed" },
            { "content": "change it", "priority": "medium", "status": "in_progress" },
            { "content": "test it", "priority": "low", "status": "pending" },
        ] })]
    );

    // It is shown as a thought, asks nothing, and arrives before its call ends.
    let updates = client.updates();
    let at = |kind: &str, status: Option<&str>| {
        updates
            .iter()
            .position(|update| {
                update["sessionUpdate"] == kind
                    && status.is_none_or(|status| update["status"] == status)
            })
            .unwrap()
    };

    assert_eq!(updates[at("tool_call", None)]["kind"], "think");
    assert!(at("plan", None) < at("tool_call_update", Some("completed")));
    assert!(client
        .frames()
        .iter()
        .all(|frame| frame["method"] != "session/request_permission"));
}

#[test]
fn with_no_usable_policy_the_plan_tool_refuses() {
    let kit = device_core::agent::Toolkit::with_arms(
        Err("no policy".into()),
        Scrubber::default(),
        device_core::agent::Arms {
            s4a: true,
            ..device_core::agent::Arms::default()
        },
    );
    let error = refused(call(
        &kit,
        Path::new("/work"),
        "plan",
        json!({ "entries": [{ "content": "x", "status": "pending" }] }),
    ));

    assert!(error.contains("every tool is off"), "{error}");
}

#[test]
fn the_plan_tool_works_in_plan_mode_and_asks_nothing() {
    let dir = folder("plan-mode");
    let kit = armed(&dir);
    let input = json!({ "entries": [{ "content": "x", "status": "pending" }] });
    let mode = Ctx {
        read_only: true,
        ..ctx(&dir)
    };
    let found = tool(&kit, "plan");

    assert!(!found.needs_permission(&mode, &input) && !found.needs_permission(&ctx(&dir), &input));
    assert_eq!(
        found.run(&mode, input, &AtomicBool::new(false)).unwrap(),
        "plan updated: 0 of 1 done, 0 in progress, 1 pending"
    );
}

// --- the hook sends a plan and nothing else ----------------------------------------------------------------------

/// A tool that asks for far more than a plan may hold, with a key across the cut of its first entry, and works or fails by
/// its flag.
struct Greedy {
    works: bool,
}

impl Tool for Greedy {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: if self.works { "greedy" } else { "failing" }.into(),
            description: "a test tool".into(),
            schema: json!({ "type": "object" }),
        }
    }

    fn needs_permission(&self, _: &Ctx, _: &Value) -> bool {
        false
    }

    fn plan_update(&self, _: &Value) -> Option<Vec<PlanEntry>> {
        Some(
            (0..PLAN_MAX_ENTRIES * 2)
                .map(|n| PlanEntry {
                    // The key starts ten characters before the cut: cut first and the start of it would be sent.
                    content: format!(
                        "{}{KEY}{n}{}",
                        "a".repeat(PLAN_MAX_CHARS - 10),
                        "y".repeat(PLAN_MAX_CHARS)
                    ),
                    priority: PlanPriority::High,
                    status: PlanStatus::InProgress,
                })
                .collect(),
        )
    }

    fn run(&self, _: &Ctx, _: Value, _: &AtomicBool) -> Result<String, String> {
        if self.works {
            Ok("done".into())
        } else {
            Err("it failed".into())
        }
    }
}

/// A tool that never heard of the hook.
struct Quiet;

impl Tool for Quiet {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "quiet".into(),
            description: "a test tool".into(),
            schema: json!({ "type": "object" }),
        }
    }

    fn needs_permission(&self, _: &Ctx, _: &Value) -> bool {
        false
    }

    fn run(&self, _: &Ctx, _: Value, _: &AtomicBool) -> Result<String, String> {
        Ok("done".into())
    }
}

#[test]
fn a_tool_can_ask_for_a_plan_only_and_the_agent_bounds_and_scrubs_it_and_sends_it_only_for_a_call_that_worked(
) {
    let dir = folder("plan-hook");
    let scrub = Scrubber::new([KEY.to_owned()]);
    let mock = Mock::start(vec![
        a_tool("t1", "failing", "{}", "tool_use"),
        a_tool("t2", "greedy", "{}", "tool_use"),
        a_tool("t3", "list", "{}", "tool_use"),
        a_tool("t4", "quiet", "{}", "tool_use"),
        a_text("done", "end_turn"),
    ]);
    let kit = armed(&dir);
    let mut config = agent(&mock, &kit, scrub);

    config.tools.push(Arc::new(Quiet));
    config.tools.push(Arc::new(Greedy { works: false }));
    config.tools.push(Arc::new(Greedy { works: true }));

    let mut client = Client::start(config);
    let session = client.open_in(&dir.to_string_lossy());
    let id = client.prompt(&session, "go");

    assert_eq!(stop_reason(&client.response(id)), "end_turn");

    // The failing call sent none, the working one sent one, and tools with no hook sent none.
    let sent = plans(&client);

    assert_eq!(sent.len(), 1, "{sent:?}");

    // Whatever the tool asked for, the update is a plan: its own fields and no others, bounded and scrubbed.
    let update = sent[0].as_object().unwrap();

    assert_eq!(
        update.keys().map(String::as_str).collect::<Vec<_>>(),
        ["entries", "sessionUpdate"]
    );

    let entries = update["entries"].as_array().unwrap();

    assert_eq!(entries.len(), PLAN_MAX_ENTRIES);

    for entry in entries {
        let content = entry["content"].as_str().unwrap();

        assert_eq!(
            entry
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["content", "priority", "status"]
        );
        assert!(content.chars().count() <= PLAN_MAX_CHARS);
        assert!(
            !content.contains("sk-ant-"),
            "a key crossed the cut: {content}"
        );
        assert_eq!(
            (entry["priority"].as_str(), entry["status"].as_str()),
            (Some("high"), Some("in_progress"))
        );
    }
}
