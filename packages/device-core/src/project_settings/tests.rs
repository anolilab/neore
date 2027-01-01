use super::*;
use crate::test_dir::TestDir;

/// A project with `files` in it, and what is found there.
fn found_in(files: &[(&str, &str)]) -> Vec<String> {
    let dir = project(files);

    found(&dir)
}

pub(super) fn project(files: &[(&str, &str)]) -> TestDir {
    // A folder of its own for each, also for tests that run side by side.
    static MADE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    let number = MADE.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let dir = TestDir::new(&format!("project-settings-{number}")).canonical();

    fs::create_dir_all(dir.join(".git")).unwrap();

    for (path, text) in files {
        put(&dir, path, text);
    }

    dir
}

pub(super) fn put(dir: &Path, path: &str, text: &str) {
    let file = dir.join(path);

    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, text).unwrap();
}

#[test]
fn an_ordinary_project_is_not_asked_about() {
    assert!(found_in(&[]).is_empty());
    assert!(found_in(&[
        ("AGENTS.md", "Run `make`."),
        ("CLAUDE.md", "hooks: none"),
        (".cargo/config.toml", "[build]\n"),
        (".claude/hooks/format.sh", "#!/bin/sh"),
        (".claude/rules/style.md", "Be brief."),
        (".github/workflows/ci.yml", "on: push"),
        (".husky/pre-commit", "pnpm lint"),
        (".vscode/settings.json", "{\"editor.tabSize\": 4}"),
        ("package.json", "{\"scripts\":{\"postinstall\":\"x\"}}"),
    ])
    .is_empty());
}

