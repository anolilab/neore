use super::*;
use crate::test_dir::TestDir;
use std::fs;

const CLAUDE: &str = include_str!("../../tests/fixtures/mcp_import/claude.json");
const CURSOR: &str = include_str!("../../tests/fixtures/mcp_import/cursor.json");
const GEMINI: &str = include_str!("../../tests/fixtures/mcp_import/gemini.json");
const WINDSURF: &str = include_str!("../../tests/fixtures/mcp_import/windsurf.json");
const VSCODE: &str = include_str!("../../tests/fixtures/mcp_import/vscode.json");

/// A secret-looking string, assembled here so no literal in the source looks like one.
pub(super) fn token(tag: &str) -> String {
    format!("{tag}{}", "k3J9x".repeat(6))
}

struct Canaries(Vec<String>);

impl Canaries {
    fn new() -> Self {
        Self(["A", "H", "E", "Q", "P", "L"].map(token).to_vec())
    }

    /// The fixture text with every `@NAME@` filled in.
    fn fill(&self, text: &str) -> String {
        [
            ("@ACCOUNT@", 0),
            ("@HEADER@", 1),
            ("@ENV@", 2),
            ("@QUERY@", 3),
            ("@PATH@", 4),
            ("@LABEL@", 5),
        ]
        .iter()
        .fold(text.to_owned(), |text, (name, at)| {
            text.replace(name, &self.0[*at])
        })
    }

    /// Everything the output could show: the JSON for the page, the debug text and the prompt.
    fn assert_absent(&self, listings: &[Listing], plan: &Plan) {
        let shown = [
            serde_json::to_string(listings).unwrap(),
            format!("{listings:?}"),
            plan.detail(),
        ]
        .join("\n");

        for canary in &self.0 {
            assert!(
                !shown.contains(canary.as_str()),
                "{canary} reached the output"
            );
        }

        assert!(!shown.contains("person@example.com"));
    }
}

pub(super) fn home(name: &str) -> (TestDir, PathBuf) {
    let dir = TestDir::new(&format!("mcp-import-{name}")).canonical();
    let home = dir.join("home");

    fs::create_dir_all(&home).unwrap();

    (dir, home)
}

pub(super) fn put(base: &Path, relative: &str, text: &str) {
    let path = base.join(relative);

    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

pub(super) fn tool(id: &str) -> &'static ToolFile {
    TOOLS.iter().find(|tool| tool.id == id).unwrap()
}

/// Writes `text` where `id`'s user file goes and reads it.
fn read_user(home: &Path, id: &str, text: &str) -> Listing {
    put(home, tool(id).user.unwrap(), text);

    plan(&[id], Scope::User, Some(home.to_owned()), &[])
        .unwrap()
        .run(&[])
        .remove(0)
}

type Row = (String, Kind, Option<Protocol>, Option<String>, Vec<Issue>);

fn rows(listing: &Listing) -> Vec<Row> {
    assert_eq!(
        (listing.status, listing.reason),
        (Status::Read, None),
        "{listing:?}"
    );

    listing
        .entries
        .iter()
        .map(|entry| {
            (
                entry.name.clone(),
                entry.kind,
                entry.protocol,
                entry.url.clone(),
                entry.issues.clone(),
            )
        })
        .collect()
}

fn row(
    name: &str,
    kind: Kind,
    protocol: Option<Protocol>,
    url: Option<&str>,
    issues: &[Issue],
) -> Row {
    (
        name.into(),
        kind,
        protocol,
        url.map(String::from),
        issues.to_vec(),
    )
}

fn refused(listing: &Listing, reason: &str) {
    assert_eq!(listing.status, Status::Refused, "{listing:?}");
    assert_eq!(listing.reason, Some(reason));
    assert!(listing.entries.is_empty() && listing.file_hash.is_none());
}

