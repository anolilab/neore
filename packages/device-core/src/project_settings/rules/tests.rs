use super::super::tests::{project, put};
use super::*;

const FORBIDS: &str = r#"{"permissions":{"allow":["Bash"],"ask":["Bash(ls:*)"],"deny":["Read(./.env)","Read(/.key)","Bash(/bin/x)","Read(//etc/x)"]}}"#;

#[test]
fn what_a_project_forbids_goes_with_the_agent_and_nothing_it_allows() {
    let dir = project(&[(".git/x", ""), (".claude/settings.json", FORBIDS)]);
    let root = text_of(&dir).unwrap();
    let alone = alone(&dir, &[]).unwrap();

    assert_eq!(alone.ask, ["Bash(ls:*)"]);
    assert_eq!(
        alone.deny,
        [
            "Read(./.env)".to_owned(),
            format!("Read(/{}/.key)", top(&root)),
            "Bash(/bin/x)".into(),
            "Read(//etc/x)".into()
        ]
    );
    assert_eq!(alone.folders, [root]);
}

#[test]
fn every_folder_up_to_the_root_and_the_main_one_are_named_with_their_rules() {
    let (dir, main) = (project(&[(".git/x", "")]), project(&[]));

    put(&dir, "a/b/x", "");
    put(
        &dir,
        ".claude/settings.json",
        r#"{"permissions":{"deny":["A"]}}"#,
    );
    put(
        &main,
        ".claude/settings.local.json",
        r#"{"permissions":{"deny":["Read(/x)"]}}"#,
    );

    let at = dir.join("a/b");
    let alone = alone(&at, &[main.to_path_buf()]).unwrap();

    assert_eq!(
        alone.folders,
        [&at, &dir.join("a"), &dir.to_path_buf(), &main.to_path_buf()]
            .map(|at| text_of(at).unwrap())
    );
    assert_eq!(
        alone.deny,
        [
            "A".to_owned(),
            format!("Read(/{}/x)", top(&text_of(&main).unwrap())),
            format!("Read(/{}/x)", top(&text_of(&at).unwrap()))
        ]
    );

    // Without a repository no folder above is part of the project.
    let single = project(&[("a/x", "")]);

    fs::remove_dir_all(single.join(".git")).unwrap();

    assert_eq!(
        super::alone(&single.join("a"), &[]).unwrap().folders.len(),
        1
    );
}

#[test]
fn settings_that_cannot_be_read_leave_what_they_forbid_unknown() {
    for text in [
        "{",
        "[]",
        r#"{"permissions":{"deny":"x"}}"#,
        r#"{"permissions":{"deny":[1]}}"#,
    ] {
        assert_eq!(
            alone(&project(&[(".claude/settings.json", text)]), &[]),
            None,
            "{text}"
        );
    }

    for text in ["", "{}", r#"{"permissions":{}}"#] {
        assert!(
            alone(&project(&[(".claude/settings.json", text)]), &[]).is_some(),
            "{text}"
        );
    }
}

/// Each name was measured: the rule for a file in such a folder holds.
#[test]
fn a_folder_with_signs_in_its_name_is_written_as_the_rules_read_it() {
    for (name, written) in [
        ("app [x]", "app \\[x\\]"),
        ("[[...slug]]", "\\[\\[...slug\\]\\]"),
        ("[!a-z]", "\\[!a-z\\]"),
        ("(app)", "(app)"),
        ("{a,b}", "{a,b}"),
        ("a*b", "a*b"),
        ("a?b", "a?b"),
        ("#a", "#a"),
        ("!a", "!a"),
        (" a b ", " a b "),
        ("$a+^", "$a+^"),
    ] {
        assert_eq!(
            from_the_top(&format!("/work/{name}"), false),
            Some(format!("/work/{written}")),
            "{name}"
        );
    }

    // A file of the project's own can be named by any pattern.
    let dir = project(&[]);

    put(
        &dir,
        "app [x]/.claude/settings.json",
        r#"{"permissions":{"deny":["Read(/[a-z].env)"]}}"#,
    );

    let at = dir.join("app [x]");
    let is_written = alone(&at, &[]).map(|alone| alone.deny);

    assert_eq!(
        is_written,
        (!cfg!(windows)).then(|| vec![format!(
            "Read(/{}/app \\[x\\]/[a-z].env)",
            top(&text_of(&dir).unwrap())
        )])
    );
}

/// The project then counts with its settings, and is compared.
#[test]
fn a_folder_that_no_rule_can_name_leaves_what_the_project_forbids_unsaid() {
    assert_eq!(from_the_top("/work/a\\b", false), None);
    assert_eq!(from_the_top("C:\\work\\[x]", true), None);

    #[cfg(unix)]
    {
        let dir = project(&[]);

        put(
            &dir,
            "a\\b/.claude/settings.json",
            r#"{"permissions":{"deny":["Read(./.env)"]}}"#,
        );
        // No path of the folder is needed for it.
        assert!(alone(&dir.join("a\\b"), &[]).is_some());
        put(
            &dir,
            "a\\b/.claude/settings.json",
            r#"{"permissions":{"deny":["Read(/.env)"]}}"#,
        );
        assert_eq!(alone(&dir.join("a\\b"), &[]), None);
    }
}

#[test]
fn a_windows_path_is_written_as_the_rules_have_it() {
    assert_eq!(from_the_top("C:\\work\\x", true), Some("/c/work/x".into()));
}

fn top(path: &str) -> String {
    from_the_top(path, cfg!(windows)).unwrap()
}
