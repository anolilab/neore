//! A `sudo` command line as the person at this computer has to see it: which words are `sudo`'s own options, which file it
//! runs, and the whole of it in characters that all show. What is shown is what runs: nothing is left for `sudo` to look up.

use std::path::{Path, PathBuf};

/// The longest command line put in front of a person. A longer one is refused, never cut.
pub const MAX_SHOWN: usize = 8 * 1024;

/// Options that take the next word, or the rest of their own (`-uanna`, `--user=anna`).
const WITH_VALUE: &str = "CDRTUghprtu";
/// Options that take nothing. Any other letter is refused: some builds know more, and one that takes a word would make this
/// read the wrong one as the program.
const FLAGS: &str = "BEHNPbeis";
/// The system's own folders for programs, which only root writes.
const SYSTEM_FOLDERS: [&str; 4] = ["/usr/sbin", "/usr/bin", "/sbin", "/bin"];
/// Folders that are the system's on some computers (NixOS has nearly everything in the last two) and the user's on others, such as
/// a Mac with Homebrew: used where only root can change them.
const MORE_FOLDERS: [&str; 4] = [
    "/usr/local/sbin",
    "/usr/local/bin",
    "/run/wrappers/bin",
    "/run/current-system/sw/bin",
];

/// The folders for programs that nobody but root can put something in.
fn system_folders() -> Vec<&'static str> {
    let more = MORE_FOLDERS
        .into_iter()
        .filter(|folder| is_roots(Path::new(folder)));

    SYSTEM_FOLDERS.into_iter().chain(more).collect()
}

/// Whether only root can change what is in `folder`, or put another folder in its place.
fn is_roots(folder: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;

    const SHARED: u32 = 0o022;
    /// Others can add to such a folder, and not touch what is there.
    const STICKY: u32 = 0o1000;

    let is_safe = |folder: &Path| {
        folder.ancestors().enumerate().all(|(above, folder)| {
            std::fs::metadata(folder).is_ok_and(|found| {
                found.uid() == 0
                    && (found.mode() & SHARED == 0 || above > 0 && found.mode() & STICKY != 0)
            })
        })
    };

    // As it is written too: whoever can change the folder a link is in can have it lead elsewhere.
    is_safe(folder) && std::fs::canonicalize(folder).is_ok_and(|folder| is_safe(&folder))
}
/// Every long option of `sudo`, with what it is here. `getopt_long` takes any beginning that fits one only.
const LONG: [(&str, Kind); 28] = [
    ("askpass", Kind::Itself),
    ("background", Kind::Flag),
    ("bell", Kind::Flag),
    ("chdir", Kind::Value),
    ("chroot", Kind::Value),
    ("close-from", Kind::Value),
    ("command-timeout", Kind::Value),
    ("edit", Kind::Flag),
    ("group", Kind::Value),
    ("help", Kind::Itself),
    ("host", Kind::Value),
    ("list", Kind::Itself),
    ("login", Kind::Flag),
    ("no-update", Kind::Flag),
    ("non-interactive", Kind::Itself),
    ("other-user", Kind::Value),
    ("preserve-env", Kind::Flag),
    ("preserve-groups", Kind::Flag),
    ("prompt", Kind::Value),
    ("remove-timestamp", Kind::Itself),
    ("reset-timestamp", Kind::Anew),
    ("role", Kind::Value),
    ("set-home", Kind::Flag),
    ("shell", Kind::Flag),
    ("stdin", Kind::Itself),
    ("type", Kind::Value),
    ("user", Kind::Value),
    ("validate", Kind::Itself),
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// `-k`: ask again. Every run here asks again or is answered for the chat, so it is left out.
    Anew,
    Flag,
    /// Says how to be asked, or runs nothing: the installed `sudo` answers that by itself.
    Itself,
    Value,
}

/// A command line of `sudo` that asks for the password in the window.
#[derive(Debug, PartialEq, Eq)]
pub struct Line {
    /// What the installed `sudo` gets: the caller's words without `-k`.
    pub args: Vec<String>,
    /// `-e`: opens the files in the caller's own editor and writes back what that leaves.
    pub edits: bool,
    /// The folder [`Self::settle`] found the program in, when it is not one of the system's.
    found_in: Option<String>,
    /// Where in `args` the program is. None for `-s`, `-i` and `-e`, which name none.
    program: Option<usize>,
    /// `-s`: runs the shell of the person's account.
    pub shell: bool,
}