#[test]
fn claude_user_file_gives_servers_and_none_of_the_account_data() {
    let (_dir, home) = home("claude");
    let canaries = Canaries::new();
    let text = canaries.fill(CLAUDE);

    put(&home, ".claude.json", &text);

    let plan = plan(&["claude"], Scope::User, Some(home.clone()), &[]).unwrap();

    let listings = plan.run(&[]);
    let listing = &listings[0];

    assert_eq!(
        rows(listing),
        [
            row(
                "docs",
                Kind::Remote,
                Some(Protocol::Http),
                Some("https://docs.example.com/mcp"),
                &[]
            ),
            row(
                "legacy",
                Kind::Remote,
                Some(Protocol::Sse),
                Some("https://events.example.com/sse"),
                &[]
            ),
            row(
                "files",
                Kind::Command,
                None,
                None,
                &[Issue::EnvVarReference]
            ),
            row(
                "keyed-query",
                Kind::Remote,
                Some(Protocol::Http),
                None,
                &[Issue::AddressQuery]
            ),
            row(
                "keyed-path",
                Kind::Remote,
                Some(Protocol::Http),
                None,
                &[Issue::AddressKeyLike]
            ),
            row(
                "keyed-label",
                Kind::Remote,
                Some(Protocol::Http),
                None,
                &[Issue::AddressKeyLike]
            ),
            row(
                "local",
                Kind::Remote,
                Some(Protocol::Http),
                None,
                &[Issue::NeedsThisComputer]
            ),
            row("typeless", Kind::Unknown, None, None, &[Issue::UnknownType]),
            row(
                "expanding",
                Kind::Remote,
                Some(Protocol::Http),
                None,
                &[Issue::VarReference]
            ),
            row("app-db", Kind::Command, None, None, &[]),
            row(
                "docs",
                Kind::Remote,
                Some(Protocol::Http),
                None,
                &[Issue::DuplicateName]
            ),
        ]
    );
    assert_eq!(listing.entries[0].header_names, ["Authorization"]);
    assert_eq!(listing.entries[2].env_names, ["FILES_KEY", "FROM_SHELL"]);
    assert_eq!(listing.entries[2].header_names, Vec::<String>::new());
    canaries.assert_absent(&listings, &plan);
}

#[test]
fn every_format_is_sorted_and_no_value_reaches_the_output() {
    let remote =
        |name: &str, protocol, url: &str| row(name, Kind::Remote, Some(protocol), Some(url), &[]);
    let cases: [(&str, &str, Vec<Row>); 3] = [
        (
            "cursor",
            CURSOR,
            vec![
                remote("remote", Protocol::Http, "https://mcp.example.com/mcp"),
                row("local", Kind::Command, None, None, &[]),
                row("rel", Kind::Command, None, None, &[Issue::RelativeCommand]),
                row("interp", Kind::Command, None, None, &[Issue::VarReference]),
            ],
        ),
        (
            "gemini",
            GEMINI,
            vec![
                remote("sse", Protocol::Sse, "https://sse.example.com/sse"),
                remote("http", Protocol::Http, "https://http.example.com/mcp"),
                row("cwd", Kind::Command, None, None, &[Issue::Cwd]),
                row(
                    "shell-var",
                    Kind::Command,
                    None,
                    None,
                    &[Issue::EnvVarReference],
                ),
                row(
                    "both",
                    Kind::Unknown,
                    None,
                    None,
                    &[Issue::AmbiguousTransport],
                ),
            ],
        ),
        (
            "windsurf",
            WINDSURF,
            vec![
                remote("remote", Protocol::Http, "https://w.example.com/mcp"),
                remote("plain-url", Protocol::Http, "https://u.example.com/mcp"),
                row(
                    "both",
                    Kind::Unknown,
                    None,
                    None,
                    &[Issue::AmbiguousTransport],
                ),
                row("local", Kind::Command, None, None, &[]),
            ],
        ),
    ];

    for (id, fixture, expected) in cases {
        let (_dir, home) = home(id);
        let canaries = Canaries::new();

        put(&home, tool(id).user.unwrap(), &canaries.fill(fixture));

        let plan = plan(&[id], Scope::User, Some(home), &[]).unwrap();
        let listings = plan.run(&[]);

        assert_eq!(rows(&listings[0]), expected, "{id}");
        canaries.assert_absent(&listings, &plan);
    }
}

