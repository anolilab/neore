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

        home_folders(&terminal, &own, &self.dir.path().join("work")).is_some()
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

    for folder in ["", ".", "bin", "./bin", "../bin", &world.at("work/bin")] {
        assert!(!is_known(&[&outside, folder]), "{folder}");
    }
}
