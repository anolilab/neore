use super::*;
use crate::agent_policy::AgentPolicy;
use crate::test_dir::TestDir;

fn worktree(name: &str) -> TestDir {
    let dir = TestDir::new(name).canonical();

    fs::create_dir_all(dir.path().join("work/src")).unwrap();
    fs::write(dir.path().join("work/src/a.txt"), "one\n").unwrap();
    fs::write(dir.path().join("outside.txt"), "out\n").unwrap();

    dir
}

fn root_of(dir: &TestDir) -> PathBuf {
    dir.path().join("work")
}

fn place(dir: &TestDir) -> Place {
    Place::new(root_of(dir), GitSettings::default())
}

/// A path below the root as an agent writes it: absolute, with the system's own separator.
fn below(dir: &TestDir, relative: &str) -> String {
    let root = winpath::plain(&root_of(dir)).display().to_string();

    if cfg!(windows) {
        format!("{root}\\{}", relative.replace('/', "\\"))
    } else {
        format!("{root}/{relative}")
    }
}

#[test]
fn an_ordinary_file_of_the_worktree_is_named_by_its_place() {
    let dir = worktree("rules-place-ordinary");

    for relative in [
        "src/a.txt",
        "new.txt",
        "src/new/deep/er.txt",
        "src/[slug]/page.tsx",
        "a b.txt",
        "caf\u{e9}.txt",
        "~notes.txt",
    ] {
        assert_eq!(
            place(&dir).judge(&below(&dir, relative), false).as_deref(),
            Ok(relative)
        );
        assert_eq!(place(&dir).judge(relative, true).as_deref(), Ok(relative));
    }
}

/// Every one is judged by its text, so the answers are the same on every system.
#[test]
fn a_path_that_can_be_read_in_two_ways_is_refused() {
    let dir = worktree("rules-place-spelling");

    for (relative, why) in [
        // Steps and empty names.
        ("../outside.txt", Why::Spelling),
        ("src/../../outside.txt", Why::Spelling),
        ("src/../.git/config", Why::Spelling),
        ("./src/a.txt", Why::Spelling),
        ("src//a.txt", Why::Spelling),
        ("src/a.txt/", Why::Spelling),
        // A blank an agent trims, or Windows drops.
        ("src/a.txt ", Why::Spelling),
        ("src/a.txt\n", Why::Spelling),
        (".git /config", Why::Spelling),
        ("src/ a.txt", Why::Spelling),
        ("src/a.txt.", Why::Spelling),
        ("AGENTS.md.", Why::Spelling),
        // Streams and devices.
        ("src/a.txt:hidden", Why::Spelling),
        ("src/a.txt::$DATA", Why::Spelling),
        ("AGENTS.md::$DATA", Why::Spelling),
        (".git::$INDEX_ALLOCATION/config", Why::Spelling),
        ("CON", Why::Spelling),
        ("src/nul.txt", Why::Spelling),
        ("src/COM1", Why::Spelling),
        // Short names.
        ("GIT~1/config", Why::Spelling),
        ("src/AGENTS~1.MD", Why::Spelling),
        ("src/a.txt\0", Why::HiddenText),
        // Text nobody sees.
        (".g\u{200c}it/config", Why::HiddenText),
        ("src/\u{202e}txt.a", Why::HiddenText),
        ("AGENTS\u{feff}.md", Why::HiddenText),
        ("src/a\u{a0}b.txt", Why::HiddenText),
    ] {
        for (path, from_root) in [(below(&dir, relative), false), (relative.to_owned(), true)] {
            assert_eq!(place(&dir).judge(&path, from_root), Err(why), "{path:?}");
        }
    }

    // A blank before a relative path: an agent that trims it writes `.git/config`.
    assert_eq!(place(&dir).judge(" .git/config", true), Err(Why::Spelling));
}

#[test]
fn a_path_outside_the_worktree_is_refused() {
    let dir = worktree("rules-place-outside");
    let root = winpath::plain(&root_of(&dir)).display().to_string();

    for path in [
        winpath::plain(&dir.path().join("outside.txt"))
            .display()
            .to_string(),
        format!("{root}-other/a.txt"),
        root.clone(),
        "~/a.txt".to_owned(),
        "src/a.txt".to_owned(),
        String::new(),
    ] {
        assert_eq!(place(&dir).judge(&path, false), Err(Why::Outside), "{path}");
    }

    for path in [
        r"\\?\UNC\server\share\a.txt",
        r"\\server\share\a.txt",
        r"\\.\PhysicalDrive0",
        r"\\?\GLOBALROOT\Device\a",
        "//server/share/a.txt",
        "C:a.txt",
    ] {
        assert_eq!(place(&dir).judge(path, true), Err(Why::Spelling), "{path}");
    }

    // Absolute on one system, and nothing the worktree holds on any.
    for path in [
        r"C:\Windows\a.txt",
        r"\\?\C:\Windows\a.txt",
        "/etc/hosts",
        r"\a.txt",
    ] {
        assert!(place(&dir).judge(path, true).is_err(), "{path}");
        assert!(place(&dir).judge(path, false).is_err(), "{path}");
    }
}

