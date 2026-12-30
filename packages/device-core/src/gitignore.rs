//! The part of `.gitignore` the search tools and the rules for permission requests use, and the globs a model writes, with no dependency.
//!
//! Supported: blank lines and `#` comments, `!` to bring a path back, a leading `/` or any other `/` to anchor a pattern at
//! the folder of the file (else it matches a name at any depth), a trailing `/` for folders only, `*`, `?`, `[a-z]`, `[!a-z]`
//! and `**` (as `**/`, `/**` or alone), `\` to escape. Not supported: `.git/info/exclude`, the global ignore file, and a
//! trailing space kept by a backslash. Where the volume folds case (Windows, macOS) the comparison does.
//!
//! A path is judged by its own name and place only: the walk never enters a folder a rule lists, so a rule for a parent
//! folder needs no special case. The last rule that matches decides within one file; a file nearer the path decides first.
//!
//! **Bounded.** A pattern is cut at [`MAX_PATTERN`] characters and [`MAX_STARS`] stars, and every step of every match is
//! counted in a [`Work`]: so many for one entry, so many for a whole walk, and the time and the cancel flag are looked at on
//! the way. When a bound is hit the match answers "no" and the [`Work`] says so, for the reply to tell the model that a rule
//! was not applied. Two parsers share the matcher: [`Rules::from_gitignore`] (a file's lines, rules it cannot use are counted)
//! and [`Rules::from_glob`] (a model's pattern, anything it cannot read is an error, not a silent miss).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

/// The longest pattern read, and how many `*` it may hold.
const MAX_PATTERN: usize = 256;
const MAX_STARS: usize = 6;
/// Steps of matching one entry may take over all the rules, and one walk may take in all.
const STEPS_PER_ENTRY: usize = 20_000;
const STEPS_PER_WALK: usize = 2_000_000;
/// The time and the cancel flag are looked at once in this many steps.
const CHECK_EVERY: usize = 1024;
/// The most alternatives `{a,b}` expands to in a model's glob.
const MAX_ALTERNATIVES: usize = 16;

/// What matching has spent: a bound on one entry, one on the walk, and the walk's own deadline and cancel flag.
pub(crate) struct Work<'a> {
    entry: usize,
    walk: usize,
    steps: usize,
    deadline: Instant,
    cancel: &'a AtomicBool,
    /// A bound was hit: some rule was not applied to some entry.
    pub(crate) hit: bool,
}

impl<'a> Work<'a> {
    pub(crate) fn new(cancel: &'a AtomicBool, deadline: Instant) -> Self {
        Work {
            entry: STEPS_PER_ENTRY,
            walk: STEPS_PER_WALK,
            steps: 0,
            deadline,
            cancel,
            hit: false,
        }
    }

    /// A fresh allowance for the next entry.
    pub(crate) fn next_entry(&mut self) {
        self.entry = STEPS_PER_ENTRY;
    }

    /// Whether any step is left for this entry; when none is, the rules still to be tried are not applied, which is said.
    fn has_steps(&mut self) -> bool {
        if self.entry == 0 || self.walk == 0 {
            self.hit = true;

            return false;
        }

        true
    }

    /// Spends one step; `false` when a bound says to stop.
    fn step(&mut self) -> bool {
        if self.entry == 0 || self.walk == 0 {
            self.hit = true;

            return false;
        }

        self.entry -= 1;
        self.walk -= 1;
        self.steps += 1;

        if self.steps.is_multiple_of(CHECK_EVERY)
            && (self.cancel.load(Ordering::SeqCst) || Instant::now() > self.deadline)
        {
            self.walk = 0;
            self.hit = true;

            return false;
        }

        true
    }
}

struct Rule {
    glob: Vec<char>,
    anchored: bool,
    dir_only: bool,
    negated: bool,
}

