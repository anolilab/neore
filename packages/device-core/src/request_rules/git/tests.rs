use super::*;
use crate::test_dir::TestDir;

/// A worktree with a repository folder beside it, and a home folder outside both.
struct World {
    dir: TestDir,
}

impl World {
    fn new(name: &str) -> World {
        let dir = TestDir::new(name).canonical();

        for folder in ["work/scripts", "repo/.git", "home"] {
            std::fs::create_dir_all(dir.path().join(folder)).unwrap();
        }

        World { dir }
    }

    fn at(&self, relative: &str) -> PathBuf {
        relative
            .split('/')
            .fold(self.dir.path().to_owned(), |path, name| path.join(name))
    }

    fn text(&self, relative: &str) -> String {
        crate::winpath::plain(&self.at(relative))
            .display()
            .to_string()
    }

    fn read(&self, config: &str, index: &str) -> Option<GitSettings> {
        GitSettings::read(
            &self.at("work"),
            &GitOutput {
                config,
                folders: &format!("{}\n{}\n", self.text("work"), self.text("repo/.git")),
                index,
            },
            &HomeFolders {
                home: self.at("home"),
                xdg_config: None,
            },
        )
    }

    /// One setting, in the repository's own file or in the person's.
    fn setting(&self, scope: &str, key: &str, value: Option<&str>) -> Option<GitSettings> {
        let file = match scope {
            "local" | "worktree" => self.text("repo/.git/config"),
            _ => self.text("home/.gitconfig"),
        };
        let value = value.map_or_else(String::new, |value| format!("\n{value}"));

        self.read(&format!("{scope}\0file:{file}\0{key}{value}\0"), "")
    }

    fn runs(&self, scope: &str, key: &str, value: &str) -> bool {
        self.setting(scope, key, Some(value)).unwrap().runs_programs
    }
}

/// The list here and the desktop's (`git-env.ts`) are held to one table.
#[test]
fn a_repository_may_hold_what_is_known_to_start_nothing_and_nothing_else() {
    #[derive(serde::Deserialize)]
    struct Table {
        settings: Vec<Row>,
    }

    #[derive(serde::Deserialize)]
    struct Row {
        key: String,
        rules: bool,
        value: String,
    }

    let table: Table =
        serde_json::from_str(include_str!("../../../tests/common/git_settings.json")).unwrap();
    let world = World::new("rules-git-repository");

    for Row { key, rules, value } in table.settings {
        for scope in ["local", "worktree"] {
            assert_eq!(!world.runs(scope, &key, &value), rules, "{key} = {value}");
        }
    }
}

#[test]
fn a_program_of_the_persons_counts_when_the_worktree_could_decide_what_it_does() {
    let world = World::new("rules-git-person");
    let outside = world.text("home/bin/x");

    for (key, value) in [
        ("credential.helper", "osxkeychain"),
        ("credential.helper", ""),
        ("credential.helper", "!gh auth git-credential"),
        ("core.pager", "delta"),
        ("core.editor", "~/bin/edit --wait"),
        ("filter.lfs.process", "git-lfs filter-process"),
        ("pager.diff", "true"),
        ("nobody.knows", "x"),
        ("gpg.program", outside.as_str()),
        ("protocol.ext.allow", "never"),
    ] {
        for scope in ["global", "system", "unknown"] {
            assert!(!world.runs(scope, key, value), "{key} = {value}");
        }
    }

    for (key, value) in [
        ("core.editor", "scripts/x"),
        ("filter.nbstripout.clean", "python3.12 -m nbstripout"),
        ("gc.recentobjectshook", "scripts/x"),
        ("lfs.extension.mine.clean", "scripts/x"),
        ("lfs.extension.mine.smudge", "npx x"),
        ("pager.log", "npx diff-so-fancy"),
        ("protocol.allow", "always"),
        ("protocol.ext.allow", "user"),
        // Of whoever it is: a hook runs whatever its command names.
        ("hook.lint.command", outside.as_str()),
        ("core.fsmonitor", outside.as_str()),
    ] {
        assert!(world.runs("global", key, value), "{key} = {value}");
    }
}