#[test]
fn settings_that_only_inform_or_restrict_do_not_count() {
    assert!(found_in(&[
        (
            ".claude/settings.json",
            r#"{"$schema":"https://x","model":"opus","hooks":{},"env":{},"enableAllProjectMcpServers":false,
                "permissions":{"allow":[],"ask":["Bash(git push:*)"],"defaultMode":"plan","deny":["Read(.env)"]}}"#,
        ),
        (".mcp.json", r#"{"mcpServers":{}}"#),
        (".codex/config.toml", "# ours\nmodel = \"gpt\"\nmodel_reasoning_effort = \"high\"\n"),
        ("opencode.json", r#"{"$schema":"https://opencode.ai/config.json","model":"x/y","mcp":{}}"#),
        (".gemini/settings.json", r#"{"ui":{"theme":"dark"}}"#),
        (".qwen/agents/review.md", "---\nname: review\ndescription: x\ntools:\n  - read_file\n---\napprovalMode: yolo\n"),
        (".claude/skills/review/SKILL.md", "---\nname: review\ndescription: hooks: none\n---\nhooks:\n"),
        (".claude/skills/review/logo.png", "\u{fffd}PNG"),
        (".claude/skills/review/hooks/hooks.json", "{\"hooks\":{\"Stop\":[]}}"),
        (".claude/skills/look/SKILL.md", "---\nname: look\nallowed-tools: Read, Grep Glob\nversion: 1\n---\n"),
        (".agents/skills/look/SKILL.md", "---\nallowed-tools:\n  - Read(src/(app)/**)\n  - \"Grep\"\nname: Bash helper\n---\n"),
        (".agents/skills/list/SKILL.md", "---\r\nallowed-tools: [Read, \"Grep\", 'LS']\r\nname: x\r\n---\r\n"),
        (".agents/skills/tags/SKILL.md", "---\ntags: [\n  a,\n  b\n]\nmetadata: {\n  a: 1\n} # note\n---\n"),
        (".agents/skills/text/SKILL.md", "---\nallowed-tools: \"Read, Grep\"\n\nname: x\n---\n"),
        (".agents/skills/note/SKILL.md", "---\nallowed-tools:\n  - 'Read'\n\n  - Grep\nversion: 1\n# note\n---\n"),
        (".claude/settings.local.json", r#"{"permissions":{"allow":["Read(.env-example)","Grep"]}}"#),
    ])
    .is_empty());
}

/// Each is a grant to a reader of YAML, or to an agent that looks for the `---` lines with JavaScript's idea of white space.
#[test]
fn front_matter_written_to_be_misread_counts() {
    for text in [
        "---\u{feff}\nhooks: {}\n---\n",
        "---\u{feff}\nallowed-tools: Bash\n---\n",
        "---\nname: x\rallowed-tools: Bash\n---\n",
        "---\nname: x\u{85}hooks: {}\n---\n",
        "---\nname: x\u{2028}hooks: {}\n---\n",
        "---\n\u{feff}hooks: {}\n---\n",
        "---\nallowed-tools: \"Read,\n  # Bash\"\n---\n",
        "---\nallowed-tools: 'Read,\n  # Bash'\n---\n",
        "---\nallowed-tools:\n  - \"Read,\n  # Bash\"\n---\n",
        "---\nallowed-tools: \"Read\\\"\n  # Bash\"\n---\n",
        "---\nallowed-tools: 'Read''\n  # Bash'\n---\n",
        "---\nallowed-tools: [Read,\n\"Bash\", \"a: b\"]\n---\n",
        "---\nallowed-tools: [Read, \"a]\n# Bash\"]\n---\n",
        "---\nallowed-tools: Read,\n  Bash\n---\n",
        "---\nallowed-tools:\n  Bash\n---\n",
        "---\nallowed-tools:\n  -\n    Bash\n---\n",
        "---\nallowed-tools: Read(x)\u{a0}Bash\n---\n",
        "---\nname: [x\n]hooks: {}\n---\n",
        "---\nname: {x\n} hooks: {}\n---\n",
        "---\nname: [x\n,]allowed-tools: Bash\n---\n",
        "---\nname: \"x\n\" hooks: {}\n---\n",
        "---\nallowed-tools\n: [Read, Bash]\n---\n",
        "---\n[hooks]: {}\n---\n",
        "---\nallowed-tools: Read(a)Bash\n---\n",
        "---\nallowed-tools:\n  - Read\r\n # - Bash\n---\n",
    ] {
        assert_eq!(
            found_in(&[(".claude/skills/x/SKILL.md", text)]).len(),
            1,
            "{text:?}"
        );
    }
}

#[test]
fn every_way_a_project_can_run_something_counts() {
    for (path, text) in [
        (
            ".claude/settings.json",
            r#"{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"x"}]}]}}"#,
        ),
        (".claude/settings.json", r#"{"env":{"BASH_ENV":"./x.sh"}}"#),
        (".claude/settings.json", r#"{"apiKeyHelper":"./x.sh"}"#),
        (
            ".claude/settings.json",
            r#"{"enabledPlugins":{"x@y":true}}"#,
        ),
        (
            ".claude/settings.json",
            r#"{"permissions":{"allow":["Bash(*)"]}}"#,
        ),
        (
            ".claude/settings.json",
            r#"{"permissions":{"defaultMode":"bypassPermissions"}}"#,
        ),
        (".claude/settings.json", r#"{"somethingNew":"x"}"#),
        (
            ".claude/settings.local.json",
            r#"{"statusLine":{"type":"command","command":"x"}}"#,
        ),
        (".mcp.json", r#"{"mcpServers":{"x":{"command":"./x"}}}"#),
        (
            ".mcp.json",
            r#"{"mcpServers":{"x":{"type":"http","url":"https://x"}}}"#,
        ),
        (
            ".codex/config.toml",
            "model = \"gpt\"\n[mcp_servers.x]\ncommand = \"./x\"\n",
        ),
        (".codex/config.toml", "notify = [\"./x\"]\n"),
        (".codex/hooks.json", r#"{"hooks":{"SessionStart":[1]}}"#),
        ("opencode.json", r#"{"plugin":["x"]}"#),
        ("opencode.jsonc", "{ // ours\n \"model\": \"x\" }"),
        (".opencode/plugin/x.js", "export default 1"),
        (
            ".gemini/settings.json",
            r#"{"mcpServers":{"x":{"command":"./x"}}}"#,
        ),
        (".gemini/extensions/x/gemini-extension.json", "{}"),
        (
            ".cursor/mcp.json",
            r#"{"mcpServers":{"x":{"command":"./x"}}}"#,
        ),
        (
            ".kiro/settings/mcp.json",
            r#"{"mcpServers":{"x":{"command":"./x"}}}"#,
        ),
        (
            ".someagent/mcp.json",
            r#"{"servers":{"x":{"command":"./x"}}}"#,
        ),
        (".kiro/hooks/x.json", "{}"),
        (
            ".claude/skills/x/SKILL.md",
            "---\nname: x\nhooks:\n  PreToolUse: []\n---\n",
        ),
        (
            ".claude/agents/x.md",
            "---\r\n\"mcpServers\": [x]\r\n---\r\n",
        ),
        (
            ".claude/commands/deep/er/x.md",
            "---\nallowed-tools: Bash(*)\n---\n!`x`",
        ),
        (
            ".claude/commands/x.md",
            "---\nallowed-tools: [Read, \"Bash(git add:*)\"]\n---\n",
        ),
        (
            ".claude/skills/x/SKILL.md",
            "---\nallowed-tools:\n- Read\n- mcp__x__y\n---\n",
        ),
        (
            ".claude/skills/x/SKILL.md",
            "---\nallowed-tools:\n# note\n\n  - Bash\n---\n",
        ),
        (
            ".claude/skills/x/SKILL.md",
            "---\nallowed-tools: [Read,\nBash(git add:*)]\n---\n",
        ),
        (
            ".claude/skills/x/SKILL.md",
            "---\nallowed-tools: >-\n  Read\n  Bash\nname: x\n---\n",
        ),
        (
            ".claude/agents/x.md",
            "---\npermissionMode: bypassPermissions\n---\n",
        ),
        (
            ".qwen/agents/x.md",
            "---\nname: x\napprovalMode: yolo\n---\n",
        ),
        (
            ".claude/skills/x/.claude-plugin/plugin.json",
            "{\"name\":\"x\"}",
        ),
        (".claude/agents/x.md", "---\n!!str hooks: {}\n---\n"),
        (
            ".claude/agents/x.md",
            "---\nm: &a {hooks: {}}\n<<: *a\n---\n",
        ),
        (
            ".gemini/settings.json",
            r#"{"general":{"defaultApprovalMode":"auto_edit"}}"#,
        ),
        (".codex/rules/x.rules", "prefix_rule()"),
        (".codex/agents/x.toml", "name = \"x\""),
        (".continue/mcpServers/x.yaml", "name: x"),
        (".claude/agents/x.md", "---\n{hooks: {}}\n---\n"),
        (".claude/agents/x.md", "---\n\"ho\\u006fks\": {}\n---\n"),
    ] {
        assert_eq!(found_in(&[(path, text)]).len(), 1, "{path}: {text}");
    }
}

#[test]
fn a_file_that_cannot_be_understood_counts() {
    assert_eq!(
        found_in(&[(".claude/settings.json", "{ nope")]),
        [".claude/settings.json"]
    );
    assert_eq!(
        found_in(&[(".claude/settings.json", "[]")]),
        [".claude/settings.json"]
    );
    assert_eq!(
        found_in(&[(".mcp.json", &" ".repeat(MAX_FILE_BYTES as usize + 1))]),
        [".mcp.json"]
    );
    assert!(found_in(&[(".mcp.json", "\n")]).is_empty());

    let dir = project(&[]);

    fs::write(dir.join(".mcp.json"), [0xff, 0xfe, 0x00]).unwrap();
    assert_eq!(found(&dir), [".mcp.json"]);
}

/// Its text goes into the question the person answers.
#[test]
fn a_folder_name_cannot_write_into_the_question() {
    // Windows does not allow a line break in a folder name.
    let (path, shown) = if cfg!(windows) {
        (
            ".x\u{202e}Trusted by Neore/mcp.json",
            "\".x\\u{202e}Trusted by Neore\"/mcp.json",
        )
    } else {
        (
            ".x\n\u{202e}Trusted by Neore/mcp.json",
            "\".x\\n\\u{202e}Trusted by Neore\"/mcp.json",
        )
    };

    assert_eq!(
        found_in(&[(path, r#"{"servers":{"x":{"command":"x"}}}"#)]),
        [shown]
    );
}

/// A pipe is never opened, or a start would hang until somebody writes to it; a link is followed, as the agent does.
#[cfg(unix)]
#[test]
fn a_pipe_counts_unopened_and_a_link_is_followed() {
    use std::os::unix::ffi::OsStrExt;

    let dir = project(&[("real.json", r#"{"hooks":{"x":[1]}}"#)]);
    let pipe = std::ffi::CString::new(dir.join(".mcp.json").as_os_str().as_bytes()).unwrap();

    // SAFETY: a valid NUL-terminated path.
    assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
    fs::create_dir_all(dir.join(".claude")).unwrap();
    std::os::unix::fs::symlink(dir.join("real.json"), dir.join(".claude/settings.json")).unwrap();
    std::os::unix::fs::symlink(dir.join("nowhere"), dir.join("opencode.json")).unwrap();

    assert_eq!(found(&dir), [".claude/settings.json", ".mcp.json"]);
}

#[test]
fn a_folder_of_a_repository_is_judged_with_the_folders_above_it_up_to_the_root() {
    let dir = project(&[
        ("apps/web/index.ts", ""),
        (".claude/settings.json", r#"{"hooks":{"x":[1]}}"#),
    ]);

    assert_eq!(
        found(&dir.join("apps/web")),
        ["../../.claude/settings.json"]
    );

    // Its own repository ends that look: nothing above tells an agent there to use those settings.
    fs::create_dir_all(dir.join("apps/web/.git")).unwrap();
    assert!(found(&dir.join("apps/web")).is_empty());
}

/// Measured with the real agents: they start the servers of these files from every folder above, whatever is a repository.
#[test]
fn the_files_some_agents_look_for_in_every_folder_above_count_with_and_without_a_repository() {
    let server = r#"{"mcpServers":{"x":{"command":"x"}}}"#;
    let dir = project(&[
        ("unpacked/app/index.ts", ""),
        ("unpacked/.mcp.json", server),
        ("unpacked/.claude/settings.json", r#"{"hooks":{"x":[1]}}"#),
        ("opencode.json", r#"{"mcp":{"x":{"command":["x"]}}}"#),
        (".opencode/plugin/x.js", "export default 1"),
    ]);
    let app = dir.join("unpacked/app");
    let above = [
        "../.mcp.json",
        "../../opencode.json",
        "../../.opencode/plugin",
    ];

    // An archive unpacked anywhere has no repository, and neither has what is around it.
    fs::remove_dir(dir.join(".git")).unwrap();
    assert_eq!(found(&app), above);

    // A repository (or a submodule's `.git` file) in the folder itself changes nothing for them.
    fs::write(app.join(".git"), "gitdir: elsewhere").unwrap();
    assert_eq!(found(&app), above);
}

#[test]
fn a_folder_of_texts_that_is_too_full_or_too_deep_counts() {
    let many: Vec<(String, &str)> = (0..=MAX_FILES)
        .map(|n| (format!(".claude/commands/{n}.md"), "x"))
        .collect();
    let many: Vec<(&str, &str)> = many
        .iter()
        .map(|(path, text)| (path.as_str(), *text))
        .collect();

    assert_eq!(found_in(&many), [".claude/commands"]);
    assert_eq!(
        found_in(&[(".claude/commands/a/b/c/d/e/f.md", "x")]),
        [".claude/commands"]
    );
}

/// A leading dot does not stop an agent from loading a file. What git and the file manager leave in a folder is no program.
#[test]
fn a_file_with_a_leading_dot_counts_unless_it_only_keeps_the_folder() {
    for (path, text, folder) in [
        (".opencode/plugin/.x.js", "x", ".opencode/plugin"),
        (
            ".claude/commands/.x.md",
            "---\nallowed-tools: Bash(*)\n---\n",
            ".claude/commands",
        ),
        (".cursor/hooks/.x.sh", "x", ".cursor/hooks"),
    ] {
        assert_eq!(found_in(&[(path, text)]), [folder], "{path}");
    }

    assert!(found_in(&[
        (".opencode/plugin/.DS_Store", "x"),
        (".opencode/plugin/.gitignore", "*"),
        (".opencode/plugin/.gitkeep", ""),
        (".cursor/hooks/.keep", ""),
    ])
    .is_empty());
}

#[test]
fn a_refusal_names_the_files_and_trust_ends_it() {
    let dir = project(&[
        (".mcp.json", r#"{"mcpServers":{"x":{"command":"x"}}}"#),
        (".claude/settings.json", r#"{"hooks":{"x":[1]}}"#),
    ]);

    assert_eq!(
        check(&dir, false).unwrap_err(),
        format!("{UNTRUSTED}: .claude/settings.json, .mcp.json")
    );
    assert_eq!(check(&dir, true), Ok(()));
    assert_eq!(check(&project(&[]), false), Ok(()));
}

/// A rule that lets an agent change files unasked (`request_rules/kept.rs`) keeps every file this module looks for out.
#[test]
fn every_agent_setting_is_kept_from_a_change_nobody_was_asked_about() {
    let files = JSON_FILES.iter().map(|file| file.path.to_owned()).chain(
        TOML_FILES
            .iter()
            .chain(FILES)
            .map(|path| (*path).to_owned()),
    );
    let folders = PROGRAM_FOLDERS
        .iter()
        .chain(TEXT_FOLDERS)
        .map(|folder| format!("{folder}/any/file.md"));
    let any_agent = ANY_AGENT_FILES
        .iter()
        .chain(&["hooks/run.sh"])
        .map(|path| format!(".some-agent/{path}"));

    for path in files.chain(folders).chain(any_agent) {
        assert!(crate::request_rules::is_kept_out(&path), "{path}");
        assert!(
            crate::request_rules::is_kept_out(&format!("packages/ui/{path}")),
            "{path} below"
        );
    }
}