/// One line of a `.gitignore`, as the reader took it.
enum Line {
    /// A blank line or a comment.
    Nothing,
    /// A rule this reader will not judge: too long or too many stars.
    Refused,
    Rule(Rule),
}

pub(crate) struct Rules {
    base: PathBuf,
    fold: bool,
    rules: Vec<Rule>,
    /// Rules of the text that were left out (see [`Line::Refused`]).
    pub(crate) refused: usize,
}

/// Whether `text` matches `pattern`, `*` and `?` stopping at `/`, `**` not.
fn glob(pattern: &[char], text: &[char], work: &mut Work<'_>) -> bool {
    if !work.step() {
        return false;
    }

    let Some((&first, rest)) = pattern.split_first() else {
        return text.is_empty();
    };

    match first {
        '*' if rest.first() == Some(&'*') => {
            let rest = &rest[1..];

            // `**/`: any number of whole folders, none included.
            if let Some(after) = rest.strip_prefix(&['/']) {
                return glob(after, text, work)
                    || text
                        .iter()
                        .enumerate()
                        .any(|(at, &c)| c == '/' && glob(after, &text[at + 1..], work));
            }

            (0..=text.len()).any(|at| glob(rest, &text[at..], work))
        }
        '*' => {
            for at in 0..=text.len() {
                if glob(rest, &text[at..], work) {
                    return true;
                }

                if text.get(at) == Some(&'/') {
                    break;
                }
            }

            false
        }
        '?' => text.first().is_some_and(|&c| c != '/') && glob(rest, &text[1..], work),
        '[' => match class(rest, text.first().copied()) {
            Some((true, after)) => glob(after, &text[1..], work),
            Some((false, _)) => false,
            // A bracket that never closes is a plain character.
            None => text.first() == Some(&'[') && glob(rest, &text[1..], work),
        },
        '\\' if !rest.is_empty() => {
            text.first() == Some(&rest[0]) && glob(&rest[1..], &text[1..], work)
        }
        c => text.first() == Some(&c) && glob(rest, &text[1..], work),
    }
}

/// `[...]` after its opening bracket: whether the character is in the class, and the pattern after the class. `None` when
/// the class is not closed.
fn class(pattern: &[char], c: Option<char>) -> Option<(bool, &[char])> {
    let negated = matches!(pattern.first(), Some('!' | '^'));
    let body = &pattern[usize::from(negated)..];
    // A `]` first is a member, not the end.
    let end = body.iter().skip(1).position(|&c| c == ']')? + 1;
    let members = &body[..end];
    let mut found = false;
    let mut at = 0;

    while at < members.len() {
        if at + 2 < members.len() && members[at + 1] == '-' {
            found |= c.is_some_and(|c| members[at] <= c && c <= members[at + 2]);
            at += 3;
        } else {
            found |= c == Some(members[at]);
            at += 1;
        }
    }

    Some((
        c.is_some_and(|c| c != '/') && found != negated,
        &body[end + 1..],
    ))
}

impl Rule {
    fn parse(line: &str, fold: bool) -> Line {
        let line = line.trim_end_matches(['\r', ' ']);
        let (negated, line) = match line.strip_prefix('!') {
            Some(rest) => (true, rest),
            None => (false, line),
        };

        if line.is_empty() || (!negated && line.starts_with('#')) {
            return Line::Nothing;
        }

        Self::from_pattern(line, negated, fold).map_or(Line::Refused, Line::Rule)
    }

    fn from_pattern(pattern: &str, negated: bool, fold: bool) -> Option<Rule> {
        let (pattern, dir_only) = match pattern.strip_suffix('/') {
            Some(rest) => (rest, true),
            None => (pattern, false),
        };
        let anchored = pattern.contains('/');
        let pattern = pattern.trim_start_matches('/');

        if pattern.is_empty()
            || pattern.chars().count() > MAX_PATTERN
            || pattern.matches('*').count() > MAX_STARS
        {
            return None;
        }

        let text = if fold {
            pattern.to_lowercase()
        } else {
            pattern.to_owned()
        };

        Some(Rule {
            glob: text.chars().collect(),
            anchored,
            dir_only,
            negated,
        })
    }

