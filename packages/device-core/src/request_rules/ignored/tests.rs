use std::io::Write;
use std::process::{Command, Stdio};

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
        (b"a\0b\n", "a.txt"),
        (b"a***b\n", "a.txt"),
        (b"[z-a]\n", "a.txt"),
        (b"[Z-a]\n", "a.txt"),
        (b"[a-Z]\n", "a.txt"),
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

const RULES: &[&str] = &[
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
    "***",
    "a***b",
    "a/***/z",
    "[z-a]",
    "[Z-a]",
    "[a-Z]",
    "a\0b",
    "\0",
    "[!Z-a]b",
];
const PATHS: &[&str] = &[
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
    "z",
    "Z",
    "zb",
    "aZ/b",
    "a-b",
    "ab/A",
];

/// The same numbers in every run (xorshift).
struct Numbers(u64);

impl Numbers {
    fn below(&mut self, end: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;

        usize::try_from(self.0 % end as u64).unwrap()
    }

    fn text(&mut self, letters: &[&str], longest: usize) -> String {
        (0..=self.below(longest))
            .map(|_| letters[self.below(letters.len())])
            .collect()
    }
}

/// What git itself ignores is never called seen. (The other way round is a question too many, and allowed.)
#[test]
fn nothing_git_ignores_is_missed() {
    let mut numbers = Numbers(0x5eed_1a7e_57ab_1e55);
    let letters = [
        "a", "b", "z", "A", "Z", "*", "*", "**", "/", "/", "?", "[", "]", "!", "-", "\\", " ", ".",
        "#", "[a-b]", "[!z]", "**/", "/**", "\0",
    ];
    let names = [
        "a", "b", "z", "A", "Z", "-", "a", "b", ".", "/", "/", "#", "!",
    ];
    let random: Vec<String> = (0..1000).map(|_| numbers.text(&letters, 7)).collect();
    let mut paths: Vec<String> = PATHS.iter().map(|path| (*path).to_owned()).collect();

    while paths.len() < PATHS.len() + 24 {
        let path = numbers.text(&names, 6);

        // Git would name each of these otherwise, and `place.rs` refuses them.
        if path
            .split('/')
            .all(|name| !name.is_empty() && !name.ends_with('.'))
        {
            paths.push(path);
        }
    }

    let dir = TestDir::new("rules-ignored-git").canonical();
    // A folder for each rule, so that one call of git judges them all.
    let rules: Vec<(String, String)> = RULES
        .iter()
        .map(|rule| (*rule).to_owned())
        .chain(random)
        .enumerate()
        .map(|(index, rule)| (format!("r{index}"), rule))
        .collect();

    for (folder, rule) in &rules {
        put(
            dir.path(),
            &format!("{folder}/.gitignore"),
            format!("{rule}\n").as_bytes(),
        );
    }

    let ours: Vec<(String, &str, Result<bool, Unsure>)> = rules
        .iter()
        .flat_map(|(folder, rule)| {
            paths
                .iter()
                .map(move |path| (format!("{folder}/{path}"), rule.as_str()))
        })
        .map(|(path, rule)| {
            let answer = lists_in_memory(rule, &path);

            (path, rule, answer)
        })
        .collect();
    let asked: String = ours.iter().map(|(path, ..)| format!("{path}\0")).collect();
    let mut seen = 0;

    for folds in ["true", "false"] {
        let listed = git_ignores(&dir, folds, &asked);

        assert!(listed.len() > 4_000, "{}", listed.len());

        for (path, rule, answer) in &ours {
            if listed.contains(path) {
                assert_ne!(*answer, Ok(false), "{rule:?} names {path}, folding {folds}");
            } else {
                seen += usize::from(*answer == Ok(false));
            }
        }
    }

    // "Always wait" would not pass.
    assert!(seen > 40_000, "{seen}");
}

/// What the ignore file of a path's first folder says of it, without a disk: the way from the file to its text has tests of its own.
fn lists_in_memory(rule: &str, path: &str) -> Result<bool, Unsure> {
    let cancel = AtomicBool::new(false);
    let mut work = Work::new(&cancel, Instant::now() + TIME);
    let mut names = path.split('/');
    let base = Path::new("/w").join(names.next().unwrap());
    let way: Vec<PathBuf> = names
        .scan(base.clone(), |place, name| {
            place.push(name);

            Some(place.clone())
        })
        .collect();

    lists(&base, &format!("{rule}\n"), &way, &mut work)
}

/// The paths of `asked`, each ended by a NUL, that git ignores.
fn git_ignores(dir: &TestDir, folds: &str, asked: &str) -> std::collections::HashSet<String> {
    let git = |args: &[&str]| {
        let mut git = Command::new("git");

        git.args(args)
            .current_dir(dir.path())
            .env_clear()
            .envs(
                std::env::vars_os()
                    .filter(|(name, _)| !name.to_string_lossy().to_uppercase().starts_with("GIT_")),
            )
            .env("GIT_CONFIG_GLOBAL", dir.path().join("no-config"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("XDG_CONFIG_HOME", dir.path().join("no-config"));
        git
    };

    assert!(git(&["init", "-q"]).status().unwrap().success());
    assert!(git(&["config", "core.ignorecase", folds])
        .status()
        .unwrap()
        .success());

    let mut child = git(&["check-ignore", "--no-index", "--stdin", "-z"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let asked = asked.to_owned();
    // Git answers while it reads: neither may wait for the other.
    let writer = std::thread::spawn(move || input.write_all(asked.as_bytes()));
    let listed = child.wait_with_output().unwrap();

    writer.join().unwrap().unwrap();
    assert!(listed.status.success());

    String::from_utf8(listed.stdout)
        .unwrap()
        .split('\0')
        .map(str::to_owned)
        .collect()
}
