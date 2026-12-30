//! Whether a command the person set for git leaves the worktree alone: no file there may decide what it does.
//!
//! A command line can lead anywhere, so this does not look for what is bad. It takes one shape: one command, a program by its bare name or by a full path outside the
//! worktree, and behind it nothing but options and full paths outside. A bare word can always be a file of the folder the command runs in, a module (`-m x`), a script or
//! another program (`nice x`), so it is refused, save in the few commands known word by word. A program that looks for a file of the folder by itself is refused too.

use std::path::Path;

use super::super::targets::real_place;
use super::keys::Runs;
use crate::protect;

/// Commands known word by word: the program, and all that follows it.
const KNOWN: &[(&str, &str)] = &[
    // The pager its own instructions tell people to set.
    ("diff-so-fancy", "| less --tabs=4 -RF"),
    ("diff-so-fancy", "| less --tabs=4 -RFX"),
    ("gh", "auth git-credential"),
    ("git-lfs", "clean -- %f"),
    ("git-lfs", "filter-process"),
    ("git-lfs", "filter-process --skip"),
    ("git-lfs", "smudge -- %f"),
    ("git-lfs", "smudge --skip -- %f"),
    ("glab", "auth git-credential"),
];

/// Bare words known behind a program: ssh reads each as an option of its own, never as a file.
const KNOWN_WORDS: &[(&str, &str)] = &[("ssh", "IdentitiesOnly=yes")];

/// Programs that run the file they are given. With a script outside the worktree first they leave it alone; without one they would run what git hands them, which is a
/// file of the worktree.
const INTERPRETERS: &[&str] = &[
    "bash",
    "cmd",
    "cscript",
    "dash",
    "fish",
    "ksh",
    "lua",
    "node",
    "osascript",
    "perl",
    "php",
    "powershell",
    "pwsh",
    "pypy",
    "python",
    "pythonw",
    "ruby",
    "sh",
    "tclsh",
    "wscript",
    "zsh",
];

/// Programs that run what a file of the folder says without being told of it, and those that start another program.
const ACT_ON_THE_FOLDER: &[&str] = &[
    "ant",
    "bazel",
    "bun",
    "bunx",
    "bundle",
    "cargo",
    "cmake",
    "command",
    "composer",
    "deno",
    "doas",
    "docker",
    "env",
    "exec",
    "gmake",
    "go",
    "gradle",
    "gradlew",
    "invoke",
    "jake",
    "just",
    "make",
    "mise",
    "mvn",
    "mvnw",
    "nice",
    "ninja",
    "nmake",
    "nohup",
    "nox",
    "npm",
    "npx",
    "pdm",
    "pip",
    "pipenv",
    "pipx",
    "pnpm",
    "pnpx",
    "poetry",
    "pre-commit",
    "rake",
    "setsid",
    "stdbuf",
    "sudo",
    "task",
    "time",
    "tox",
    "ts-node",
    "tsx",
    "uv",
    "uvx",
    "xargs",
    "yarn",
];

/// `home`: what an unquoted `~/` stands for.
pub(super) fn stays_away(value: &str, runs: Runs, root: &Path, home: &Path) -> bool {
    let command = value.strip_prefix('!').unwrap_or(value).trim();

    if command.is_empty() {
        return true;
    }

    let words = match runs {
        Runs::Command if is_known(command, root) => return true,
        Runs::Command => words(command, home),
        Runs::Program => Some(vec![at_home(command, home)]),
    };
    let Some((program, arguments)) = words.as_deref().and_then(<[String]>::split_first) else {
        return false;
    };
    let name = name_of(program);
    let is_argument = |word: &String| {
        word.is_empty()
            || is_option(word, root)
            || is_outside(word, root)
            || KNOWN_WORDS.contains(&(name.as_str(), word))
    };
    let has_its_script = || arguments.first().is_some_and(|word| is_outside(word, root));

    is_program(program, root)
        && !ACT_ON_THE_FOLDER.contains(&name.as_str())
        && (!INTERPRETERS.contains(&name.as_str()) || has_its_script())
        && arguments.iter().all(is_argument)
}

fn is_known(command: &str, root: &Path) -> bool {
    command.split_once(' ').is_some_and(|(program, rest)| {
        is_program(program, root) && KNOWN.contains(&(name_of(program).as_str(), rest))
    })
}

/// A bare name, which is looked up where the person's programs are, or a full path outside the worktree.
fn is_program(word: &str, root: &Path) -> bool {
    let is_name = word.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_-.+".contains(c));

    is_name || is_outside(word, root)
}

/// What a program is called, whatever its version: `python3.12` is `python`.
fn name_of(program: &str) -> String {
    let name = program
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let name = [".exe", ".cmd", ".bat"]
        .iter()
        .find_map(|end| name.strip_suffix(end))
        .unwrap_or(&name);

    name.trim_end_matches(|c: char| c.is_ascii_digit() || c == '.' || c == '-')
        .to_owned()
}

/// `-RFX`, `--wait`, and `--tabs=4`: what follows the sign is a figure, a switch or a full path outside.
fn is_option(word: &str, root: &Path) -> bool {
    let Some(option) = word.strip_prefix('-') else {
        return false;
    };
    let (name, value) = match option.split_once('=') {
        Some((name, value)) => (name, Some(value)),
        None => (option, None),
    };
    let is_value = |value: &str| {
        value.chars().all(|c| c.is_ascii_digit())
            || [
                "always", "auto", "false", "never", "no", "off", "on", "true", "yes",
            ]
            .contains(&value)
            || is_outside(value, root)
    };

    name.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '+')
        && value.is_none_or(is_value)
}

fn is_outside(word: &str, root: &Path) -> bool {
    let path = Path::new(word);

    path.is_absolute() && !is_below(path, root)
}

/// Whether the path leads into the folder, now or once somebody makes what is not there yet. One nobody can follow counts as one that does.
pub(in crate::request_rules) fn is_below(path: &Path, folder: &Path) -> bool {
    protect::is_below_in_any_case(path, folder)
        || real_place(path).is_none_or(|real| protect::is_below_in_any_case(&real, folder))
}

fn at_home(word: &str, home: &Path) -> String {
    match word.strip_prefix("~/") {
        Some(rest) => home.join(rest).to_string_lossy().into_owned(),
        None => word.to_owned(),
    }
}

/// The words of one command as a shell splits them, or `None` where it would do more than that.
fn words(command: &str, home: &Path) -> Option<Vec<String>> {
    let mut words = Vec::new();
    // The word so far, and whether it began with a quote: a `~` in one is only a letter.
    let mut word: Option<(String, bool)> = None;
    let mut quote = None;
    let end = |word: Option<(String, bool)>| {
        word.map(|(word, is_quoted)| {
            if is_quoted {
                word
            } else {
                at_home(&word, home)
            }
        })
    };

    for c in command.chars() {
        match (quote, c) {
            (Some(open), _) if c == open => quote = None,
            (Some('"'), '$' | '`' | '\\') => return None,
            (None, c) if "$`\\;&|<>(){}[]*?!#\n\r".contains(c) => return None,
            (Some(_), _) => word.get_or_insert_default().0.push(c),
            (None, '"' | '\'') => {
                quote = Some(c);
                word.get_or_insert_with(|| (String::new(), true));
            }
            (None, _) if c.is_whitespace() => words.extend(end(word.take())),
            (None, _) => word.get_or_insert_default().0.push(c),
        }
    }

    words.extend(end(word));

    quote.is_none().then_some(words)
}

#[cfg(test)]
mod tests;
