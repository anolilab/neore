use super::*;
use crate::test_dir::TestDir;

struct World {
    dir: TestDir,
}

impl World {
    fn new(name: &str) -> World {
        let dir = TestDir::new(name).canonical();

        for folder in ["work/bin", "home/.config"] {
            std::fs::create_dir_all(dir.path().join(folder)).unwrap();
        }

        World { dir }
    }

    fn at(&self, relative: &str) -> String {
        self.dir.path().join(relative).display().to_string()
    }

    fn is_known(&self, xdg_config: Option<&str>, terminal: &[(&str, &str)]) -> bool {
        let own = HomeFolders {
            home: self.dir.path().join("home"),
            xdg_config: xdg_config.map(PathBuf::from),
        };
        let terminal = terminal
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();

        home_folders(&[terminal], &own, &self.dir.path().join("work")).is_some()
    }
}

#[test]
fn the_terminal_has_to_lead_git_to_the_files_the_app_found() {
    let world = World::new("rules-env-files");
    let (home, usual) = (world.at("home"), world.at("home/.config"));

    assert!(world.is_known(None, &[]));
    assert!(world.is_known(None, &[("HOME", &home), ("XDG_CONFIG_HOME", "")]));
    // The same folder, said by one of the two alone.
    assert!(world.is_known(None, &[("XDG_CONFIG_HOME", &usual)]));
    assert!(world.is_known(Some(&usual), &[]));
    assert!(world.is_known(Some("/x"), &[("XDG_CONFIG_HOME", "/x")]));

    assert!(!world.is_known(None, &[("HOME", "/elsewhere")]));
    assert!(!world.is_known(None, &[("XDG_CONFIG_HOME", "/x")]));
    assert!(!world.is_known(Some("/x"), &[]));

    for name in [
        "GIT_ATTR_SOURCE",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_GLOBAL",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_DIR",
        "GIT_EXEC_PATH",
        "GIT_SOMETHING_NEW",
    ] {
        assert!(!world.is_known(None, &[(name, "x")]), "{name}");
    }
}

#[test]
fn a_command_in_a_variable_is_held_to_what_one_in_a_setting_is() {
    let world = World::new("rules-env-commands");

    assert!(world.is_known(
        None,
        &[
            ("EDITOR", "code --wait"),
            ("GIT_AUTHOR_NAME", "npx x"),
            ("GIT_PAGER", "delta"),
            ("GIT_PS1_SHOWDIRTYSTATE", "1"),
            ("PAGER", "less -R"),
        ]
    ));

    for name in COMMANDS {
        assert!(!world.is_known(None, &[(name, "npx x")]), "{name}");
        assert!(!world.is_known(None, &[(name, "less\nx")]), "{name}");
    }
}

#[test]
fn no_program_is_looked_up_where_a_rule_could_put_one() {
    let world = World::new("rules-env-path");
    let is_known = |folders: &[&str]| {
        let path = std::env::join_paths(folders).unwrap();

        world.is_known(None, &[("PATH", &path.to_string_lossy())])
    };
    let modules = world.at("work/node_modules/.bin");
    let outside = world.at("home");

    // What a tool fills is kept out of every rule.
    assert!(is_known(&[&outside, "./node_modules/.bin", &modules]));

    for folder in [".", "bin", "./bin", "../bin", &world.at("work/bin")] {
        assert!(!is_known(&[&outside, folder]), "{folder}");
    }
}

