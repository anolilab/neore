use super::*;
use crate::test_dir::TestDir;

fn put(dir: &TestDir, name: &str, text: &str) {
    let path = dir.path().join(name);

    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// The targets in `work` of the folder, by their place there, sorted.
fn found(dir: &TestDir, git: &GitSettings, limits: Limits) -> Option<Vec<String>> {
    let root = dir.path().join("work");
    let mut targets: Vec<String> = find(&root, git, limits)?
        .iter()
        .filter_map(|target| target.strip_prefix(&root).ok())
        .map(|target| target.to_string_lossy().replace('\\', "/"))
        .collect();

    targets.sort();
    targets.dedup();
    Some(targets)
}

fn imported(dir: &TestDir) -> Option<Vec<String>> {
    found(dir, &GitSettings::default(), LIMITS)
}

#[test]
fn the_paths_of_a_text_are_found_in_each_way_they_can_be_meant() {
    let mut found: Vec<String> = imports(
        "See @docs/a.md, (@b.md) and `@c.md`.\n@Design\\ Docs/d.md#part\nwrite to me@example.com @\\server @",
    )
    .into_iter()
    .collect();

    found.sort();
    assert_eq!(
        found,
        [
            "Design Docs/d.md",
            "Design Docs/d.md#part",
            "b.md",
            "b.md)",
            "c.md",
            "c.md`.",
            "docs/a.md",
            "docs/a.md,",
        ]
    );
}

#[test]
fn what_the_instructions_bring_in_is_followed() {
    let dir = TestDir::new("rules-targets-imports").canonical();

    put(
        &dir,
        "work/CLAUDE.md",
        "@docs/one.md and @src and @docs/later.md",
    );
    put(
        &dir,
        "work/docs/one.md",
        "@two.md @../notes/three.md @/nowhere/x.md",
    );
    put(&dir, "work/docs/two.md", "@one.md");
    put(&dir, "work/notes/three.md", "plain");
    put(&dir, "work/notes/other.md", "@../src/a.txt");
    put(&dir, "work/src/a.txt", "");
    // A rule of a folder, and one that comes back from outside.
    put(&dir, "work/pkg/agents.md", "@guide.txt");
    put(&dir, "work/pkg/guide.txt", "");
    put(&dir, "work/.claude/rules/r.md", "@../../../shared.md");
    put(&dir, "shared.md", "@work/src/b.txt");
    put(&dir, "work/src/b.txt", "");

    assert_eq!(
        imported(&dir).unwrap(),
        [
            "docs/later.md",
            "docs/one.md",
            "docs/two.md",
            "notes/three.md",
            "pkg/guide.txt",
            "src/b.txt",
        ]
    );
}

#[test]
fn an_import_is_followed_as_far_as_an_agent_goes() {
    let dir = TestDir::new("rules-targets-hops").canonical();

    put(&dir, "work/AGENTS.md", "@1.txt");

    for hop in 1..=7 {
        put(
            &dir,
            &format!("work/{hop}.txt"),
            &format!("@{}.txt", hop + 1),
        );
    }

    assert_eq!(
        imported(&dir).unwrap(),
        ["1.txt", "2.txt", "3.txt", "4.txt", "5.txt"]
    );
}

#[test]
fn past_a_bound_nothing_is_known() {
    let dir = TestDir::new("rules-targets-bounds").canonical();
    let git = GitSettings::default();

    put(&dir, "work/AGENTS.md", "@a.txt");
    put(&dir, "work/a.txt", "@b.txt");

    let enough = Limits {
        entries: 2,
        imports: 2,
        texts: 2,
    };

    assert_eq!(found(&dir, &git, enough).unwrap(), ["a.txt", "b.txt"]);

    for short in [
        Limits {
            entries: 1,
            ..enough
        },
        Limits {
            imports: 1,
            ..enough
        },
        Limits { texts: 1, ..enough },
    ] {
        assert_eq!(found(&dir, &git, short), None, "{short:?}");
    }

    // Too long to be read whole.
    put(&dir, "work/CLAUDE.md", &"x".repeat(300 * 1024));
    assert_eq!(imported(&dir), None);
}

#[cfg(unix)]
#[test]
fn an_import_of_a_linked_text_starts_from_either_folder() {
    use std::os::unix::fs::symlink;

    let dir = TestDir::new("rules-targets-linked").canonical();

    put(&dir, "work/docs/ai/guide.md", "@near.txt");
    put(&dir, "work/docs/ai/near.txt", "");
    put(&dir, "work/near.txt", "");
    symlink("docs/ai/guide.md", dir.path().join("work/CLAUDE.md")).unwrap();

    assert_eq!(
        imported(&dir).unwrap(),
        ["docs/ai/guide.md", "docs/ai/near.txt", "near.txt"]
    );

    // One that is brought in is a link itself.
    put(&dir, "work/AGENTS.md", "@notes/linked.txt");
    put(&dir, "work/texts/real.txt", "@beside.txt");
    fs::create_dir(dir.path().join("work/notes")).unwrap();
    symlink(
        "../texts/real.txt",
        dir.path().join("work/notes/linked.txt"),
    )
    .unwrap();

    let found = imported(&dir).unwrap();

    for target in ["texts/real.txt", "texts/beside.txt", "notes/beside.txt"] {
        assert!(found.iter().any(|one| one == target), "{target}: {found:?}");
    }
}

#[cfg(unix)]
#[test]
fn a_linked_folder_of_instructions_is_looked_through() {
    use std::os::unix::fs::symlink;

    let dir = TestDir::new("rules-targets-folder").canonical();

    put(&dir, "work/docs/rules/deep/a.md", "@../../style.txt");
    put(&dir, "work/docs/style.txt", "");
    put(&dir, "work/shared/b.txt", "");
    fs::create_dir(dir.path().join("work/.claude")).unwrap();
    symlink("../docs/rules", dir.path().join("work/.claude/rules")).unwrap();
    symlink(
        "../../shared/b.txt",
        dir.path().join("work/docs/rules/b.md"),
    )
    .unwrap();
    // A circle ends.
    symlink("..", dir.path().join("work/docs/rules/up")).unwrap();

    assert_eq!(
        imported(&dir).unwrap(),
        ["docs", "docs/rules", "docs/style.txt", "shared/b.txt"]
    );
}

#[cfg(unix)]
#[test]
fn what_a_hook_is_a_link_to_is_found_wherever_the_folder_is() {
    use std::os::unix::fs::symlink;

    let dir = TestDir::new("rules-targets-hooks").canonical();
    let git = GitSettings {
        hook_folders: ["work/githooks", "repo/hooks", "not-there"]
            .map(|folder| dir.path().join(folder))
            .to_vec(),
        ..GitSettings::default()
    };

    put(&dir, "work/tools/pre-commit", "");
    put(&dir, "work/tools/pre-push", "");
    put(&dir, "work/tools/other", "");
    put(&dir, "work/githooks/README", "");
    put(&dir, "repo/hooks/helpers/README", "");
    symlink(
        "../tools/pre-commit",
        dir.path().join("work/githooks/pre-commit"),
    )
    .unwrap();
    symlink(
        dir.path().join("work/tools/pre-push"),
        dir.path().join("repo/hooks/helpers/pre-push"),
    )
    .unwrap();

    assert_eq!(imported(&dir).unwrap(), Vec::<String>::new());
    assert_eq!(
        found(&dir, &git, LIMITS).unwrap(),
        ["tools/pre-commit", "tools/pre-push"]
    );

    symlink("gone", dir.path().join("repo/hooks/post-merge")).unwrap();
    assert_eq!(found(&dir, &git, LIMITS), None);
}