    /// Whether the rule's pattern matches the path (`/`-separated, below the rule's folder).
    fn matches(&self, below: &[char], is_dir: bool, work: &mut Work<'_>) -> bool {
        if self.dir_only && !is_dir {
            return false;
        }

        let name_at = below.iter().rposition(|&c| c == '/').map_or(0, |at| at + 1);
        let subject = if self.anchored {
            below
        } else {
            &below[name_at..]
        };

        glob(&self.glob, subject, work)
    }
}

impl Rules {
    /// The rules of the `.gitignore` text of the folder `base`; the lines it cannot use are counted in `refused`.
    pub(crate) fn from_gitignore(base: &Path, text: &str, fold: bool) -> Rules {
        let mut rules = Vec::new();
        let mut refused = 0;

        for line in text.trim_start_matches('\u{feff}').lines() {
            match Rule::parse(line, fold) {
                Line::Rule(rule) => rules.push(rule),
                Line::Refused => refused += 1,
                Line::Nothing => {}
            }
        }

        Rules {
            base: base.to_path_buf(),
            fold,
            rules,
            refused,
        }
    }

    /// The rules of a model's glob below `base`: the same patterns, with `{a,b}` as alternatives (one level), a leading `./`
    /// dropped, and a name with `[` also matched literally (a folder called `[id]`). A pattern this cannot read is an error
    /// that says why.
    pub(crate) fn from_glob(base: &Path, pattern: &str, fold: bool) -> Result<Rules, String> {
        let mut pattern = pattern.trim();

        while let Some(rest) = pattern.strip_prefix("./") {
            pattern = rest.trim_start_matches('/');
        }

        if pattern.starts_with('!') {
            return Err("glob: a pattern that starts with ! is not supported".into());
        }

        if pattern.ends_with('/') {
            return Err("glob: a pattern that ends with / names a folder, and these tools match files; drop the /, or end it with /** to take everything below".into());
        }

        let mut rules = Vec::new();

        for alternative in expand(pattern)? {
            let mut forms = vec![alternative.clone()];

            if alternative.contains('[') {
                forms.push(escaped(&alternative));
            }

            for form in forms {
                rules.push(Rule::from_pattern(&form, false, fold).ok_or_else(|| {
                    format!("glob: {alternative:?} is empty, longer than {MAX_PATTERN} characters or has more than {MAX_STARS} *")
                })?);
            }
        }

        Ok(Rules {
            base: base.to_path_buf(),
            fold,
            rules,
            refused: 0,
        })
    }

    /// `Some(true)` when the last matching rule lists the path, `Some(false)` when it brings it back, `None` when none matches.
    pub(crate) fn verdict(&self, path: &Path, is_dir: bool, work: &mut Work<'_>) -> Option<bool> {
        let below = path
            .strip_prefix(&self.base)
            .ok()?
            .to_string_lossy()
            .replace('\\', "/");
        let below: Vec<char> = if self.fold {
            below.to_lowercase()
        } else {
            below
        }
        .chars()
        .collect();

        self.rules
            .iter()
            .rev()
            .find(|rule| work.has_steps() && rule.matches(&below, is_dir, work))
            .map(|rule| !rule.negated)
    }

    /// Whether the path matches a glob (which has no `!`).
    pub(crate) fn matches(&self, path: &Path, is_dir: bool, work: &mut Work<'_>) -> bool {
        self.verdict(path, is_dir, work) == Some(true)
    }
}

/// `pattern` with its brackets escaped, so a `[id]` is the name `[id]` and not a class; the wildcards stay.
fn escaped(pattern: &str) -> String {
    pattern.replace('[', "\\[")
}