#[test]
fn vscode_has_no_user_file_and_its_project_file_is_sorted() {
    let (dir, home) = home("vscode");
    let folder = dir.join("work");
    let canaries = Canaries::new();

    put(&folder, ".vscode/mcp.json", &canaries.fill(VSCODE));

    let roots = [folder];
    let user = plan(&["vscode"], Scope::User, Some(home.clone()), &roots).unwrap();
    let project = plan(&["vscode"], Scope::Project, Some(home), &roots).unwrap();
    let listings = project.run(&roots);
    let remote =
        |name: &str, protocol, url: &str| row(name, Kind::Remote, Some(protocol), Some(url), &[]);

    assert!(user.run(&roots).is_empty() && user.detail().is_empty());
    assert_eq!(
        rows(&listings[0]),
        [
            row(
                "remote",
                Kind::Remote,
                Some(Protocol::Http),
                None,
                &[Issue::InputsReference]
            ),
            remote("plain", Protocol::Http, "https://p.example.com/mcp"),
            row(
                "needs-input",
                Kind::Command,
                None,
                None,
                &[Issue::InputsReference],
            ),
            row(
                "arg-input",
                Kind::Command,
                None,
                None,
                &[Issue::InputsReference],
            ),
            remote("legacy", Protocol::Sse, "https://s.example.com/sse"),
            row("untyped", Kind::Unknown, None, None, &[Issue::UnknownType]),
        ]
    );
    canaries.assert_absent(&listings, &project);
}

#[test]
fn the_hash_is_the_sha256_of_the_file() {
    let (_dir, home) = home("hash");
    let listing = read_user(&home, "cursor", r#"{"mcpServers":{"a":{"command":"x"}}}"#);

    assert_eq!(
        listing.file_hash.as_deref(),
        Some("c2e976ed510de8c70f2866b73525d3c289608178eb7fdb59f586c6e6969e8249")
    );
}

#[test]
fn names_are_cleaned_cut_and_checked() {
    let (_dir, home) = home("naming");
    let long = "n".repeat(100);
    let text = format!(
        r#"{{"mcpServers": {{
            "ev\u202eil\u0007": {{"command": "node"}},
            "evil": {{"command": "node"}},
            "\u200b": {{"command": "node"}},
            "__proto__": {{"command": "node"}},
            "constructor": {{"serverUrl": "https://a.example.com/x", "command": "node"}},
            "prototype": {{"command": "node"}},
            "toString": {{"command": "node"}},
            "{long}": {{"command": "node"}}
        }}}}"#
    );
    let listing = read_user(&home, "windsurf", &text);
    let names: Vec<_> = listing
        .entries
        .iter()
        .map(|entry| (entry.name.as_str(), entry.issues.clone()))
        .collect();

    assert_eq!(
        names,
        [
            ("evil", vec![]),
            ("evil", vec![Issue::DuplicateName]),
            ("", vec![Issue::BadName]),
            ("__proto__", vec![Issue::ReservedName]),
            (
                "constructor",
                vec![Issue::ReservedName, Issue::AmbiguousTransport]
            ),
            ("prototype", vec![Issue::ReservedName]),
            ("toString", vec![Issue::ReservedName]),
            (&long[..MAX_NAME_CHARS], vec![]),
        ]
    );
    assert!(listing.entries.iter().all(|entry| entry.url.is_none()));
}

#[test]
fn malformed_files_are_refused_with_a_fixed_reason_that_quotes_nothing() {
    let canary = token("H");
    let cases = [
        ("{}\n{}", NOT_VALID),
        ("", NOT_VALID),
        ("[1]", NOT_VALID),
        ("{\"mcpServers\": {", NOT_VALID),
        (&format!("{{\"mcpServers\": \"{canary}\"}}"), NOT_VALID),
        (
            &format!("{{\"mcpServers\": {{\"a\": \"{canary}\"}}}}"),
            NOT_VALID,
        ),
        (
            &format!(
                "{{\"mcpServers\": {{\"a\": {{\"command\": \"x\", \"command\": \"{canary}\"}}}}}}"
            ),
            NOT_VALID,
        ),
        (
            &format!(
                "{{\"mcpServers\": {{\"a\": {{\"env\": {{\"K\": \"{canary}\"}}}}}}}} trailing"
            ),
            NOT_VALID,
        ),
        (&format!("{{\"x\": {}}}", "[".repeat(10_000)), NOT_VALID),
        (
            &format!(
                "{{\"mcpServers\": {{\"a\": {{\"env\": {}}}}}}}",
                "[".repeat(10_000)
            ),
            NOT_VALID,
        ),
        ("{\"mcpServers\": {}, \"mcpServers\": {}}", DUPLICATE_KEY),
        ("{\"mcpServers\": {\"a\": {}, \"a\": {}}}", DUPLICATE_KEY),
    ];

    for (text, reason) in cases {
        let (_dir, home) = home("hostile");
        let listing = read_user(&home, "cursor", text);

        refused(&listing, reason);
        assert!(!format!("{listing:?}").contains(&canary));
    }
}

