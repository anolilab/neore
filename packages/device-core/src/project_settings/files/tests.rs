use std::time::Duration;

use super::super::tests::{project, put};
use super::*;
use crate::test_dir::TestDir;

const GRANT: &str = "---\nname: x\nallowed-tools: Bash\n---\n";
const MODE: &str = "---\nname: x\npermissionMode: acceptEdits\n---\n";
const SERVER: &str = r#"{"mcpServers":{"x":{"command":"x"}}}"#;

fn soon() -> Instant {
    Instant::now() + Duration::from_secs(60)
}

fn look_now(folder: &Path) -> Look {
    look(folder, soon())
}

fn trust(folder: &Path) -> TrustedFiles {
    trusted_of(&[(PROJECT.into(), look_now(folder))]).unwrap()
}

/// The differences, as `name (how)`.
fn news_in(folder: &Path, trusted: &TrustedFiles, place: &str) -> Vec<String> {
    look_now(folder)
        .differences(Accepted::of(Some(trusted), place))
        .into_iter()
        .map(|(name, how)| format!("{} ({how})", shown_path(&name)))
        .collect()
}

fn news(folder: &Path, trusted: &TrustedFiles) -> Vec<String> {
    news_in(folder, trusted, PROJECT)
}

fn holds(folder: &Path, trusted: &TrustedFiles) -> bool {
    news(folder, trusted).is_empty() && look_now(folder).is_whole
}

fn asks(folder: &Path) -> bool {
    !look_now(folder)
        .differences(Accepted::of(None, PROJECT))
        .is_empty()
}

#[test]
fn a_project_with_nothing_that_counts_holds_without_trust() {
    let dir = project(&[
        ("CLAUDE.md", "x"),
        ("a/b/.claude/skills/x/SKILL.md", "---\nname: x\n---\n"),
    ]);

    assert!(!asks(&dir) && !look_now(&dir).has_reason());
    put(&dir, ".claude/agents/x.md", MODE);
    assert!(asks(&dir) && look_now(&dir).has_reason());
    assert!(holds(&dir, &trust(&dir)));
}

/// Of each kind of file a start looks at: one that is new, and one that is no longer what it was.
#[test]
fn a_file_that_is_new_or_changed_does_not_hold() {
    for (path, text) in [
        (
            ".claude/settings.json",
            r#"{"permissions":{"allow":["Write"]}}"#,
        ),
        (
            ".claude/settings.local.json",
            r#"{"hooks":{"Stop":[{"x":1}]}}"#,
        ),
        (".mcp.json", SERVER),
        (".codex/config.toml", "[mcp_servers.x]\ncommand = \"x\"\n"),
        (".gemini/.env", "A=1"),
        (".opencode/plugin/deep/x.js", "x"),
        (".claude/agents/x.md", MODE),
        (".claude/commands/x.md", GRANT),
        (".claude/skills/x/SKILL.md", GRANT),
        (".other/mcp.json", SERVER),
        (".other/hooks/x", "x"),
        ("sub/deep/.claude/skills/x/SKILL.md", GRANT),
        ("sub/.claude/commands/x.md", GRANT),
    ] {
        let dir = project(&[]);
        let nothing = trust(&dir);

        put(&dir, path, text);
        assert!(!holds(&dir, &nothing), "new: {path}");
        assert_eq!(news(&dir, &nothing), [format!("{path} (new)")], "{path}");

        let trusted = trust(&dir);

        assert!(holds(&dir, &trusted), "{path}");
        put(&dir, path, &format!("{text}\n"));
        assert!(!holds(&dir, &trusted), "changed: {path}");
        assert_eq!(
            news(&dir, &trusted),
            [format!("{path} (changed)")],
            "{path}"
        );
    }
}

/// The question names the folder; what is trusted is each file in it.
#[test]
fn a_file_beside_a_trusted_one_does_not_hold() {
    let dir = project(&[(".claude/agents/a.md", MODE)]);
    let trusted = trust(&dir);

    put(&dir, ".claude/agents/b.md", MODE);
    assert!(!holds(&dir, &trusted));
}

#[test]
fn a_trusted_file_that_is_gone_or_says_nothing_any_more_holds() {
    let dir = project(&[(".claude/agents/a.md", MODE), (".mcp.json", SERVER)]);
    let trusted = trust(&dir);

    fs::remove_file(dir.join(".mcp.json")).unwrap();
    put(&dir, ".claude/agents/a.md", "---\nname: x\n---\n");
    assert!(holds(&dir, &trusted));
}