/// `Ok(None)` for a line the installed `sudo` gets as it is: see [`Kind::Itself`], and a line that names nothing to run. An error
/// for one whose program cannot be told for sure.
pub fn parse(words: &[String]) -> Result<Option<Line>, String> {
    let mut args = Vec::with_capacity(words.len());
    let (mut edits, mut shell, mut login) = (false, false, false);
    let (mut at, mut closed) = (0, false);

    while let Some(word) = words.get(at) {
        if word == "--" {
            args.push(word.clone());
            at += 1;
            closed = true;

            break;
        }

        if !word.starts_with('-') || word == "-" {
            break;
        }

        at += 1;

        if let Some(long) = word.strip_prefix("--") {
            let name = long.split('=').next().unwrap_or_default();
            let Some(kind) = long_option(name) else {
                return Ok(None);
            };
            let is = |known: &str| kind == Kind::Flag && known.starts_with(name);

            edits |= is("edit");
            shell |= is("shell");
            login |= is("login");

            match kind {
                Kind::Itself => return Ok(None),
                Kind::Anew => continue,
                Kind::Flag => args.push(word.clone()),
                Kind::Value => {
                    args.push(word.clone());

                    if !long.contains('=') {
                        let Some(value) = words.get(at) else {
                            return Ok(None);
                        };

                        args.push(value_of_option(value)?);
                        at += 1;
                    }
                }
            }

            continue;
        }

        let mut kept = String::from("-");
        let mut letters = word[1..].chars();

        while let Some(letter) = letters.next() {
            match letter {
                'A' | 'K' | 'S' | 'V' | 'l' | 'n' | 'v' => return Ok(None),
                'k' => {}
                letter if WITH_VALUE.contains(letter) => {
                    let rest = letters.as_str();

                    kept.push(letter);
                    kept.push_str(rest);

                    if rest.is_empty() {
                        // `-h` alone is the help, which this ends as well.
                        let Some(value) = words.get(at) else {
                            return Ok(None);
                        };

                        at += 1;
                        args.push(std::mem::take(&mut kept));
                        args.push(value_of_option(value)?);
                    }

                    break;
                }
                letter if FLAGS.contains(letter) => {
                    edits |= letter == 'e';
                    shell |= letter == 's';
                    login |= letter == 'i';
                    kept.push(letter);
                }
                letter => {
                    return Err(format!(
                        "Neore does not know the option {} of sudo",
                        shown_word(&format!("-{letter}"))
                    ))
                }
            }
        }

        if kept.len() > 1 {
            args.push(kept);
        }
    }

    let rest = &words[at..];
    let program = if edits {
        (!rest.is_empty()).then_some(0)
    } else {
        program_among(rest, closed)?
    };

    if program.is_none() && !shell && !login {
        return Ok(None);
    }

    let program = program.map(|index| args.len() + index);

    args.extend_from_slice(rest);

    Ok(Some(Line {
        args,
        edits,
        found_in: None,
        program: program.filter(|_| !edits && !shell && !login),
        shell: shell && !login && !edits,
    }))
}

/// `sudo` looks only at the word before the first variable to see whether `--` ended its options, so `-p -- A=./x` makes a program
/// of the variable.
fn value_of_option(value: &str) -> Result<String, String> {
    if value == "--" {
        return Err("Neore does not take -- as the value of an option of sudo".into());
    }

    Ok(value.to_owned())
}

/// Which of the words after the options is the program. `NAME=value` before it is a variable for it. What `sudo` makes of any
/// other word with a `=` differs between its versions: one runs `=./x` and another `A-b=./x` as a file. So such a word is refused,
/// and so is an option after a variable, which `sudo` reads as its own, and a variable after `--`, which some versions run.
fn program_among(rest: &[String], closed: bool) -> Result<Option<usize>, String> {
    for (index, word) in rest.iter().enumerate() {
        if word.starts_with('/') || !word.contains('=') {
            if index > 0 && word.starts_with('-') {
                return Err("put the options of sudo before the variables".into());
            }

            return Ok(Some(index));
        }

        if closed {
            return Err("Neore does not take variables after -- in a line for sudo".into());
        }

        if !is_variable(word) {
            return Err(format!(
                "{} is neither a variable nor a program with its path",
                shown_word(word)
            ));
        }
    }

    Ok(None)
}

fn is_variable(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        !name.is_empty()
            && !name.starts_with(|first: char| first.is_ascii_digit())
            && name
                .chars()
                .all(|letter| letter.is_ascii_alphanumeric() || letter == '_')
    })
}