#[test]
fn a_file_lists_at_most_a_hundred_servers_across_its_sections() {
    let servers = |count: usize| {
        (0..count)
            .map(|index| {
                (
                    format!("s{index}"),
                    serde_json::json!({ "command": "node" }),
                )
            })
            .collect::<serde_json::Map<_, _>>()
    };
    let (_dir, home) = home("many");
    let listing = read_user(
        &home,
        "cursor",
        &serde_json::json!({ "mcpServers": servers(100) }).to_string(),
    );

    assert_eq!(listing.entries.len(), 100);

    let listing = read_user(
        &home,
        "cursor",
        &serde_json::json!({ "mcpServers": servers(101) }).to_string(),
    );

    refused(&listing, TOO_MANY);

    let listing = read_user(
        &home,
        "claude",
        &serde_json::json!({
            "mcpServers": servers(60),
            "projects": { "/a": { "mcpServers": servers(41) } },
        })
        .to_string(),
    );

    refused(&listing, TOO_MANY);
}

#[test]
fn a_file_over_the_cap_is_refused_unread() {
    let (_dir, home) = home("large");
    let path = home.join(tool("cursor").user.unwrap());

    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::File::create(&path)
        .unwrap()
        .set_len(MAX_FILE_BYTES + 1)
        .unwrap();

    let listing = plan(&["cursor"], Scope::User, Some(home), &[])
        .unwrap()
        .run(&[])
        .remove(0);

    refused(&listing, TOO_LARGE);
}

#[test]
fn a_file_at_the_cap_still_reads() {
    let (_dir, home) = home("cap");
    let padding = " ".repeat(MAX_FILE_BYTES as usize - 2);

    assert_eq!(
        read_user(&home, "cursor", &format!("{{{padding}}}")).status,
        Status::Read
    );
}

#[test]
fn a_missing_file_is_missing_and_a_user_file_of_another_tool_is_never_touched() {
    let (_dir, home) = home("missing");

    put(&home, ".cursor/mcp.json", "{}");

    let listings = plan(&["claude", "cursor"], Scope::User, Some(home), &[])
        .unwrap()
        .run(&[]);

    assert_eq!(
        listings
            .iter()
            .map(|each| (each.tool, each.status))
            .collect::<Vec<_>>(),
        [("claude", Status::Missing), ("cursor", Status::Read)]
    );
}

#[test]
fn only_listed_tools_can_be_planned() {
    let (_dir, home) = home("validate");
    let attempt = |tools: &[&str]| plan(tools, Scope::User, Some(home.clone()), &[]).err();

    for tools in [
        vec!["~/.ssh/id_ed25519"],
        vec!["/etc/passwd"],
        vec![".claude.json"],
        vec!["claude", "claude"],
        vec!["CLAUDE"],
        vec![],
        vec!["claude", "cursor", "gemini", "windsurf", "vscode", "claude"],
    ] {
        assert!(attempt(&tools).is_some(), "{tools:?}");
    }

    assert!(plan(&["claude"], Scope::User, None, &[]).is_err());
    assert!(attempt(&["vscode", "claude"]).is_none());
}

#[cfg(unix)]
mod links {
    use super::*;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::symlink;

    fn first(plan: &Plan) -> Listing {
        plan.run(&[]).remove(0)
    }