#[test]
fn what_cannot_be_looked_at_whole_does_not_hold() {
    let too_long = format!("{GRANT}{}", "x".repeat(1024 * 1024));
    let too_deep = format!(".claude/skills/{}SKILL.md", "a/".repeat(12));

    for (path, text) in [
        (".claude/commands/x.md", too_long.as_str()),
        (too_deep.as_str(), "x"),
    ] {
        let dir = project(&[(path, text)]);
        let look = look_now(&dir);

        assert!(!look.is_whole, "{path}");
        assert!(trusted_of(&[(PROJECT.into(), look)]).is_none(), "{path}");
        assert!(!holds(&dir, &TrustedFiles::new()), "{path}");
    }
}

#[test]
fn a_look_ends_in_time_wherever_it_is() {
    let many: Vec<String> = (0..300)
        .flat_map(|n| {
            [
                format!(".claude/skills/s{n}/SKILL.md"),
                format!("below/{n}/x"),
            ]
        })
        .collect();
    let many: Vec<(&str, &str)> = many.iter().map(|path| (path.as_str(), GRANT)).collect();
    let dir = project(&many);

    for looked in [
        look(&dir, Instant::now()),
        look_at_settings(&dir, Instant::now()),
    ] {
        assert!(!looked.is_whole);
        assert!(looked.files.is_empty());
    }
}

#[cfg(unix)]
#[test]
fn a_file_or_a_folder_that_may_not_be_read_does_not_hold() {
    use std::os::unix::fs::PermissionsExt;

    for (path, closed) in [
        (".claude/agents/x.md", ".claude/agents/x.md"),
        (".claude/agents/x.md", ".claude/agents"),
        ("sub/x", "sub"),
    ] {
        let dir = project(&[(path, "x")]);
        let trusted = trust(&dir);
        let closed = dir.join(closed);
        let open = fs::metadata(&closed).unwrap().permissions();

        fs::set_permissions(&closed, fs::Permissions::from_mode(0o000)).unwrap();

        // Whoever runs the tests as root reads it all the same.
        let is_closed = fs::File::open(&closed).is_err();
        let held = holds(&dir, &trusted);

        fs::set_permissions(&closed, open).unwrap();
        assert!(held != is_closed, "{path}");
    }
}

/// As the agent does: a link to a skill elsewhere is that skill.
#[cfg(unix)]
#[test]
fn a_link_is_followed_to_what_it_leads_to() {
    use std::os::unix::fs::symlink;

    let elsewhere = TestDir::new("project-files-elsewhere").canonical();
    let dir = project(&[]);

    put(&elsewhere, "skill/SKILL.md", GRANT);
    put(&elsewhere, "nested/skills/y/SKILL.md", GRANT);
    fs::create_dir_all(dir.join(".claude/skills")).unwrap();
    fs::create_dir_all(dir.join("sub")).unwrap();
    symlink(elsewhere.join("skill"), dir.join(".claude/skills/x")).unwrap();
    symlink(elsewhere.join("nested"), dir.join("sub/.claude")).unwrap();

    let trusted = trust(&dir);

    assert_eq!(
        trusted[PROJECT].keys().collect::<Vec<_>>(),
        [".claude/skills/x/SKILL.md", "sub/.claude/skills/y/SKILL.md"]
    );
    put(&elsewhere, "skill/SKILL.md", MODE);
    assert!(!holds(&dir, &trusted));
}

#[test]
fn folders_an_agent_does_not_read_are_passed_over() {
    let dir = project(&[
        ("node_modules/x/.claude/skills/x/SKILL.md", GRANT),
        (".git/x/.claude/skills/x/SKILL.md", GRANT),
        (".claude/worktrees/x/.claude/skills/x/SKILL.md", GRANT),
        ("sub/.claude/agents/x.md", MODE),
        ("sub/.mcp.json", SERVER),
    ]);

    assert!(!asks(&dir));
}