fn long_option(name: &str) -> Option<Kind> {
    if let Some((_, kind)) = LONG.iter().find(|(known, _)| *known == name) {
        return Some(*kind);
    }

    let mut fitting = LONG.iter().filter(|(known, _)| known.starts_with(name));
    let (_, kind) = fitting.next()?;

    // More than one fits, or `--version`, which is not in the list: sudo says so itself.
    fitting.next().is_none().then_some(*kind)
}

impl Line {
    /// The whole line as a shell would take it, or `None` when it is too long to be read by anybody.
    pub fn shown(&self) -> Option<String> {
        let mut line = String::from("sudo");

        for word in &self.args {
            line.push(' ');
            line.push_str(&shown_word(word));

            if line.len() > MAX_SHOWN {
                return None;
            }
        }

        Some(line)
    }

    /// What the audit log keeps of the line: the program and how many words follow it. Any of them can hold a password
    /// (`mysql -phunter2`, `env API_KEY=…`), and the log outlives the question by far.
    pub fn summary(&self) -> String {
        let Some(program) = self.program else {
            return if self.edits {
                "an editor for files"
            } else {
                "a shell"
            }
            .into();
        };
        let words = self.args.len() - program - 1;

        match words {
            0 => shown_word(&self.args[program]),
            1 => format!("{} (1 argument)", shown_word(&self.args[program])),
            _ => format!("{} ({words} arguments)", shown_word(&self.args[program])),
        }
    }

    /// Puts the file itself in place of the name of the program, so that `sudo` has nothing to look up and the person sees which
    /// one it is. A bare name is looked for in the system's own folders first and then in the caller's `path`, in folders with a
    /// whole path only: nothing of a caller's can stand in for a program of the system.
    pub fn settle(&mut self, path: &str, folder: &Path) -> Result<(), String> {
        let Some(program) = self.program else {
            return Ok(());
        };
        let name = &self.args[program];
        let file = if name.contains('/') {
            folder.join(name)
        } else {
            let folders = system_folders();
            let system = folders.iter().map(PathBuf::from);
            let own = std::env::split_paths(path).filter(|entry| entry.is_absolute());
            let file = system
                .chain(own)
                .map(|entry| entry.join(name))
                .find(|file| is_program(file))
                .ok_or_else(|| format!("{}: command not found", shown_word(name)))?;

            self.found_in = file
                .parent()
                .and_then(Path::to_str)
                .filter(|folder| !folders.contains(folder) && !folder.contains(':'))
                .map(str::to_owned);
            file
        };

        self.args[program] = file
            .into_os_string()
            .into_string()
            .map_err(|_| "the name of the program is not text")?;

        Ok(())
    }

    /// The `PATH` of the command: the system's own folders, and last the one the program shown was found in, which holds what it
    /// comes with (`npm` needs the `node` beside it). Not the caller's: a program that starts others by name, such as a shell,
    /// would find the caller's.
    pub fn path(&self) -> String {
        let mut path = system_folders().join(":");

        if let Some(folder) = &self.found_in {
            path.push(':');
            path.push_str(folder);
        }

        path
    }
}

fn is_program(file: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;

    std::fs::metadata(file)
        .is_ok_and(|found| found.is_file() && found.permissions().mode() & 0o111 != 0)
}

/// `word` for a person who decides on it: quoted where a shell would need it, and every character that would not show, or that
/// would show the others in another order, written out.
pub fn shown_word(word: &str) -> String {
    let plain = |letter: char| letter.is_ascii_alphanumeric() || "%+,-./:=@_".contains(letter);

    if !word.is_empty() && word.chars().all(plain) {
        return word.to_owned();
    }

    if word.chars().all(shows) && !word.contains("  ") {
        return format!("'{}'", word.replace('\'', r"'\''"));
    }

    let mut quoted = String::from("$'");
    let mut last = '\0';

    for letter in word.chars() {
        match letter {
            // Many in a row push the rest of a line out of sight.
            ' ' if last == ' ' => quoted.push_str("\\x20"),
            '\'' | '\\' => {
                quoted.push('\\');
                quoted.push(letter);
            }
            '\n' => quoted.push_str("\\n"),
            '\t' => quoted.push_str("\\t"),
            letter if shows(letter) => quoted.push(letter),
            letter if letter.is_ascii() => quoted.push_str(&format!("\\x{:02x}", letter as u32)),
            letter => quoted.push_str(&format!("\\U{:08x}", letter as u32)),
        }

        last = letter;
    }

    quoted.push('\'');

    quoted
}

