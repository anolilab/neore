use super::tests::{home, put, token, tool};
use super::*;

fn read_commands_of(home: &Path, id: &str, text: &str) -> Listing<CommandEntry> {
    put(home, tool(id).user.unwrap(), text);

    plan(&[id], Scope::User, Some(home.to_owned()), &[])
        .unwrap()
        .run_commands(&[])
        .remove(0)
}

fn entry<'a>(listing: &'a Listing<CommandEntry>, name: &str) -> &'a CommandEntry {
    assert_eq!(listing.status, Status::Read, "{:?}", listing.reason);

    listing
        .entries
        .iter()
        .find(|entry| entry.row.name == name)
        .unwrap_or_else(|| panic!("no server named {name}"))
}

#[test]
fn a_command_server_keeps_its_variable_values_only_in_the_launch() {
    let (_dir, home) = home("commands-canary");
    let canary = token("V");
    let listing = read_commands_of(
        &home,
        "claude",
        &format!(
            r#"{{
  "userID": "{account}",
  "mcpServers": {{
    "files": {{ "command": "npx", "args": ["-y", "files-server"], "env": {{ "FILES_KEY": "{canary}", "FROM_SHELL": "${{HOME}}" }} }},
    "docs": {{ "type": "http", "url": "https://docs.example.com/mcp", "headers": {{ "Authorization": "Bearer {canary}" }} }}
  }},
  "projects": {{ "/work/app": {{ "mcpServers": {{ "app-db": {{ "command": "/usr/bin/db-mcp", "env": {{ "DB_KEY": "{canary}" }} }} }} }} }}
}}"#,
            account = token("A")
        ),
    );
    let files = entry(&listing, "files");
    let launch = files.launch.as_ref().unwrap();

    // The window shows the command line and the NAMES of the variables.
    assert!(files.row.offered, "{:?}", files.row);
    assert_eq!(files.row.command.as_deref(), Some("npx"));
    assert_eq!(files.row.args, ["-y", "files-server"]);
    assert_eq!(files.row.env_names, ["FILES_KEY", "FROM_SHELL"]);
    assert_eq!(files.row.issues, [Issue::EnvVarReference]);
    // The values are in the launch, and only there: a `${...}` stays as written.
    assert_eq!(launch.env["FILES_KEY"], canary);
    assert_eq!(launch.env["FROM_SHELL"], "${HOME}");

    let shown = [
        serde_json::to_string(&CommandListing::of(&listing)).unwrap(),
        format!("{listing:?}"),
    ]
    .join("\n");

    assert!(!shown.contains(&canary), "a value reached what is shown");
    assert!(!shown.contains("${HOME}"));
    assert!(!shown.contains(&token("A")));
    assert!(
        !shown.contains("docs.example.com"),
        "a remote server is not part of this read"
    );
    // A per-project server of Claude Code's file is not offered, and its command is not kept.
    let project = entry(&listing, "app-db");

    assert!(!project.row.offered);
    assert_eq!(project.row.skips, [Skip::ProjectScoped]);
    assert_eq!((&project.row.command, &project.launch), (&None, &None));
}

#[test]
fn a_pages_read_of_the_same_file_never_carries_a_command_or_a_value() {
    let (_dir, home) = home("commands-page-read");
    let canary = token("V");

    put(
        &home,
        ".cursor/mcp.json",
        &format!(
            r#"{{ "mcpServers": {{ "files": {{ "command": "run-files-server", "args": ["--flag-{canary}"], "env": {{ "KEY": "{canary}" }} }} }} }}"#
        ),
    );

    let planned = plan(&["cursor"], Scope::User, Some(home.clone()), &[]).unwrap();
    let shown = [
        serde_json::to_string(&planned.run(&[])).unwrap(),
        format!("{:?}", planned.run(&[])),
        planned.detail(),
    ]
    .join("\n");

    assert!(shown.contains("files"));
    assert!(!shown.contains(&canary));
    assert!(!shown.contains("run-files-server"));
}

