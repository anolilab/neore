use std::process::Command;

use super::*;
use crate::test_dir::TestDir;

fn put(dir: &Path, name: &str, text: &[u8]) {
    let path = dir.join(name);

    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn judge(dir: &TestDir, path: &str, ignore_files: &[PathBuf]) -> Result<bool, Unsure> {
    let names: Vec<&str> = path.split('/').collect();

    is_ignored(dir.path(), &names, ignore_files)
}

#[test]
fn every_file_that_git_reads_counts() {
    let dir = TestDir::new("rules-ignored-files").canonical();
    let exclude = dir.path().join("git/info/exclude");
    let global = dir.path().join("home/ignore");
    let both = [exclude, global, dir.path().join("not-there")];

    put(dir.path(), ".gitignore", b"/dist/\n*.log\n");
    put(dir.path(), "packages/ui/.gitignore", b"generated\n");
    put(dir.path(), "git/info/exclude", b"notes.txt\n");
    put(dir.path(), "home/ignore", b"*.swp\r\n");

    for (path, is_listed) in [
        ("src/a.ts", false),
        ("dist/deep/er/a.js", true),
        ("packages/dist/a.js", false),
        ("a.log", true),
        ("src/a.log/b.txt", true),
        ("packages/ui/generated/a.ts", true),
        ("packages/ui/src/generated", true),
        ("generated/a.ts", false),
        ("src/notes.txt", true),
        ("src/a.swp", true),
    ] {
        assert_eq!(judge(&dir, path, &both), Ok(is_listed), "{path}");
    }

    assert_eq!(judge(&dir, "src/notes.txt", &[]), Ok(false));
}

#[test]
fn a_rule_that_brings_a_path_back_is_not_believed() {
    let dir = TestDir::new("rules-ignored-back").canonical();

    put(dir.path(), ".gitignore", b"*.env\n!example.env\n");

    assert_eq!(judge(&dir, "example.env", &[]), Ok(true));
    assert_eq!(judge(&dir, "a.txt", &[]), Ok(false));
}

#[test]
fn what_cannot_be_read_for_certain_is_not_an_answer() {
    let long = [b"x".repeat(MAX_FILE_BYTES as usize), b"\n".to_vec()].concat();

    for (index, (text, path)) in [
        (&b"foo\\ \n"[..], "a.txt"),
        (b"[[:alpha:]]x\n", "a.txt"),
        (b"[\\]]\n", "a.txt"),
        (b"*a*b*c*d*e*f*g\n", "a.txt"),
        (b"\xff\xfe\n", "a.txt"),
        (&long, "a.txt"),
        ("caf\u{e9}/\n".as_bytes(), "cafe\u{301}/a.txt"),
        (b"caf??\n", "caf\u{e9}"),
    ]
    .into_iter()
    .enumerate()
    {
        let dir = TestDir::new(&format!("rules-ignored-unsure-{index}")).canonical();

        put(dir.path(), ".gitignore", text);
        assert_eq!(judge(&dir, path, &[]), Err(Unsure), "{index}");
        // The rules of a folder say nothing of what is beside it.
        fs::create_dir(dir.path().join("sub")).unwrap();
        fs::rename(
            dir.path().join(".gitignore"),
            dir.path().join("sub/.gitignore"),
        )
        .unwrap();
        assert_eq!(judge(&dir, path, &[]), Ok(false), "{index}");
    }

    let dir = TestDir::new("rules-ignored-unsure-files").canonical();

    fs::create_dir(dir.path().join("folder")).unwrap();
    assert_eq!(
        judge(&dir, "a.txt", &[dir.path().join("folder")]),
        Err(Unsure)
    );
    assert_eq!(
        judge(&dir, "a.txt", &[PathBuf::from("ignore")]),
        Err(Unsure)
    );
    fs::create_dir(dir.path().join(".gitignore")).unwrap();
    assert_eq!(judge(&dir, "a.txt", &[]), Err(Unsure));
}

#[cfg(unix)]
#[test]
fn a_link_in_the_worktree_is_no_ignore_file_and_one_outside_is() {
    use std::os::unix::fs::symlink;

    let dir = TestDir::new("rules-ignored-links").canonical();

    put(dir.path(), "real", b"*.log\n");
    symlink("real", dir.path().join("global")).unwrap();
    symlink("nowhere", dir.path().join("dangling")).unwrap();

    assert_eq!(judge(&dir, "a.log", &[dir.path().join("global")]), Ok(true));
    assert_eq!(
        judge(&dir, "a.txt", &[dir.path().join("dangling")]),
        Err(Unsure)
    );
    symlink("real", dir.path().join(".gitignore")).unwrap();
    assert_eq!(judge(&dir, "a.txt", &[]), Err(Unsure));
}

/// What git itself ignores is never called seen. (The other way round is a question too many, and allowed.)
#[test]
fn nothing_git_ignores_is_missed() {
    let rules = [
        "node_modules",
        "/build",
        "build/",
        "*.py[cod]",
        "[Bb]in/",
        "**/gen/",
        "a/**/z",
        "docs/*.md",
        "docs/**",
        "*~",
        "\\#*",
        "\\!x",
        ".#*",
        "x**y",
        "foo/*",
        "!foo/keep",
        "[!a-z]*.txt",
        "[A-Z]*",
        "*.log ",
        "sub/dir",
        "/sub/*/c",
        "**/deep",
        "deep/**",
        "*",
        "a?c",
        "te[s-u]t",
        "/*",
        "Thumbs.db",
        "**",
        "*/x",
        "[]-]x",
        "[a-]b",
        "**/**/z",
        "//x",
        "a//b",
        "/",
    ];
    let paths = [
        "a.txt",
        "A.txt",
        "9.txt",
        "node_modules/x/i.js",
        "p/node_modules/i.js",
        "build/o",
        "p/build/o",
        "build",
        "a.pyc",
        "bin/x",
        "Bin/x",
        "q/gen/f",
        "a/z",
        "a/b/c/z",
        "docs/r.md",
        "docs/s/r.md",
        "n~",
        "#n#",
        "!x",
        ".#l",
        "xay",
        "x/y",
        "foo/keep",
        "foo/a",
        "e.log",
        "sub/dir/f",
        "sub/b/c",
        "q/deep/f",
        "deep/a/b",
        "abc",
        "a/c",
        "test",
        "thumbs.db",
        "p/x",
        "-x",
        "]x",
        "-b",
        "x",
        "a/b",
    ];
    let dir = TestDir::new("rules-ignored-git").canonical();
    let git = |args: &[&str]| {
        Command::new("git")
            .args(args)
            .current_dir(dir.path())
            .env_clear()
            .envs(
                std::env::vars_os()
                    .filter(|(name, _)| !name.to_string_lossy().to_uppercase().starts_with("GIT_")),
            )
            .env("GIT_CONFIG_GLOBAL", dir.path().join("no-config"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("XDG_CONFIG_HOME", dir.path().join("no-config"))
            .output()
            .unwrap()
    };

    assert!(git(&["init", "-q"]).status.success());

    let (mut ignored, mut seen) = (0, 0);

    for folds in ["true", "false"] {
        assert!(git(&["config", "core.ignorecase", folds]).status.success());

        for rule in rules {
            put(dir.path(), ".gitignore", format!("{rule}\n").as_bytes());

            let args = [&["check-ignore", "--no-index", "--"][..], &paths[..]].concat();
            let listed = git(&args);
            let listed = String::from_utf8(listed.stdout).unwrap();
            let listed: Vec<&str> = listed.lines().map(|line| line.trim_matches('"')).collect();

            for path in paths {
                let ours = judge(&dir, path, &[]);

                if listed.contains(&path) {
                    ignored += 1;
                    assert_ne!(ours, Ok(false), "{rule} names {path}");
                } else {
                    seen += usize::from(ours == Ok(false));
                }
            }
        }
    }

    // The comparison compared something, and "always wait" would not pass.
    assert!(ignored > 200, "{ignored}");
    assert!(seen > 1500, "{seen}");
}
