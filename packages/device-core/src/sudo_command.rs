//! A `sudo` command line as the person at this computer has to see it: which words are `sudo`'s own options, which program it
//! runs, and the whole of it in characters that all show.

use std::path::Path;

/// The longest command line put in front of a person. A longer one is refused, never cut.
pub const MAX_SHOWN: usize = 8 * 1024;

/// Options that take the next word, or the rest of their own (`-uanna`, `--user=anna`).
const WITH_VALUE: &str = "CDRTUghprtu";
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
    /// Where in `args` the program is. None for `-s`, `-i` and `-e`, which name none.
    program: Option<usize>,
}

/// `None` for a line the installed `sudo` gets as it is: see [`Kind::Itself`], and a line that names nothing to run.
pub fn parse(words: &[String]) -> Option<Line> {
    let mut args = Vec::with_capacity(words.len());
    let (mut edits, mut shell) = (false, false);
    let mut at = 0;

    while let Some(word) = words.get(at) {
        if word == "--" {
            args.push(word.clone());
            at += 1;

            break;
        }

        if !word.starts_with('-') || word == "-" {
            break;
        }

        at += 1;

        if let Some(long) = word.strip_prefix("--") {
            let name = long.split('=').next().unwrap_or_default();
            let kind = long_option(name)?;

            edits |= kind == Kind::Flag && "edit".starts_with(name);
            shell |= kind == Kind::Flag && ("shell".starts_with(name) || "login".starts_with(name));

            match kind {
                Kind::Itself => return None,
                Kind::Anew => continue,
                Kind::Flag => args.push(word.clone()),
                Kind::Value => {
                    args.push(word.clone());

                    if !long.contains('=') {
                        args.push(words.get(at)?.clone());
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
                'A' | 'K' | 'S' | 'V' | 'l' | 'n' | 'v' => return None,
                'k' => {}
                letter if WITH_VALUE.contains(letter) => {
                    let rest = letters.as_str();

                    kept.push(letter);
                    kept.push_str(rest);

                    if rest.is_empty() {
                        // `-h` alone is the help, which this ends as well.
                        let value = words.get(at)?;

                        at += 1;
                        args.push(std::mem::take(&mut kept));
                        args.push(value.clone());
                    }

                    break;
                }
                letter => {
                    edits |= letter == 'e';
                    shell |= matches!(letter, 'i' | 's');
                    kept.push(letter);
                }
            }
        }

        if kept.len() > 1 {
            args.push(kept);
        }
    }

    let rest = &words[at..];
    // `NAME=value` before the program is for its environment.
    let program = rest
        .iter()
        .position(|word| edits || !is_assignment(word))
        .map(|index| args.len() + index);

    if program.is_none() && !shell {
        return None;
    }

    args.extend_from_slice(rest);

    Some(Line {
        args,
        edits,
        program: program.filter(|_| !edits && !shell),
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

fn is_assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        !name.is_empty()
            && !name.starts_with(|first: char| first.is_ascii_digit())
            && name
                .chars()
                .all(|letter| letter.is_ascii_alphanumeric() || letter == '_')
    })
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

    /// The file a program named without a folder is found as in the caller's `path`, which decides what runs wherever
    /// `sudo` has no path of its own. `None` when the line itself says where it is, or when there is none.
    pub fn found_as(&self, path: &str, folder: &Path) -> Option<String> {
        use std::os::unix::fs::PermissionsExt;

        let name = &self.args[self.program?];

        if name.contains('/') {
            return None;
        }

        std::env::split_paths(path)
            .map(|entry| folder.join(entry).join(name))
            .find(|file| {
                std::fs::metadata(file)
                    .is_ok_and(|found| found.is_file() && found.permissions().mode() & 0o111 != 0)
            })
            .map(|file| shown_word(&file.to_string_lossy()))
    }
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

/// Whether a character takes its own place in a line: no control, no space but the ordinary one, nothing without a width and
/// nothing that turns the direction of the text. Letters and signs outside ASCII count when Unicode calls them so; the rest is
/// written out, which costs a person a look and never hides anything.
fn shows(letter: char) -> bool {
    match letter {
        ' '..='~' => true,
        // Letters by name that show as nothing.
        '\u{115f}' | '\u{1160}' | '\u{3164}' | '\u{ffa0}' => false,
        letter => letter.is_alphanumeric(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_owned).collect()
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
            ("--reset-timestamp id", "id", Some("id")),
            ("-h server id", "-h server id", Some("id")),
            ("-s", "-s", None),
            ("-i id", "-i id", None),
            ("--login", "--login", None),
            ("-e /etc/hosts", "-e /etc/hosts", None),
            ("--edit A=b", "--edit A=b", None),
        ] {
            let parsed = parse(&words(line)).unwrap_or_else(|| panic!("{line}"));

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
            assert_eq!(parse(&words(line)), None, "{line}");
        }
    }

    #[test]
    fn shows_the_whole_line_and_every_character_of_it() {
        let shown = |args: &[&str]| {
            parse(&args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>())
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
            assert_eq!(parse(&words(line)).unwrap().summary(), summary, "{line}");
        }
    }

    #[test]
    fn says_which_file_a_bare_name_is() {
        let dir = crate::test_dir::TestDir::new("sudo-found-as");
        let own = dir.path().join("own");
        let file = own.join("sh");

        std::fs::create_dir(&own).unwrap();
        std::fs::write(&file, "").unwrap();

        let path = "own:/bin:/usr/bin";
        let line = parse(&words("FOO=1 sh -c x")).unwrap();

        // Not a program yet.
        assert_eq!(line.found_as(path, dir.path()).as_deref(), Some("/bin/sh"));

        std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        assert_eq!(
            line.found_as(path, dir.path()),
            Some(shown_word(&file.to_string_lossy()))
        );
        assert_eq!(
            parse(&words("/bin/sh")).unwrap().found_as(path, dir.path()),
            None
        );
        assert_eq!(
            parse(&words("-s")).unwrap().found_as(path, dir.path()),
            None
        );
        assert_eq!(
            parse(&words("no-such")).unwrap().found_as(path, dir.path()),
            None
        );
    }
}