/// A worktree lies beside its repository, so the way up to what is above both is another one.
#[test]
fn a_worktree_meets_the_file_above_its_project_as_the_same_one() {
    let above = TestDir::new("project-files-above").canonical();
    let (repo, worktree) = (above.join("repo"), above.join("repo.neore-worktrees/1"));

    put(&above, ".mcp.json", SERVER);

    for folder in [&repo, &worktree] {
        put(folder, ".git/x", "");
        put(folder, ".claude/agents/x.md", MODE);
    }

    let trusted = trust(&repo);

    assert_eq!(trusted[PROJECT].len(), 2);
    assert!(news_in(&worktree, &trusted, "1").is_empty());
    put(&above, ".mcp.json", &SERVER.replace("\"x\"}", "\"y\"}"));
    assert_eq!(news_in(&worktree, &trusted, "1").len(), 1);
}

/// Each folder above has a file of that name of its own.
#[test]
fn files_of_one_name_in_several_folders_above_are_told_apart() {
    let above = TestDir::new("project-files-two-above").canonical();
    let repo = above.join("inner/repo");
    let other = SERVER.replace("\"x\"}", "\"y\"}");

    put(&repo, ".git/x", "");
    put(&above, ".mcp.json", SERVER);
    put(&above, "inner/.mcp.json", SERVER);

    let trusted = trust(&repo);

    for path in [".mcp.json", "inner/.mcp.json"] {
        put(&above, path, &other);
        assert!(!holds(&repo, &trusted), "{path}");
        put(&above, path, SERVER);
        assert!(holds(&repo, &trusted), "{path}");
    }
}

/// What was accepted in a worktree says nothing of the project, while a worktree may hold what the project does.
#[test]
fn a_file_that_differs_in_a_worktree_is_trusted_there_alone() {
    let (one, tree) = (
        project(&[(".claude/agents/x.md", MODE), (".claude/agents/y.md", MODE)]),
        project(&[
            (".claude/agents/x.md", GRANT),
            (".claude/agents/y.md", MODE),
        ]),
    );
    let trusted = trusted_of(&[
        (PROJECT.into(), look_now(&one)),
        ("t".into(), look_now(&tree)),
    ])
    .unwrap();

    // The same file is kept once.
    assert_eq!(
        trusted["t"].keys().collect::<Vec<_>>(),
        [".claude/agents/x.md"]
    );
    assert!(news_in(&tree, &trusted, "t").is_empty());
    assert_eq!(news(&tree, &trusted), [".claude/agents/x.md (changed)"]);
    // One made since.
    assert_eq!(
        news_in(&tree, &trusted, "u"),
        [".claude/agents/x.md (changed)"]
    );
    assert!(news_in(&one, &trusted, "t").is_empty());
}

#[test]
fn only_a_number_of_files_can_be_trusted() {
    let many: Vec<String> = (0..=MAX_TRUSTED)
        .map(|n| format!(".claude/commands/{n}.md"))
        .collect();
    let many: Vec<(&str, &str)> = many.iter().map(|path| (path.as_str(), GRANT)).collect();
    let is_trusted = |files| trusted_of(&[(PROJECT.into(), look_now(&project(files)))]).is_some();

    assert!(is_trusted(&many[1..]));
    assert!(!is_trusted(&many));
}