/// `a{b,c}d` as `abd` and `acd`: one level, at most [`MAX_ALTERNATIVES`]; nested or unclosed braces and an empty
/// alternative are errors.
fn expand(pattern: &str) -> Result<Vec<String>, String> {
    let Some(open) = pattern.find('{') else {
        return Ok(vec![pattern.to_owned()]);
    };
    let Some(close) = pattern[open + 1..].find(['{', '}']).map(|at| open + 1 + at) else {
        return Err("glob: a { is never closed".into());
    };

    if pattern[close..].starts_with('{') {
        return Err("glob: nested braces are not supported; write the alternatives out".into());
    }

    let (head, tail) = (&pattern[..open], &pattern[close + 1..]);
    let mut out = Vec::new();

    for choice in pattern[open + 1..close].split(',') {
        if choice.is_empty() {
            return Err("glob: an alternative in {} is empty".into());
        }

        out.extend(expand(&format!("{head}{choice}{tail}"))?);

        if out.len() > MAX_ALTERNATIVES {
            return Err(format!("glob: more than {MAX_ALTERNATIVES} alternatives"));
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn work(cancel: &AtomicBool) -> Work<'_> {
        Work::new(cancel, Instant::now() + Duration::from_secs(60))
    }

    fn verdict(rules: &str, path: &str, is_dir: bool) -> Option<bool> {
        let cancel = AtomicBool::new(false);

        Rules::from_gitignore(Path::new("/w"), rules, false).verdict(
            &PathBuf::from("/w").join(path),
            is_dir,
            &mut work(&cancel),
        )
    }

    fn glob_matches(pattern: &str, path: &str) -> Result<bool, String> {
        let cancel = AtomicBool::new(false);
        let rules = Rules::from_glob(Path::new("/w"), pattern, false)?;

        Ok(rules.matches(&PathBuf::from("/w").join(path), false, &mut work(&cancel)))
    }

    #[test]
    fn a_name_pattern_matches_at_any_depth_and_an_anchored_one_only_at_its_place() {
        assert_eq!(verdict("*.log", "a/b/c.log", false), Some(true));
        assert_eq!(verdict("/top.txt", "top.txt", false), Some(true));
        assert_eq!(verdict("/top.txt", "sub/top.txt", false), None);
        assert_eq!(verdict("docs/*.md", "docs/a.md", false), Some(true));
        assert_eq!(verdict("docs/*.md", "docs/sub/a.md", false), None);
        assert_eq!(verdict("**/gen/*.rs", "a/b/gen/x.rs", false), Some(true));
        assert_eq!(verdict("**/gen/*.rs", "gen/x.rs", false), Some(true));
        assert_eq!(verdict("out/**", "out/a/b", false), Some(true));
    }

    #[test]
    fn a_folder_rule_skips_files_the_last_match_wins_and_a_bang_brings_a_path_back() {
        assert_eq!(verdict("build/", "build", true), Some(true));
        assert_eq!(verdict("build/", "build", false), None);
        assert_eq!(verdict("*.log\n!keep.log", "keep.log", false), Some(false));
        assert_eq!(verdict("!keep.log\n*.log", "keep.log", false), Some(true));
        assert_eq!(verdict("# *.log\n\n", "a.log", false), None);
        assert_eq!(verdict("*.log\r\n", "a.log", false), Some(true));
    }

    #[test]
    fn classes_question_marks_and_stars_do_not_cross_a_slash_but_double_stars_do() {
        assert_eq!(verdict("file[0-9].txt", "file7.txt", false), Some(true));
        assert_eq!(verdict("file[!0-9].txt", "file7.txt", false), None);
        assert_eq!(verdict("a?c", "abc", false), Some(true));
        assert_eq!(verdict("a?c", "a/c", false), None);
        assert_eq!(verdict("a/*/c", "a/b/b/c", false), None);
        assert_eq!(verdict("a/**/c", "a/b/b/c", false), Some(true));
    }

    #[test]
    fn rules_that_cannot_be_used_are_counted_not_dropped_quietly() {
        let text = format!(
            "*.log\n# note\n\n{}\n{}b\n",
            "*".repeat(MAX_STARS + 1),
            "x".repeat(MAX_PATTERN + 1)
        );
        let rules = Rules::from_gitignore(Path::new("/w"), &text, false);

        assert_eq!((rules.rules.len(), rules.refused), (1, 2));
    }

    #[test]
    fn a_tangled_pattern_ends_within_its_steps_and_says_so() {
        let tangled = format!("{}b", "*a".repeat(MAX_STARS));
        let cancel = AtomicBool::new(false);
        let rules = Rules::from_gitignore(Path::new("/w"), &tangled, false);
        let mut spent = work(&cancel);

        assert_eq!(
            rules.verdict(
                Path::new("/w/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
                false,
                &mut spent
            ),
            None
        );
        assert!(spent.hit, "the bound was hit");

        // A new entry gets a new allowance; a walk's own allowance does not come back.
        let mut short = work(&cancel);

        short.walk = 3;
        short.next_entry();
        assert_eq!(
            Rules::from_gitignore(Path::new("/w"), "*a*b", false).verdict(
                Path::new("/w/aaab"),
                false,
                &mut short
            ),
            None
        );
        assert!(short.hit);
    }

    #[test]
    fn a_cancel_inside_matching_ends_it() {
        let cancel = AtomicBool::new(true);
        let rules = Rules::from_gitignore(Path::new("/w"), &format!("{}b", "*a".repeat(5)), false);
        let mut spent = Work::new(&cancel, Instant::now() + Duration::from_secs(60));

        assert_eq!(
            rules.verdict(
                Path::new(&format!("/w/{}", "a".repeat(200))),
                false,
                &mut spent
            ),
            None
        );
        assert!(spent.hit);
    }

    #[test]
    fn a_glob_takes_alternatives_a_leading_dot_slash_and_literal_brackets() {
        assert_eq!(glob_matches("*.{rs,toml}", "src/a.rs"), Ok(true));
        assert_eq!(glob_matches("*.{rs,toml}", "Cargo.toml"), Ok(true));
        assert_eq!(glob_matches("*.{rs,toml}", "a.py"), Ok(false));
        assert_eq!(glob_matches("./src/*.rs", "src/a.rs"), Ok(true));
        assert_eq!(glob_matches("././src/*.rs", "src/a.rs"), Ok(true));
        // A folder called `[id]` matches as written; the class reading still works.
        assert_eq!(
            glob_matches("app/[id]/page.tsx", "app/[id]/page.tsx"),
            Ok(true)
        );
        assert_eq!(
            glob_matches("app/[id]/page.tsx", "app/i/page.tsx"),
            Ok(true)
        );
        assert_eq!(glob_matches("file[0-9].txt", "file7.txt"), Ok(true));
    }

    #[test]
    fn a_glob_that_cannot_be_read_is_an_error_that_says_why() {
        for (pattern, why) in [
            ("{a,{b,c}}", "nested"),
            ("a{b", "never closed"),
            ("{a,}", "empty"),
            ("src/", "ends with /"),
            ("!x", "starts with !"),
            (&"x".repeat(MAX_PATTERN + 1), "longer than"),
            ("{1,2,3,4,5}{a,b,c,d,e}", "more than 16"),
        ] {
            let error = glob_matches(pattern, "x").unwrap_err();

            assert!(error.contains(why), "{pattern}: {error}");
        }
    }

    #[test]
    fn case_is_folded_only_where_asked() {
        let cancel = AtomicBool::new(false);
        let folded = Rules::from_gitignore(Path::new("/w"), "Build/", true);

        assert_eq!(
            folded.verdict(Path::new("/w/BUILD"), true, &mut work(&cancel)),
            Some(true)
        );
        assert_eq!(verdict("Build/", "BUILD", true), None);
    }
}