#[test]
fn a_file_counts_as_large_no_sooner_than_git_has_it() {
    let world = World::new("rules-git-large");
    let hides = |value: Option<&str>| {
        world
            .setting("global", "core.bigfilethreshold", value)
            .unwrap()
            .hides_changes
    };

    for value in ["512m", "536870912", "524288K", "1g"] {
        assert!(!hides(Some(value)), "{value}");
    }

    for value in [
        None,
        Some("1"),
        Some("511m"),
        Some("1t"),
        Some("-1"),
        Some(""),
    ] {
        assert!(hides(value), "{value:?}");
    }

    assert!(!GitSettings::default().hides_changes);
    assert!(
        GitSettings::default()
            .join(
                world
                    .setting("local", "core.bigfilethreshold", Some("1"))
                    .unwrap()
            )
            .hides_changes
    );
}

#[test]
fn the_files_git_knows_are_kept_where_it_takes_letters_alike() {
    let world = World::new("rules-git-letters");
    let index = "H 100644 0 0\tsrc/index.ts\0";
    let read = |scope: &str, value: &str| {
        let file = world.text("home/.gitconfig");

        world
            .read(
                &format!("{scope}\0file:{file}\0core.ignorecase{value}\0"),
                index,
            )
            .unwrap()
            .spelled
    };

    for value in ["", "\ntrue", "\n1", "\nwhatever"] {
        assert_eq!(
            read("global", value),
            Some(["src/index.ts".to_owned()].into())
        );
    }

    for value in ["\nfalse", "\n0", "\n"] {
        assert_eq!(read("system", value), None, "{value:?}");
    }
}

#[test]
fn new_files_are_unseen_where_git_is_told_not_to_show_them() {
    let world = World::new("rules-git-untracked");
    let shown = |value: Option<&str>| {
        world
            .setting("global", "status.showuntrackedfiles", value)
            .unwrap()
            .only_shown
    };

    for value in [None, Some("all"), Some("Normal"), Some("true")] {
        assert_eq!(shown(value), None, "{value:?}");
    }

    for value in ["no", "false", "0", "", "whatever"] {
        assert_eq!(shown(Some(value)), Some(HashSet::new()), "{value}");
    }

    let known = |paths: &[&str]| GitSettings {
        only_shown: Some(paths.iter().map(|path| (*path).to_owned()).collect()),
        ..GitSettings::default()
    };

    // What either reading did not show, or did not know, is not seen.
    assert_eq!(
        known(&["a", "b"]).join(known(&["b", "c"])).only_shown,
        known(&["b"]).only_shown
    );
    assert_eq!(
        GitSettings::default().join(known(&["a"])).only_shown,
        known(&["a"]).only_shown
    );
}

#[test]
fn a_file_the_repository_can_write_is_its_own_whatever_scope_git_names() {
    let world = World::new("rules-git-included");
    let read = |file: &str| {
        world
            .read(&format!("global\0file:{file}\0core.pager\nless\0"), "")
            .unwrap()
            .runs_programs
    };

    assert!(read(&world.text("work/scripts/gitconfig")));
    assert!(read(&world.text("repo/.git/more")));
    // As git names the repository's own file outside a worktree.
    assert!(read(".git/config"));
    assert!(!read(&world.text("home/.gitconfig")));

    // One that is not there yet can be made.
    for (path, runs) in [
        (world.text("work/later"), true),
        (world.text("home/later"), false),
        ("~/later".to_owned(), false),
        ("later".to_owned(), false),
        ("../work/later".to_owned(), true),
    ] {
        assert_eq!(world.runs("global", "include.path", &path), runs, "{path}");
        assert_eq!(
            world.runs("global", "includeif.gitdir:~/x/.path", &path),
            runs,
            "{path}"
        );
    }

    for path in ["~other/x", "%(prefix)/x", ":(optional)x", ""] {
        assert!(world
            .setting("global", "include.path", Some(path))
            .is_none());
    }
}