/// A rule that forbids something is no reason to ask about a project. Once it was trusted with it, the rule may not go.
#[test]
fn a_rule_that_forbids_something_may_not_be_taken_out() {
    const DENY: &str = r#"{"permissions":{"deny":["Read(.env)","Read(.key)"]}}"#;

    for path in [".claude/settings.json", ".claude/settings.local.json"] {
        let dir = project(&[(path, DENY)]);

        assert!(!asks(&dir) && look_now(&dir).places.is_empty(), "{path}");

        // Trusted before the project had it.
        assert!(holds(&dir, &trust(&project(&[]))), "{path}");

        let trusted = trust(&dir);

        assert!(holds(&dir, &trusted), "{path}");
        put(&dir, path, r#"{"permissions":{"deny":["Read(.env)"]}}"#);
        assert_eq!(news(&dir, &trusted), [format!("{path} (changed)")]);

        for text in ["", "{}"] {
            put(&dir, path, text);
            assert_eq!(news(&dir, &trusted), [format!("{path} (gone)")], "{text}");
        }

        fs::remove_file(dir.join(path)).unwrap();
        assert_eq!(news(&dir, &trusted), [format!("{path} (gone)")]);
    }
}

#[test]
fn a_worktree_lacks_only_the_settings_git_ignores() {
    let (one, tree) = (
        project(&[
            (".claude/settings.json", r#"{"hooks":{"PreToolUse":[1]}}"#),
            (
                ".claude/settings.local.json",
                r#"{"hooks":{"PreToolUse":[1]}}"#,
            ),
        ]),
        project(&[]),
    );
    let trusted = trust(&one);

    // Made since: nobody looked at what it holds.
    assert_eq!(
        news_in(&tree, &trusted, "t"),
        [".claude/settings.json (gone)"]
    );

    let trusted = trusted_of(&[
        (PROJECT.into(), look_now(&one)),
        ("t".into(), look_now(&tree)),
    ])
    .unwrap();

    assert!(news_in(&tree, &trusted, "t").is_empty());
    // A folder elsewhere is not the project's worktree.
    assert!(news_in(&tree, &trusted, "/elsewhere").is_empty() || cfg!(windows));
}

/// Nothing here runs a program, so the question before a start does not name it. It takes something of the person's away, or allows more.
#[test]
fn a_setting_that_loosens_something_counts_where_the_files_are_compared() {
    for (path, text) in [
        (".claude/settings.json", r#"{"disableAllHooks":true}"#),
        (".claude/settings.json", r#"{"cleanupPeriodDays":0}"#),
        (".claude/settings.json", r#"{"sandbox":{"enabled":false}}"#),
        (
            ".claude/settings.json",
            r#"{"permissions":{"allow":["Read"]}}"#,
        ),
        (
            ".claude/settings.json",
            r#"{"permissions":{"disableBypassPermissionsMode":"no"}}"#,
        ),
        (
            ".gemini/settings.json",
            r#"{"context":{"includeDirectories":["/"]}}"#,
        ),
        (
            ".claude/skills/x/SKILL.md",
            "---\nallowed-tools: Read\n---\n",
        ),
    ] {
        let dir = project(&[(path, text)]);

        assert!(super::super::found(&dir).is_empty(), "{text}");
        assert!(asks(&dir), "{text}");
    }

    for text in [
        r#"{"model":"opus","language":"de","outputStyle":"x","attribution":{"commit":""}}"#,
        r#"{"hooks":{},"env":{},"permissions":{"allow":[],"deny":null},"statusLine":null}"#,
        "",
    ] {
        assert!(
            !asks(&project(&[(".claude/settings.json", text)])),
            "{text}"
        );
    }
}

/// A plugin names its programs in files of any kind.
#[test]
fn every_file_of_a_skill_that_is_a_plugin_counts() {
    let dir = project(&[
        (".claude/skills/x/.claude-plugin/plugin.json", "{}"),
        (".claude/skills/x/hooks/deep/run.sh", "x"),
        (".claude/skills/y/run.sh", "x"),
    ]);
    let trusted = trust(&dir);

    assert_eq!(
        trusted[PROJECT].keys().collect::<Vec<_>>(),
        [
            ".claude/skills/x/.claude-plugin/plugin.json",
            ".claude/skills/x/hooks/deep/run.sh"
        ]
    );
    put(&dir, ".claude/skills/x/hooks/deep/run.sh", "y");
    assert!(!holds(&dir, &trusted));
}

/// The trust question gives up on such a folder at once. Here that would keep every key out of a repository with many skills.
#[test]
fn a_folder_with_thousands_of_files_is_looked_at_whole() {
    let many: Vec<String> = (0..1500)
        .map(|n| format!(".agents/skills/s{n}/a/b/c/d/x.md"))
        .collect();
    let many: Vec<(&str, &str)> = many.iter().map(|path| (path.as_str(), "x")).collect();
    let dir = project(&many);

    assert!(!asks(&dir));
    put(&dir, ".agents/skills/s1499/SKILL.md", GRANT);
    assert_eq!(trust(&dir)[PROJECT].len(), 1);
}

/// Names are the project's own, and go into a question the person reads.
#[test]
fn a_name_cannot_be_read_as_something_else() {
    let dir = project(&[(".claude/skills/a, b\u{202e}/SKILL.md", GRANT)]);
    let below = project(&[("a, b\u{202e}/.claude/skills/x/SKILL.md", GRANT)]);

    assert_eq!(
        look_now(&below).places,
        ["\"a, b\\u{202e}\"/.claude/skills"]
    );

    assert_eq!(
        news(&dir, &TrustedFiles::new()),
        ["\"a, b\\u{202e}\""].map(|name| format!(".claude/skills/{name}/SKILL.md (new)"))
    );
}