    #[test]
    fn a_link_out_of_the_home_folder_is_refused() {
        let (dir, home) = home("link-out");

        put(&dir, "outside.json", "{\"mcpServers\": {}}");
        symlink(dir.join("outside.json"), home.join(".claude.json")).unwrap();

        let plan = plan(&["claude"], Scope::User, Some(home), &[]).unwrap();

        assert!(plan.detail().contains("refused"));
        refused(&first(&plan), "it links outside the home folder");
    }

    #[test]
    fn a_link_inside_the_home_folder_is_followed_and_named() {
        let (_dir, home) = home("link-in");

        put(&home, "dotfiles/claude.json", "{\"mcpServers\": {}}");
        symlink(home.join("dotfiles/claude.json"), home.join(".claude.json")).unwrap();

        let plan = plan(&["claude"], Scope::User, Some(home.clone()), &[]).unwrap();

        assert!(plan.detail().contains(&format!(
            "(links to {})",
            home.join("dotfiles/claude.json").display()
        )));
        assert_eq!(first(&plan).status, Status::Read);
    }

    #[test]
    fn a_link_to_something_that_is_not_json_is_refused() {
        let (_dir, home) = home("link-text");

        put(&home, "notes.txt", "{}");
        symlink(home.join("notes.txt"), home.join(".claude.json")).unwrap();

        refused(
            &first(&plan(&["claude"], Scope::User, Some(home), &[]).unwrap()),
            NOT_JSON,
        );
    }

    #[test]
    fn a_hard_link_is_refused() {
        let (dir, home) = home("hard");

        put(&dir, "other.json", "{}");
        fs::hard_link(dir.join("other.json"), home.join(".claude.json")).unwrap();

        refused(
            &first(&plan(&["claude"], Scope::User, Some(home), &[]).unwrap()),
            crate::global_instructions::HARD_LINKED,
        );
    }

    #[test]
    fn a_fifo_is_refused_without_waiting_on_it() {
        let (_dir, home) = home("fifo");
        let path = home.join(".claude.json");
        let name = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();

        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        refused(
            &first(&plan(&["claude"], Scope::User, Some(home), &[]).unwrap()),
            "it is not a regular file",
        );
    }

    #[test]
    fn a_file_swapped_in_after_the_plan_is_refused() {
        let (dir, home) = home("swap");

        put(&home, ".cursor/mcp.json", "{}");

        let plan = plan(&["cursor"], Scope::User, Some(home.clone()), &[]).unwrap();

        put(
            &dir,
            "new.json",
            "{\"mcpServers\": {\"a\": {\"command\": \"x\"}}}",
        );
        fs::rename(dir.join("new.json"), home.join(".cursor/mcp.json")).unwrap();

        refused(&first(&plan), crate::global_instructions::CHANGED);
    }

    #[test]
    fn a_link_swapped_in_after_the_plan_is_refused() {
        let (dir, home) = home("swap-link");

        put(&home, ".cursor/mcp.json", "{}");
        put(&dir, "elsewhere.json", "{}");

        let plan = plan(&["cursor"], Scope::User, Some(home.clone()), &[]).unwrap();

        fs::remove_file(home.join(".cursor/mcp.json")).unwrap();
        symlink(dir.join("elsewhere.json"), home.join(".cursor/mcp.json")).unwrap();

        assert_eq!(first(&plan).status, Status::Refused);
    }

    #[test]
    fn a_file_that_appears_after_the_plan_is_refused_as_changed() {
        let (_dir, home) = home("appear");
        let plan = plan(&["cursor"], Scope::User, Some(home.clone()), &[]).unwrap();

        put(&home, ".cursor/mcp.json", "{}");

        refused(&first(&plan), crate::global_instructions::CHANGED);
    }

    #[test]
    fn a_user_file_inside_a_shared_folder_is_refused() {
        let (_dir, home) = home("shared-user");
        let shared = home.join("work");

        put(&home, "work/claude.json", "{}");
        symlink(shared.join("claude.json"), home.join(".claude.json")).unwrap();

        refused(
            &first(&plan(&["claude"], Scope::User, Some(home), &[shared]).unwrap()),
            crate::global_instructions::SHARED,
        );
    }