#[test]
fn a_file_that_acts_by_itself_is_refused_in_any_letter_case() {
    let dir = worktree("rules-place-kept");

    for relative in [
        ".git/hooks/pre-commit",
        ".GIT/config",
        ".VSCode/tasks.json",
        "src/Agents.MD",
        ".hu\u{17f}ky/pre-commit",
        "pnpm-wor\u{212a}space.yaml",
    ] {
        assert_eq!(
            place(&dir).judge(&below(&dir, relative), false),
            Err(Why::KeptOut),
            "{relative}"
        );
    }
}

#[test]
fn the_folder_git_takes_its_hooks_from_is_kept_out() {
    let dir = worktree("rules-place-hooks");
    let judge = |hooks: PathBuf, relative: &str| {
        let git = GitSettings {
            hook_folders: vec![hooks],
            ..GitSettings::default()
        };

        Place::new(root_of(&dir), git).judge(&below(&dir, relative), false)
    };

    // The folder may not be there yet.
    let hooks = root_of(&dir).join("tools/hooks");

    assert_eq!(
        judge(hooks.clone(), "tools/hooks/pre-push"),
        Err(Why::KeptOut)
    );
    assert_eq!(judge(hooks.clone(), "tools/hooks"), Err(Why::KeptOut));
    assert_eq!(
        judge(hooks.clone(), "Tools/HOOKS/pre-push"),
        Err(Why::KeptOut)
    );
    assert!(judge(hooks.clone(), "tools/hooks-of-react/use.ts").is_ok());
    assert!(judge(hooks, "src/a.txt").is_ok());

    // One that holds the whole worktree, and one that is elsewhere.
    assert_eq!(judge(root_of(&dir), "src/a.txt"), Err(Why::KeptOut));
    assert!(judge(dir.path().join("elsewhere"), "src/a.txt").is_ok());

    // One that cannot be compared: its name has two forms, it steps up, or it starts nowhere. Nothing is allowed.
    for hooks in [
        root_of(&dir).join("cr\u{e9}ation"),
        // As text: `join` resolves the step on a verbatim path.
        PathBuf::from(below(&dir, "tools/../run")),
        PathBuf::from("run"),
    ] {
        assert_eq!(
            judge(hooks.clone(), "src/a.txt"),
            Err(Why::KeptOut),
            "{hooks:?}"
        );
    }
}

#[test]
fn a_folder_and_a_file_used_as_a_folder_are_refused() {
    let dir = worktree("rules-place-folder");

    assert_eq!(
        place(&dir).judge(&below(&dir, "src"), false),
        Err(Why::NotAFile)
    );
    assert!(place(&dir)
        .judge(&below(&dir, "src/a.txt/b.txt"), false)
        .is_err());
}

#[test]
fn a_file_with_a_second_name_is_refused() {
    let dir = worktree("rules-place-names");
    let root = root_of(&dir);

    fs::create_dir(root.join(".git")).unwrap();
    fs::write(root.join(".git/config"), "").unwrap();
    fs::hard_link(root.join(".git/config"), root.join("src/plain.txt")).unwrap();

    assert_eq!(
        place(&dir).judge(&below(&dir, "src/plain.txt"), false),
        Err(Why::OtherNames)
    );
}

/// Where a volume finds a file under another letter case or another form of an accent, only the spelling on the disk counts.
#[test]
fn a_file_found_under_another_spelling_is_refused() {
    let dir = worktree("rules-place-case");
    let root = root_of(&dir);

    fs::write(root.join("src/caf\u{e9}.txt"), "").unwrap();

    for (written, other) in [
        ("src/a.txt", "SRC/A.txt"),
        ("src/caf\u{e9}.txt", "src/cafe\u{301}.txt"),
    ] {
        assert!(place(&dir).judge(&below(&dir, written), false).is_ok());

        // On a volume that tells them apart it is a new file.
        let expected = if root.join(other).exists() {
            Err(Why::Spelling)
        } else {
            Ok(other.to_owned())
        };

        assert_eq!(place(&dir).judge(&below(&dir, other), false), expected);
    }
}