#[test]
fn the_folders_of_hooks_and_the_files_git_reads_beside_its_own_are_all_there_are() {
    let world = World::new("rules-git-folders");
    let config = [
        ("system", "core.hookspath", world.text("home/hooks")),
        ("local", "core.hookspath", ".husky/_".to_owned()),
        ("global", "core.hookspath", String::new()),
        ("global", "core.excludesfile", "~/ignore".to_owned()),
        (
            "local",
            "core.attributesfile",
            world.text("work/docs/attributes"),
        ),
    ]
    .map(|(scope, key, value)| {
        format!(
            "{scope}\0file:{}\0{key}\n{value}\0",
            world.text("home/.gitconfig")
        )
    })
    .concat();
    let read = world.read(&config, "").unwrap();

    assert!(!read.runs_programs);
    assert_eq!(
        read.hook_folders,
        [
            PathBuf::from(world.text("repo/.git")).join("hooks"),
            PathBuf::from(world.text("home/hooks")),
            world.at("work").join(".husky/_"),
        ]
    );
    assert_eq!(
        read.ignore_files,
        [
            PathBuf::from(world.text("repo/.git")).join("info/exclude"),
            world.at("home").join(".config/git/ignore"),
            world.at("home").join("ignore"),
        ]
    );

    assert_eq!(
        read.attribute_files,
        [
            PathBuf::from(world.text("repo/.git")).join("info/attributes"),
            world.at("home").join(".config/git/attributes"),
            PathBuf::from(world.text("work/docs/attributes")),
        ]
    );

    // From a folder nobody knows.
    for key in ["core.attributesfile", "core.excludesfile"] {
        assert!(world.setting("global", key, Some("x")).is_none(), "{key}");
    }
}

#[test]
fn an_entry_git_shows_no_change_of_is_found_by_its_mode_or_its_tag() {
    let world = World::new("rules-git-index");
    let entry = |tag: &str, mode: &str, path: &str| {
        format!("{tag} {mode} 0123456789012345678901234567890123456789 0\t{path}\0")
    };
    let index = [
        entry("H", "100644", "a b.txt"),
        entry("H", "160000", "vendor/lib"),
        entry("S", "100644", "sparse.txt"),
        entry("h", "100644", "assumed\tname.txt"),
    ]
    .concat();

    assert_eq!(
        world.read("", &index).unwrap().unshown,
        ["vendor/lib", "sparse.txt", "assumed\tname.txt"]
    );

    for wrong in [
        "H 100644 0 0\ta",
        "H 100644 0\ta\0",
        "100644 0 0\ta\0",
        "H 100644 0 0 a\0",
        "H 100644 0 0\t\u{fffd}\0",
        "\0",
    ] {
        assert!(world.read("", wrong).is_none(), "{wrong:?}");
    }
}

#[test]
fn what_git_said_of_another_folder_or_not_whole_is_no_answer() {
    let world = World::new("rules-git-other");
    let home = HomeFolders {
        home: world.at("home"),
        xdg_config: Some(world.at("home/xdg")),
    };
    let read = |config: &str, folders: &str| {
        GitSettings::read(
            &world.at("work"),
            &GitOutput {
                config,
                folders,
                index: "",
            },
            &home,
        )
    };
    let (work, common) = (world.text("work"), world.text("repo/.git"));
    let folders = format!("{work}\n{common}\n");

    assert!(read("", &folders)
        .unwrap()
        .ignore_files
        .contains(&world.at("home/xdg").join("git/ignore")));

    for folders in [
        String::new(),
        format!("{work}\n"),
        format!("{work}\n.git\n"),
        format!("{}\n{common}\n", world.text("home")),
        format!("{}\n{common}\n", world.text("gone")),
        format!("{work}\n{common}\nmore\n"),
    ] {
        assert!(read("", &folders).is_none(), "{folders:?}");
    }

    for config in [
        "local\0file:/x\0a.b\nc",
        "local\0file:/x\0",
        "command\0command line:\0a.b\nc\0",
        "nowhere\0file:/x\0a.b\nc\0",
        "local\0blob:x\0a.b\nc\0",
    ] {
        assert!(read(config, &folders).is_none(), "{config:?}");
    }
}

#[test]
fn a_second_reading_adds_and_takes_nothing_back() {
    let world = World::new("rules-git-join");
    let before = world
        .setting("local", "core.hookspath", Some("hooks"))
        .unwrap();
    let programs = world.setting("local", "core.pager", Some("x")).unwrap();
    let now = world.read("", "S 100644 0 0\ta.txt\0").unwrap();
    let joined = programs.join(before).join(now);

    assert!(joined.runs_programs);
    assert!(joined
        .hook_folders
        .contains(&world.at("work").join("hooks")));
    assert_eq!(joined.hook_folders.len(), 2);
    assert_eq!(joined.unshown, ["a.txt"]);
}
