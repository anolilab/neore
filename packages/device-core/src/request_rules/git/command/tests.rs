use super::*;
use crate::test_dir::TestDir;

/// A worktree and a home folder beside each other.
fn world(name: &str) -> TestDir {
    let dir = TestDir::new(name).canonical();

    for folder in ["work/scripts", "home/bin"] {
        std::fs::create_dir_all(dir.path().join(folder)).unwrap();
    }

    dir
}

fn text(dir: &TestDir, relative: &str) -> String {
    let path = relative
        .split('/')
        .fold(dir.path().to_owned(), |path, name| path.join(name));

    crate::winpath::plain(&path).display().to_string()
}

fn command(dir: &TestDir, value: &str) -> bool {
    stays_away(
        value,
        Runs::Command,
        &dir.path().join("work"),
        &dir.path().join("home"),
    )
}

#[test]
fn one_command_with_options_and_full_paths_outside_leaves_the_worktree_alone() {
    let dir = world("git-command-away");

    for value in [
        "",
        "osxkeychain",
        "cache --timeout=3600",
        "delta --color-only",
        "less -RFX --tabs=4",
        "code --wait",
        "~/bin/edit --wait",
        "ssh -i ~/.ssh/id_work -o IdentitiesOnly=yes",
        "store --file ~/.git-credentials",
        "emacsclient -t -a ''",
        // A script outside leaves the folder alone, whatever runs it.
        "!sh ~/bin/helper",
        "python3 ~/bin/helper.py --verbose",
        // Known word by word.
        "!gh auth git-credential",
        "git-lfs smudge --skip -- %f",
        "diff-so-fancy | less --tabs=4 -RFX",
        "diff-so-fancy|less  --tabs=4 -RFX",
        "'gh' \"auth\" git-credential",
    ] {
        assert!(command(&dir, value), "{value}");
    }

    if cfg!(not(windows)) {
        let outside = text(&dir, "home/bin/x");

        for value in [
            format!("'{outside}' --wait"),
            format!("\"{outside}\""),
            format!("{outside} --config={outside}"),
            "!/opt/homebrew/bin/gh auth git-credential".to_owned(),
            "!'/Applications/My Tools/gh' auth git-credential".to_owned(),
        ] {
            assert!(command(&dir, &value), "{value}");
        }
    }
}

#[test]
fn whatever_could_be_a_file_of_the_folder_does_not() {
    let dir = world("git-command-near");

    for value in [
        // By its place.
        "./scripts/x",
        "scripts/x",
        "\"~/bin/x\"",
        "~/x/../../work/x",
        "delta --config=theme",
        "delta --config=./theme",
        // By a word that names a module, a script or another program.
        "python3.12 -m nbstripout",
        "\"/usr/bin/python3\" -m nbstripout",
        "npx diff-so-fancy",
        "npm run format",
        "uv run x",
        "tsx x.ts",
        "nice sh",
        "LC_ALL=C sh",
        "gh auth git-credential x",
        "git-lfs clean -- %f x",
        "x auth git-credential",
        "ssh -o ProxyCommand=x",
        // By itself: with no word at all, or on the file git hands it.
        "make",
        "npm",
        "/usr/bin/make",
        "just --quiet",
        "python3",
        "/usr/bin/python3.12",
        "node --enable-source-maps",
        "sh",
        "env",
        // By more than one command, or by what a shell makes of it.
        "delta | sh",
        "delta; x",
        "delta && x",
        "delta & x",
        "delta\nx",
        "$PWD/x",
        "`x`",
        "$(x)",
        "delta < x",
        "delta *",
        "delta 'x",
        "diff-so-fancy | less x",
        // A known command is known by its words, not by its text.
        "/nowhere;./scripts/gh auth git-credential",
        "gh 'auth git-credential'",
        "diff-so-fancy '|' less --tabs=4 -RFX",
        "gh  auth",
    ] {
        assert!(!command(&dir, value), "{value}");
    }

    let inside = text(&dir, "work/scripts/x");

    for value in [
        inside.clone(),
        format!("'{inside}'"),
        format!("sh '{inside}'"),
        format!("less '{inside}'"),
        format!("less '--lesskey-src={inside}'"),
        format!("{inside} auth git-credential"),
    ] {
        assert!(!command(&dir, &value), "{value}");
    }
}

#[test]
fn a_program_git_starts_without_a_shell_is_one_name_or_one_path() {
    let dir = world("git-command-program");
    let program = |value: &str| {
        stays_away(
            value,
            Runs::Program,
            &dir.path().join("work"),
            &dir.path().join("home"),
        )
    };

    for value in ["gpg", "gpg2", "~/bin/gpg"] {
        assert!(program(value), "{value}");
    }

    // Blanks and all.
    assert!(program(&text(&dir, "home/Program Files/gpg.exe")));

    for value in [
        "scripts/gpg",
        "gpg --batch",
        "make",
        &text(&dir, "work/gpg"),
        &text(&dir, "work/scripts/my gpg"),
    ] {
        assert!(!program(value), "{value}");
    }
}

#[cfg(unix)]
#[test]
fn a_link_into_the_worktree_is_followed_also_to_what_is_not_there_yet() {
    let dir = world("git-command-link");

    std::os::unix::fs::symlink(dir.path().join("work"), dir.path().join("home/link")).unwrap();
    std::os::unix::fs::symlink(dir.path().join("gone"), dir.path().join("home/lost")).unwrap();

    for value in ["~/link/scripts/later", "~/lost/x", "less ~/link/x"] {
        assert!(!command(&dir, value), "{value}");
    }

    assert!(command(&dir, "~/later/x"));
}

/// Taken apart alike on every system.
#[test]
fn a_program_of_windows_is_read_from_its_quotes() {
    let of = |command: &str| parts(command, Path::new("/home/a"));
    let word = |text: &str| Part::Word(text.to_owned());
    let gh = r"C:\Program Files\GitHub CLI\gh.exe";
    let editor = r"C:\Users\a\AppData\Local\Editor\bin\editor.cmd";

    for quoted in [format!("'{gh}'"), format!("\"{gh}\"")] {
        assert_eq!(
            of(&format!("{quoted} auth git-credential")),
            Some(vec![word(gh), word("auth"), word("git-credential")])
        );
    }

    assert_eq!(name_of(gh), "gh");
    assert!(is_known(
        &name_of(gh),
        &[word("auth"), word("git-credential")]
    ));
    assert_eq!(
        of(&format!("\"{editor}\" --wait")),
        Some(vec![word(editor), word("--wait")])
    );
    assert_eq!(name_of(editor), "editor");

    // Where the shell would take the sign away, and outside of quotes, where it always does.
    for refused in [
        r#""C:\\a""#,
        r#""a\"b""#,
        r#""a\$b""#,
        r#""a\`b""#,
        "\"a\\\nb\"",
        r#""a\"#,
        r"C:\a\gh.exe auth git-credential",
    ] {
        assert_eq!(of(refused), None, "{refused}");
    }
}

#[cfg(windows)]
#[test]
fn a_program_of_windows_outside_the_worktree_leaves_it_alone() {
    let dir = world("git-command-windows");

    for value in [
        r"!'C:\Program Files\GitHub CLI\gh.exe' auth git-credential",
        r#""C:\Program Files\Editor\bin\editor.cmd" --wait"#,
    ] {
        assert!(command(&dir, value), "{value}");
    }

    let inside = text(&dir, "work/scripts/gh.exe");

    assert!(!command(&dir, &format!("!'{inside}' auth git-credential")));
}