    #[test]
    fn a_project_file_swapped_after_the_plan_is_refused() {
        let (dir, home) = home("project-swap");
        let folder = dir.join("work");

        put(&folder, ".mcp.json", "{}");

        let roots = [folder.clone()];
        let plan = plan(&["claude"], Scope::Project, Some(home), &roots).unwrap();

        put(&dir, "new.json", "{}");
        fs::rename(dir.join("new.json"), folder.join(".mcp.json")).unwrap();

        refused(&plan.run(&roots)[0], crate::global_instructions::CHANGED);
    }

    #[test]
    fn a_project_file_reached_through_a_link_is_refused() {
        let (dir, home) = home("project-link");
        let folder = dir.join("work");

        put(&dir, "elsewhere/mcp.json", "{}");
        fs::create_dir_all(&folder).unwrap();
        symlink(dir.join("elsewhere"), folder.join(".cursor")).unwrap();
        symlink(dir.join("elsewhere/mcp.json"), folder.join(".mcp.json")).unwrap();

        let plan = plan(&["claude", "cursor"], Scope::Project, Some(home), &[folder]).unwrap();

        for listing in plan.run(&plan.roots) {
            refused(&listing, LINKED);
        }
    }
}

#[test]
fn a_project_file_is_read_from_the_top_of_a_shared_folder() {
    let (dir, home) = home("project");
    let folder = dir.join("work app");
    let canaries = Canaries::new();

    put(&folder, ".cursor/mcp.json", &canaries.fill(CURSOR));
    put(&folder, ".vscode/mcp.json", &canaries.fill(VSCODE));
    put(
        &folder,
        "sub/.mcp.json",
        "{\"mcpServers\": {\"deep\": {\"command\": \"x\"}}}",
    );

    let roots = [folder.clone()];
    let plan = plan(
        &["claude", "cursor", "windsurf", "vscode"],
        Scope::Project,
        Some(home),
        &roots,
    )
    .unwrap();
    let listings = plan.run(&roots);

    assert_eq!(
        listings
            .iter()
            .map(|each| (each.tool, each.status, each.folder_label.as_deref()))
            .collect::<Vec<_>>(),
        [
            ("claude", Status::Missing, Some("work app")),
            ("cursor", Status::Read, Some("work app")),
            ("vscode", Status::Read, Some("work app")),
        ]
    );
    assert_eq!(listings[1].entries.len(), 4);
    assert!(listings.iter().all(|each| each.scope == Scope::Project));
    canaries.assert_absent(&listings, &plan);
}

#[test]
fn a_project_read_covers_each_shared_folder_and_not_one_that_was_unshared() {
    let (dir, home) = home("project-roots");
    let (first, second) = (dir.join("a"), dir.join("b"));

    put(&first, ".mcp.json", "{}");
    put(&second, ".mcp.json", "{}");

    let roots = [first.clone(), second.clone()];
    let plan = plan(&["claude"], Scope::Project, Some(home), &roots).unwrap();

    assert_eq!(
        plan.run(&roots)
            .iter()
            .map(|each| each.status)
            .collect::<Vec<_>>(),
        [Status::Read, Status::Read]
    );

    let after = plan.run(&[second]);

    refused(&after[0], UNSHARED);
    assert_eq!(after[1].status, Status::Read);
}

#[test]
fn the_prompt_names_every_file_by_full_path() {
    let (dir, home) = home("detail");
    let folder = dir.join("work");

    put(&home, ".cursor/mcp.json", "{}");
    fs::create_dir_all(&folder).unwrap();

    let user = plan(&["claude", "cursor"], Scope::User, Some(home.clone()), &[]).unwrap();
    let project = plan(
        &["claude"],
        Scope::Project,
        Some(home.clone()),
        std::slice::from_ref(&folder),
    )
    .unwrap();

    assert_eq!(
        user.detail(),
        format!(
            "  {} (not there)\n  {}",
            home.join(".claude.json").display(),
            home.join(".cursor/mcp.json").display()
        )
    );
    assert_eq!(
        project.detail(),
        format!("  {} (not there)", folder.join(".mcp.json").display())
    );
}