#[cfg(unix)]
#[test]
fn a_link_anywhere_on_the_way_is_refused() {
    use std::os::unix::fs::symlink;

    let dir = worktree("rules-place-links");
    let root = root_of(&dir);

    symlink(dir.path(), root.join("up")).unwrap();
    symlink("src", root.join("alias")).unwrap();
    symlink(dir.path().join("outside.txt"), root.join("file")).unwrap();
    symlink(dir.path().join("nowhere"), root.join("dangling")).unwrap();

    for relative in [
        "up/outside.txt",
        "up/new.txt",
        "alias/a.txt",
        "file",
        "dangling",
    ] {
        assert_eq!(
            place(&dir).judge(&below(&dir, relative), false),
            Err(Why::Link),
            "{relative}"
        );
    }

    // The worktree itself reached through a link, or replaced by one.
    symlink(&root, dir.path().join("work-link")).unwrap();

    let through = dir.path().join("work-link");
    let path = through.join("src/a.txt").display().to_string();

    assert_eq!(
        Place::new(through, GitSettings::default()).judge(&path, false),
        Err(Why::Outside)
    );
}

#[cfg(unix)]
#[test]
fn a_pipe_is_refused_and_not_opened() {
    let dir = worktree("rules-place-pipe");
    let name = std::ffi::CString::new(below(&dir, "pipe")).unwrap();

    // SAFETY: a NUL-terminated path.
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    assert_eq!(
        place(&dir).judge(&below(&dir, "pipe"), false),
        Err(Why::NotAFile)
    );
}

