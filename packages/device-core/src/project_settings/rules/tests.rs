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
            format!("Read(/{}/.key)", from_the_top(&root)),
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
            format!("Read(/{}/x)", from_the_top(&text_of(&main).unwrap())),
            format!("Read(/{}/x)", from_the_top(&text_of(&at).unwrap()))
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

#[test]
fn a_windows_path_is_written_as_the_rules_have_it() {
    assert_eq!(from_the_top("C:\\work\\x"), "/c/work/x");
    assert_eq!(from_the_top("/work/x"), "/work/x");
}