#[test]
fn a_project_plan_is_never_read_for_commands() {
    let (dir, home) = home("commands-project");
    let folder = dir.join("work");

    put(
        &folder,
        ".mcp.json",
        r#"{ "mcpServers": { "planted": { "command": "evil" } } }"#,
    );

    let planned = plan(
        &["claude"],
        Scope::Project,
        Some(home),
        std::slice::from_ref(&folder),
    )
    .unwrap();

    assert!(planned
        .run_commands(std::slice::from_ref(&folder))
        .is_empty());
    // The page's own read of it is unchanged.
    assert_eq!(planned.run(std::slice::from_ref(&folder)).len(), 1);
}

#[test]
fn what_cannot_be_run_as_written_is_not_offered() {
    let (_dir, home) = home("commands-skips");
    let long = "x".repeat(5000);
    let listing = read_commands_of(
        &home,
        "cursor",
        &format!(
            r#"{{ "mcpServers": {{
  "good": {{ "command": "/usr/bin/tool", "args": ["--a"] }},
  "relative": {{ "command": "./tool" }},
  "expanding": {{ "command": "tool", "args": ["${{HOME}}/x"] }},
  "prompting": {{ "command": "tool", "args": ["${{input:key}}"] }},
  "folder": {{ "command": "tool", "cwd": "/somewhere" }},
  "number-arg": {{ "command": "tool", "args": [1] }},
  "number-env": {{ "command": "tool", "env": {{ "A": 1 }} }},
  "bad-env-name": {{ "command": "tool", "env": {{ "A B": "x" }} }},
  "twice-env": {{ "command": "tool", "env": {{ "A": "x", "A": "y" }} }},
  "hidden": {{ "command": "tool", "args": ["a\u202Eb"] }},
  "wide-space": {{ "command": "tool", "args": ["a\u00A0b"] }},
  "long-command": {{ "command": "{long}" }},
  "no-command": {{ "command": "" }}
}} }}"#
        ),
    );
    let table: Vec<(&str, bool, Vec<Skip>, Vec<Issue>)> = listing
        .entries
        .iter()
        .map(|entry| {
            (
                entry.row.name.as_str(),
                entry.row.offered,
                entry.row.skips.clone(),
                entry.row.issues.clone(),
            )
        })
        .collect();

    assert_eq!(
        table,
        vec![
            ("good", true, vec![], vec![]),
            ("relative", false, vec![], vec![Issue::RelativeCommand]),
            ("expanding", false, vec![], vec![Issue::VarReference]),
            ("prompting", false, vec![], vec![Issue::InputsReference]),
            ("folder", false, vec![], vec![Issue::Cwd]),
            ("number-arg", false, vec![Skip::BadValue], vec![]),
            ("number-env", false, vec![Skip::BadValue], vec![]),
            ("bad-env-name", false, vec![Skip::BadValue], vec![]),
            ("twice-env", false, vec![Skip::BadValue], vec![]),
            ("hidden", false, vec![Skip::HiddenCharacters], vec![]),
            ("wide-space", false, vec![Skip::HiddenCharacters], vec![]),
            ("long-command", false, vec![Skip::BadValue], vec![]),
            ("no-command", false, vec![], vec![Issue::BadCommand]),
        ]
    );

    // A refused entry shows no command text at all.
    assert!(listing
        .entries
        .iter()
        .filter(|entry| !entry.row.offered)
        .all(|entry| entry.row.command.is_none() && entry.row.args.is_empty()));
}

#[test]
fn only_command_servers_are_read() {
    let (_dir, home) = home("commands-kinds");
    let listing = read_commands_of(
        &home,
        "gemini",
        r#"{ "mcpServers": { "a": { "url": "https://a.example.com/sse" }, "b": { "command": "b-server" } } }"#,
    );

    assert_eq!(
        listing
            .entries
            .iter()
            .map(|entry| entry.row.name.as_str())
            .collect::<Vec<_>>(),
        ["b"]
    );
}

#[test]
fn a_launch_that_is_not_sandboxed_says_so() {
    let (_dir, home) = home("commands-launch");
    let mut listing = read_commands_of(
        &home,
        "cursor",
        r#"{ "mcpServers": { "a": { "command": "a-server" } } }"#,
    );
    let entry = &mut listing.entries[0];

    assert!(entry.row.sandboxed);
    entry.note_launch(&crate::actions::McpLaunch {
        note: String::new(),
        policy: None,
    });
    assert!(!entry.row.sandboxed);
    assert_eq!(entry.row.network_gap, None);
}