/// Letters outside ASCII that each take a place of their own, from left to right: Latin, Greek, Cyrillic and Armenian, Japanese
/// syllables, Chinese characters and Korean blocks. Others join, turn the direction of a line or stand on top of what is beside
/// them.
const STANDING_ALONE: [(char, char); 10] = [
    ('\u{c0}', '\u{2af}'),
    ('\u{370}', '\u{481}'),
    ('\u{48a}', '\u{587}'),
    ('\u{1e00}', '\u{1fff}'),
    ('\u{3041}', '\u{3096}'),
    ('\u{30a1}', '\u{30fa}'),
    ('\u{30fc}', '\u{30fc}'),
    ('\u{3400}', '\u{4dbf}'),
    ('\u{4e00}', '\u{9fff}'),
    ('\u{ac00}', '\u{d7a3}'),
];

/// Whether a character takes its own place in a line and is only that: the rest is written out, which costs a person a look and
/// never hides anything.
fn shows(letter: char) -> bool {
    matches!(letter, ' '..='~')
        || letter.is_alphanumeric()
            && STANDING_ALONE
                .iter()
                .any(|(first, last)| (*first..=*last).contains(&letter))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_owned).collect()
    }

    fn parsed(line: &str) -> Line {
        parse(&words(line))
            .unwrap()
            .unwrap_or_else(|| panic!("{line}"))
    }

    #[test]
    fn tells_a_command_from_what_sudo_answers_by_itself() {
        for (line, args, program) in [
            ("apt install jq", "apt install jq", Some("apt")),
            ("-u root id", "-u root id", Some("id")),
            ("-uAnna id", "-uAnna id", Some("id")),
            ("-gStaff id", "-gStaff id", Some("id")),
            ("-Eu postgres psql -l", "-Eu postgres psql -l", Some("psql")),
            ("--user=root id", "--user=root id", Some("id")),
            ("--us root id", "--us root id", Some("id")),
            ("-- id -n", "-- id -n", Some("id")),
            ("grep -n x", "grep -n x", Some("grep")),
            ("FOO=1 make -S", "FOO=1 make -S", Some("make")),
            ("-k id", "id", Some("id")),
            ("-kE id", "-E id", Some("id")),
            ("A_b=1 _9=2 id x=3", "A_b=1 _9=2 id x=3", Some("id")),
            ("-p-- A=1 id", "-p-- A=1 id", Some("id")),
            ("/opt/a=b x", "/opt/a=b x", Some("/opt/a=b")),
            ("--reset-timestamp id", "id", Some("id")),
            ("-h server id", "-h server id", Some("id")),
            ("-s", "-s", None),
            ("-i id", "-i id", None),
            ("--login", "--login", None),
            ("-e /etc/hosts", "-e /etc/hosts", None),
            ("--edit A=b", "--edit A=b", None),
        ] {
            let parsed = parsed(line);

            assert_eq!(parsed.args, words(args), "{line}");
            assert_eq!(
                parsed.program.map(|index| parsed.args[index].as_str()),
                program,
                "{line}"
            );
        }

        for line in [
            "",
            "-n true",
            "-S true",
            "-A true",
            "-nE true",
            "-u root -S true",
            "-uroot -n true",
            "--stdin true",
            "--std true",
            "--user root --non-interactive true",
            "-l",
            "-v",
            "-K",
            "-k",
            "-V",
            "-h",
            "--help",
            "--version",
            // Fits more than one.
            "--c /tmp id",
            "--nothing id",
            "-u",
            "-u root",
            "FOO=1",
        ] {
            assert_eq!(parse(&words(line)), Ok(None), "{line}");
        }
    }

    #[test]
    fn refuses_a_line_whose_program_could_be_another() {
        for line in [
            // `sudo` reads these options too: a shell, and an editor.
            "A=1 -s id",
            "A=1 -e /etc/hosts",
            "A=1 B=2 --shell",
            "-- A=1 id",
            // One version or another runs the first word with a `=` here, as a file in a folder of the caller's.
            "=./x env",
            "A-b=./x env",
            "9=./x env",
            "A=1 A-b=./x env",
            "-p -- A=./x env",
            "--prompt -- A=./x env",
            "-u -- id",
            // Known to some builds, and takes a word there.
            "-c staff id",
            "-a pam id",
        ] {
            assert!(parse(&words(line)).is_err(), "{line}");
        }
    }

    #[test]
    fn shows_the_whole_line_and_every_character_of_it() {
        let shown = |args: &[&str]| {
            parse(&args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>())
                .unwrap()
                .unwrap()
                .shown()
        };

        assert_eq!(
            shown(&["sh", "-c", "rm -rf /x; echo it's"]).as_deref(),
            Some(r"sudo sh -c 'rm -rf /x; echo it'\''s'")
        );
        assert_eq!(shown(&["echo", ""]).as_deref(), Some("sudo echo ''"));
        assert_eq!(
            shown(&["echo", "Größe 日本"]).as_deref(),
            Some("sudo echo 'Größe 日本'")
        );
        // A new line, a terminal sequence, text turned round, a space of no width, and one that looks like an ordinary space.
        assert_eq!(
            shown(&["echo", "a\n\u{1b}[2J\u{202e}b\u{200b}c\u{a0}d\u{3164}"]).as_deref(),
            Some(r"sudo echo $'a\n\x1b[2J\U0000202eb\U0000200bc\U000000a0d\U00003164'")
        );

        assert_eq!(
            shown(&["echo", "a b", "a   b"]).as_deref(),
            Some(r"sudo echo 'a b' $'a \x20\x20b'")
        );

        // Marks that stand on another letter, and letters written from right to left.
        assert_eq!(
            shown(&["echo", "\u{e01}\u{e31}\u{64b}\u{5d0}"]).as_deref(),
            Some(r"sudo echo $'\U00000e01\U00000e31\U0000064b\U000005d0'")
        );

        // Never cut: a line nobody can read is not asked about.
        assert_eq!(shown(&["echo", &"x".repeat(MAX_SHOWN)]), None);
    }

    #[test]
    fn keeps_no_argument_for_the_record() {
        for (line, summary) in [
            ("-u root env API_KEY=hunter2 deploy", "env (2 arguments)"),
            ("API_KEY=hunter2 deploy", "deploy"),
            ("mysql -phunter2", "mysql (1 argument)"),
            ("-p hunter2 -s", "a shell"),
            ("-e /etc/hosts", "an editor for files"),
        ] {
            assert_eq!(parsed(line).summary(), summary, "{line}");
        }
    }

    #[test]
    fn a_folder_is_the_systems_when_only_root_can_change_it() {
        let dir = crate::test_dir::TestDir::new("sudo-roots");

        assert!(is_roots(Path::new("/usr/bin")));
        assert!(!is_roots(dir.path()) && !is_roots(Path::new("/no/such")));
        // Anybody can add to it.
        assert!(!is_roots(Path::new("/tmp")));

        // A link of somebody else's leads there only for now.
        let link = dir.path().join("bin");

        std::os::unix::fs::symlink("/usr/bin", &link).unwrap();
        assert!(!is_roots(&link));
    }

    #[test]
    fn names_the_file_itself_and_nothing_of_the_callers_for_a_program_of_the_system() {
        let dir = crate::test_dir::TestDir::new("sudo-settle");
        let own = dir.path().join("own");
        let plant = |name: &str, mode| {
            let file = own.join(name);

            std::fs::write(&file, "").unwrap();
            std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(mode))
                .unwrap();
            file.to_string_lossy().into_owned()
        };
        // An empty entry and a relative one are the folder the command runs in: never looked in.
        let path = format!(":own:.:{}:/usr/bin", own.display());
        let settled = |line: &str| {
            let mut line = parsed(line);

            line.settle(&path, dir.path())
                .map(|()| (line.args.clone(), line.path()))
        };

        let system = system_folders().join(":");

        assert!(system.starts_with("/usr/sbin:/usr/bin:/sbin:/bin"));
        std::fs::create_dir(&own).unwrap();
        plant("env", 0o755);

        let tool = plant("neore-tool", 0o755);

        plant("neore-data", 0o644);

        assert_eq!(
            settled("FOO=1 env -i"),
            Ok((words("FOO=1 /usr/bin/env -i"), system.clone()))
        );
        assert_eq!(
            settled("neore-tool x"),
            Ok((
                vec![tool, "x".into()],
                format!("{system}:{}", own.display())
            ))
        );
        // With a folder of its own it is that file, there or not, and brings no folder with it.
        assert_eq!(
            settled("own/neore-tool"),
            Ok((
                vec![dir.path().join("own/neore-tool").to_string_lossy().into()],
                system.clone()
            ))
        );
        assert_eq!(settled("/no/such").unwrap().0, ["/no/such"]);
        assert_eq!(settled("-s id").unwrap().0, ["-s", "id"]);

        for missing in ["neore-data", "no-such-tool"] {
            assert_eq!(
                settled(missing),
                Err(format!("{missing}: command not found"))
            );
        }
    }
}