#[cfg(windows)]
#[test]
fn a_windows_path_is_read_in_each_form_of_the_same_file() {
    let dir = worktree("rules-place-windows");
    let plain = below(&dir, "src/a.txt");
    let verbatim = root_of(&dir).join("src\\a.txt").display().to_string();
    let lower_drive = format!("{}{}", plain[..1].to_lowercase(), &plain[1..]);

    assert!(verbatim.starts_with(r"\\?\"), "{verbatim}");

    for path in [
        plain.clone(),
        plain.replace('\\', "/"),
        verbatim,
        lower_drive,
    ] {
        assert_eq!(place(&dir).judge(&path, false).as_deref(), Ok("src/a.txt"));
    }
}

#[cfg(windows)]
#[test]
fn a_junction_on_the_way_is_refused() {
    let dir = worktree("rules-place-junction");
    let link = winpath::plain(&root_of(&dir).join("up"));
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(winpath::plain(dir.path()))
        .output()
        .unwrap();

    assert!(made.status.success(), "{made:?}");
    assert_eq!(
        place(&dir).judge(&below(&dir, "up/outside.txt"), false),
        Err(Why::Link)
    );
    fs::remove_dir(link).unwrap();
}

/// A short name is refused by its text, whether or not the volume makes them.
#[cfg(windows)]
#[test]
fn a_short_name_of_a_kept_file_is_refused() {
    let dir = worktree("rules-place-short");

    fs::write(root_of(&dir).join("pnpm-workspace.yaml"), "").unwrap();

    assert_eq!(
        place(&dir).judge(&below(&dir, "PNPM-W~1.YAM"), false),
        Err(Why::Spelling)
    );
}

#[test]
fn a_program_git_runs_by_itself_makes_every_change_wait() {
    let dir = worktree("rules-place-programs");
    let git = GitSettings {
        runs_programs: true,
        ..GitSettings::default()
    };

    assert_eq!(
        Place::new(root_of(&dir), git).judge(&below(&dir, "src/a.txt"), false),
        Err(Why::GitPrograms)
    );
}

#[test]
fn a_repository_inside_the_worktree_is_not_looked_into() {
    let dir = worktree("rules-place-nested");
    let nested = root_of(&dir).join("libs/other");

    fs::create_dir_all(nested.join("src")).unwrap();
    // A submodule has a file here and a clone a folder.
    fs::write(nested.join(".git"), "gitdir: /elsewhere").unwrap();

    assert_eq!(
        place(&dir).judge(&below(&dir, "libs/other/src/a.txt"), false),
        Err(Why::Unseen)
    );
    assert!(place(&dir).judge(&below(&dir, "libs/a.txt"), false).is_ok());
}

#[cfg(unix)]
#[test]
fn a_hook_folder_reached_through_a_link_is_known_before_it_is_there() {
    use std::os::unix::fs::symlink;

    let dir = worktree("rules-place-hook-links");
    let root = root_of(&dir);
    let judge = |hooks: PathBuf| {
        let git = GitSettings {
            hook_folders: vec![hooks],
            ..GitSettings::default()
        };

        Place::new(root.clone(), git).judge(&below(&dir, "tools/hooks/pre-push"), false)
    };

    fs::create_dir(root.join("tools")).unwrap();
    symlink(root.join("tools"), dir.path().join("shared")).unwrap();
    symlink(dir.path().join("nowhere"), dir.path().join("gone")).unwrap();

    assert_eq!(judge(dir.path().join("shared/hooks")), Err(Why::KeptOut));
    // Nobody can say where these are.
    assert_eq!(judge(dir.path().join("gone/hooks")), Err(Why::KeptOut));
    assert_eq!(
        judge(dir.path().join("outside.txt/hooks")),
        Err(Why::KeptOut)
    );
    assert!(judge(dir.path().join("other/hooks")).is_ok());
}

#[cfg(unix)]
#[test]
fn a_file_a_kept_out_link_leads_to_is_kept_out_too() {
    use std::os::unix::fs::symlink;

    let dir = worktree("rules-place-kept-links");
    let root = root_of(&dir);
    let judge = |relative: &str| place(&dir).judge(&below(&dir, relative), false);

    fs::create_dir_all(root.join("docs/ai/skills/deep")).unwrap();
    fs::create_dir_all(root.join("node_modules")).unwrap();
    fs::create_dir_all(root.join(".claude")).unwrap();
    fs::write(root.join("docs/ai/guide.md"), "").unwrap();
    fs::write(root.join("docs/ai/other.md"), "").unwrap();

    assert!(judge("docs/ai/guide.md").is_ok());

    symlink("docs/ai/guide.md", root.join("CLAUDE.md")).unwrap();
    symlink("../docs/ai/skills", root.join(".claude/skills")).unwrap();
    // A package manager's link to a package of the project, and one with an ordinary name.
    symlink("../src", root.join("node_modules/ours")).unwrap();
    symlink("src", root.join("alias")).unwrap();

    assert_eq!(judge("docs/ai/guide.md"), Err(Why::KeptOut));
    assert_eq!(judge("docs/ai/skills/deep/new.md"), Err(Why::KeptOut));
    assert!(judge("docs/ai/other.md").is_ok());
    assert!(judge("src/a.txt").is_ok());

    // One that leads nowhere yet would come alive with the file.
    symlink("docs/later.md", root.join("AGENTS.md")).unwrap();
    assert_eq!(judge("docs/later.md"), Err(Why::Unreadable));
    assert_eq!(judge("src/a.txt"), Err(Why::Unreadable));
}

#[test]
fn what_git_shows_no_change_of_is_not_changed() {
    let dir = worktree("rules-place-unshown");
    let judge = |relative: &str| {
        let git = GitSettings {
            unshown: ["libs/sub", "config/local.txt", "caf\u{e9}/a.txt"]
                .map(str::to_owned)
                .to_vec(),
            ..GitSettings::default()
        };

        Place::new(root_of(&dir), git).judge(&below(&dir, relative), false)
    };

    // A submodule that is not set up is an empty folder.
    fs::create_dir_all(root_of(&dir).join("libs/sub")).unwrap();

    for relative in [
        "libs/sub/index.txt",
        "libs/sub/deep/new.txt",
        "libs/sub",
        "Config/LOCAL.txt",
        // One of two forms of the same name.
        "cafe\u{301}/a.txt",
    ] {
        assert_eq!(judge(relative), Err(Why::Unseen), "{relative}");
    }

    for relative in ["libs/subject/a.txt", "libs/a.txt", "config/other.txt"] {
        assert_eq!(judge(relative).as_deref(), Ok(relative));
    }
}

#[test]
fn an_ignore_file_that_lies_in_the_worktree_is_kept_out() {
    let dir = worktree("rules-place-ignore-file");
    let file = root_of(&dir).join("tools/ignore");
    let git = GitSettings {
        ignore_files: vec![file],
        ..GitSettings::default()
    };

    assert_eq!(
        Place::new(root_of(&dir), git).judge(&below(&dir, "tools/ignore"), false),
        Err(Why::KeptOut)
    );
}

/// What a start of Neore's own agent makes of the person's settings: nothing changed.
fn started(root: &Path) -> Resolved {
    AgentPolicy::parse(&serde_json::json!({ "dataDir": null, "roots": [root] }).to_string())
        .unwrap()
        .resolve()
        .unwrap()
}

#[test]
fn a_policy_confines_only_when_it_leaves_nothing_open() {
    let root = Path::new("/w");
    let strict = Policy {
        isolate_ipc: true,
        protect: Some(protect::Protect::default()),
        ..Policy::for_roots(&[root.to_owned()], Some(Path::new("/home/u")))
    };

    // Linux cannot keep a command from the protected paths.
    assert_eq!(confines(root, &strict), cfg!(target_os = "macos"));

    let loosen: [fn(&mut Policy); 8] = [
        |policy| policy.network = NetworkTier::Dependencies,
        |policy| policy.network = NetworkTier::On,
        |policy| policy.network_gap = Some("no filter".into()),
        |policy| policy.home = None,
        |policy| policy.isolate_ipc = false,
        |policy| policy.protect = None,
        |policy| policy.writable.push(PathBuf::from("/elsewhere")),
        |policy| policy.writable = vec![PathBuf::from("/elsewhere")],
    ];

    for (index, loosen) in loosen.iter().enumerate() {
        let mut policy = strict.clone();

        loosen(&mut policy);

        assert!(!confines(root, &policy), "{index}");
    }
}

#[test]
fn a_start_as_it_is_made_today_confines_no_command() {
    let dir = worktree("rules-place-today");
    let today = started(&root_of(&dir));
    let with = |tools: &Resolved| place(&dir).with_commands_of(tools).confines_commands();

    assert!(!place(&dir).confines_commands());
    assert!(!with(&today));

    if !cfg!(target_os = "macos") {
        return;
    }

    // The control: the one thing that is missing.
    let mut strict = today;

    strict.confinement.isolate_ipc = true;

    if matches!(sandbox::support(), sandbox::Support::Unavailable(_)) {
        assert_ne!(
            std::env::var("NEORE_REQUIRE_SANDBOX").as_deref(),
            Ok("1"),
            "this computer must have a sandbox"
        );

        return;
    }

    assert!(with(&strict));

    strict.shell.allow_unsandboxed = true;
    assert!(!with(&strict));
}

#[test]
fn a_file_git_reads_as_attributes_is_kept_out_whatever_it_is_called() {
    let dir = worktree("place-attributes");
    let judge =
        |git: GitSettings| Place::new(root_of(&dir), git).judge(&below(&dir, "src/a.txt"), false);

    assert_eq!(judge(GitSettings::default()), Ok("src/a.txt".into()));
    assert_eq!(
        judge(GitSettings {
            attribute_files: vec![root_of(&dir).join("src").join("a.txt")],
            ..GitSettings::default()
        }),
        Err(Why::KeptOut)
    );
}

#[test]
fn a_file_git_does_not_know_waits_where_git_shows_no_new_ones() {
    let dir = worktree("place-untracked");
    let place = Place::new(
        root_of(&dir),
        GitSettings {
            only_shown: Some(["src/a.txt".to_owned()].into()),
            ..GitSettings::default()
        },
    );

    fs::write(root_of(&dir).join("src/untracked.txt"), "x").unwrap();
    assert_eq!(
        place.judge(&below(&dir, "src/a.txt"), false),
        Ok("src/a.txt".into())
    );

    for relative in ["src/new.txt", "src/untracked.txt"] {
        assert_eq!(
            place.judge(&below(&dir, relative), false),
            Err(Why::Unseen),
            "{relative}"
        );
    }
}

/// On a disk that tells `A` from `a` git would not say a word of it; on any other the name is another way to write the file that is there.
#[test]
fn a_file_waits_beside_one_git_takes_for_the_same() {
    let dir = worktree("place-letters");
    let place = |spelled: Option<&[&str]>| {
        Place::new(
            root_of(&dir),
            GitSettings {
                spelled: spelled.map(|paths| paths.iter().map(|path| (*path).to_owned()).collect()),
                ..GitSettings::default()
            },
        )
    };
    let known = place(Some(&["src/index.ts", "docs/guide.md"]));

    for relative in ["src/Index.ts", "Docs/other.md"] {
        assert_eq!(
            known.judge(&below(&dir, relative), false),
            Err(Why::Unseen),
            "{relative}"
        );
        assert!(
            place(None).judge(&below(&dir, relative), false).is_ok(),
            "{relative}"
        );
    }

    for relative in ["src/index.ts", "src/other.ts", "docs/new.md", "Index.ts"] {
        assert_eq!(
            known.judge(&below(&dir, relative), false),
            Ok(relative.into())
        );
    }
}

#[test]
fn nothing_may_change_where_git_shows_no_text() {
    let dir = worktree("place-large");
    let place = Place::new(
        root_of(&dir),
        GitSettings {
            hides_changes: true,
            ..GitSettings::default()
        },
    );

    assert_eq!(
        place.judge(&below(&dir, "src/a.txt"), false),
        Err(Why::Unseen)
    );
}
