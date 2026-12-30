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

#[test]
fn a_repository_may_hold_what_is_known_to_start_nothing_and_nothing_else() {
    let world = World::new("rules-git-repository");

    for (key, value) in [
        ("core.repositoryformatversion", "0"),
        ("core.fsmonitor", "false"),
        ("core.fsmonitor", ""),
        ("remote.origin.url", "https://example.com/a.git"),
        ("branch.feature/a.b.merge", "refs/heads/feature/a.b"),
        ("extensions.worktreeconfig", "true"),
        ("user.name", "A B"),
        ("alias.x", "!rm -rf ."),
        ("lfs.https://example.com/a.git/info/lfs.access", "basic"),
        ("filter.lfs.clean", "git-lfs clean -- %f"),
        ("filter.lfs.required", "true"),
        ("credential.https://example.com.username", "a"),
    ] {
        assert!(!world.runs("local", key, value), "{key}");
    }

    for (key, value) in [
        ("core.fsmonitor", ".git/hooks/watch"),
        ("core.sshcommand", "ssh -v"),
        ("core.pager", "less"),
        ("core.somethingnew", "x"),
        ("credential.helper", "store"),
        ("diff.external", "x"),
        ("diff.word.textconv", "x"),
        ("filter.lfs.clean", "git-lfs clean -- %f; x"),
        ("filter.mine.clean", "x"),
        ("gpg.ssh.program", "x"),
        ("hook.lint.command", "x"),
        ("merge.mine.driver", "x"),
        ("nobody.knows", "x"),
        ("submodule.a.update", "!x"),
        ("trailer.sign.cmd", "x"),
    ] {
        assert!(world.runs("local", key, value), "{key}");
        assert!(world.runs("worktree", key, value), "{key}");
    }
}

#[test]
fn a_program_of_the_persons_counts_only_when_the_worktree_could_hold_it() {
    let world = World::new("rules-git-person");
    let inside = world.text("work/scripts/x");
    let outside = world.text("home/bin/x");

    for (key, value) in [
        ("credential.helper", "osxkeychain"),
        ("credential.helper", "cache --timeout=3600"),
        ("credential.helper", "!gh auth git-credential"),
        ("core.pager", "delta"),
        ("core.pager", "diff-so-fancy | less --tabs=4 -RFX"),
        ("core.editor", "code --wait"),
        ("core.editor", "~/bin/edit --wait"),
        ("filter.lfs.process", "git-lfs filter-process"),
        ("pager.diff", "true"),
        ("nobody.knows", "x"),
        ("gpg.program", outside.as_str()),
        ("core.editor", &format!("\"{outside}\" --wait")),
    ] {
        for scope in ["global", "system", "unknown"] {
            assert!(!world.runs(scope, key, value), "{key} = {value}");
        }
    }

    for (key, value) in [
        ("core.editor", "./scripts/x"),
        ("core.editor", "scripts/x"),
        ("core.pager", "x.sh"),
        ("credential.helper", "!sh x"),
        ("credential.helper", "!node -r x y"),
        ("diff.word.textconv", "$PWD/x"),
        ("gpg.program", inside.as_str()),
        ("merge.mine.driver", "x; y"),
        ("filter.mine.clean", "x 'y"),
        // Of whoever it is: a hook runs whatever its command names.
        ("hook.lint.command", outside.as_str()),
        ("core.fsmonitor", outside.as_str()),
    ] {
        assert!(world.runs("global", key, value), "{key} = {value}");
    }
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
fn the_folders_of_hooks_and_the_ignore_files_are_all_there_are() {
    let world = World::new("rules-git-folders");
    let config = [
        ("system", "core.hookspath", world.text("home/hooks")),
        ("local", "core.hookspath", ".husky/_".to_owned()),
        ("global", "core.hookspath", String::new()),
        ("global", "core.excludesfile", "~/ignore".to_owned()),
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

    // From a folder nobody knows.
    assert!(world
        .setting("global", "core.excludesfile", Some("ignore"))
        .is_none());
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