#[test]
fn an_empty_folder_in_path_is_where_somebody_is_and_nothing_on_windows() {
    let world = World::new("rules-env-entries");
    let root = world.dir.path().join("work");
    let outside = world.at("home");

    assert_eq!(entries("/a::/b:", false), ["/a", "", "/b", ""]);
    assert_eq!(
        entries(r#"C:\a;;"C:\b;c\";C:\d;"#, true),
        [r"C:\a", r"C:\b;c\", r"C:\d"]
    );
    assert!(looks_outside(&format!("{outside};"), &root, true));
    // One that is not empty counts there too.
    assert!(!looks_outside(&format!("{outside};."), &root, true));

    #[cfg(unix)]
    assert!(!looks_outside(&format!("{outside}:"), &root, false));
}

#[test]
fn a_step_up_in_path_is_followed_on_the_disk() {
    let world = World::new("rules-env-steps");
    let is_known = |folder: &str| {
        looks_outside(
            folder,
            &world.dir.path().join("work"),
            // One entry, whichever sign parts them.
            cfg!(windows),
        )
    };

    // Put together as text: joined to a canonical folder of Windows, the step would be taken before anybody looks at it.
    let base = crate::winpath::strip_verbatim(&world.dir.path().to_string_lossy());
    let at = |relative: &str| format!("{base}/{relative}");

    assert!(is_known(&at("home/../home")));
    assert!(is_known(&at("work/../home")));
    assert!(!is_known(&at("home/../work/bin")));
    // Not there, or from the folder somebody is in.
    assert!(!is_known(&at("home/../gone")));
    assert!(!is_known("../home"));
}

#[test]
fn the_home_folder_is_the_one_git_takes() {
    let home = |is_windows: bool, variables: &[(&str, &str)]| {
        git_home(is_windows, |name| {
            variables
                .iter()
                .find(|(known, _)| *known == name)
                .map(|(_, value)| (*value).into())
        })
        .map(|home| home.to_string_lossy().into_owned())
    };
    let profile = ("USERPROFILE", r"C:\Users\a");

    assert_eq!(
        home(false, &[("HOME", "/home/a")]).as_deref(),
        Some("/home/a")
    );
    assert_eq!(home(false, &[profile]), None);

    assert_eq!(
        home(true, &[("HOME", r"D:\a"), ("HOMEDRIVE", "H:"), profile]).as_deref(),
        Some(r"D:\a")
    );
    assert_eq!(home(true, &[profile]).as_deref(), Some(r"C:\Users\a"));
    assert_eq!(
        home(
            true,
            &[("HOMEDRIVE", "c:"), ("HOMEPATH", r"\users\a\"), profile]
        )
        .as_deref(),
        Some(r"C:\Users\a")
    );
    // A home folder on the company's drive: git goes by it where it is there, and nobody can say whether it was.
    assert_eq!(
        home(true, &[("HOMEDRIVE", "H:"), ("HOMEPATH", r"\"), profile]),
        None
    );
    assert_eq!(home(true, &[("HOMEDRIVE", "C:"), profile]), None);
    assert_eq!(
        home(true, &[("HOMEDRIVE", "C:"), ("HOMEPATH", r"\Users\a")]),
        None
    );
}

#[cfg(unix)]
#[test]
fn the_persons_git_is_the_one_every_terminal_of_theirs_finds() {
    use std::os::unix::fs::{symlink, PermissionsExt};

    let world = World::new("rules-env-git");
    let git = |folder: &str, mode: u32| {
        let path = world.dir.path().join(folder).join("git");

        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();

        world.at(folder)
    };
    let (own, apples, no_program) = (git("own", 0o755), git("apple", 0o755), git("text", 0o644));
    let linked = world.at("linked");

    symlink(&own, &linked).unwrap();

    let found = |paths: &[&str]| {
        let terminals: Vec<BTreeMap<String, String>> = paths
            .iter()
            .map(|path| BTreeMap::from([("PATH".to_owned(), (*path).to_owned())]))
            .collect();

        git_path(&terminals)
    };
    let first = format!("bin:{no_program}:{own}:{apples}");

    assert_eq!(found(&[&first]), Some(first.clone()));
    // The same git by another way.
    assert_eq!(found(&[&own, &linked]), Some(own.clone()));
    assert_eq!(found(&[&own, &apples]), None);
    assert_eq!(found(&[&no_program]), None);
    assert_eq!(found(&[]), None);
    assert_eq!(git_path(&[BTreeMap::new()]), None);
}

#[test]
fn each_terminal_has_to_be_harmless() {
    let world = World::new("rules-env-two");
    let own = HomeFolders {
        home: world.dir.path().join("home"),
        xdg_config: None,
    };
    let terminal = |pager: &str| BTreeMap::from([("PAGER".to_owned(), pager.to_owned())]);
    let is_known = |terminals: &[BTreeMap<String, String>]| {
        home_folders(terminals, &own, &world.dir.path().join("work")).is_some()
    };

    assert!(is_known(&[terminal("less"), terminal("delta")]));
    assert!(!is_known(&[terminal("less"), terminal("npx x")]));
    assert!(!is_known(&[terminal("npx x"), terminal("less")]));
}
