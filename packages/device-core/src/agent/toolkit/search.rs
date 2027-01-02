//! `search` (text in files) and `find_files` (file names): in-process, no shell, bounded, and confined as the read tools are.
//!
//! One walk serves both. It goes through [`fs::dir_entries`] (every folder opened below the approved root without
//! following a link), skips links, names and paths [`closed_to_search`] (secret-looking names, so `.git` too), and what a
//! `.gitignore` of the folders it passes through lists (the subset of [`crate::gitignore`], read through the confined open,
//! so no library ever opens a path). `search` opens each candidate through [`fs::open_regular`], the gate the files view
//! uses too: the OPEN handle is a regular file with one name, and on Windows its real path is not a closed one. Nothing
//! here records a read: a file found by a search is not one the model may overwrite.
//!
//! Every bound is stated in the reply when it was hit, all of them and not only the first, and what was left out is counted
//! (never named). A matched line is scrubbed of held keys BEFORE it is cut to its width, so a key cannot straddle the cut.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};

use super::confined::{read_text, shown_path, Skip, Target};
use super::{number_arg, text_arg, Toolkit};
use crate::agent::secrets::closed_to_search;
use crate::agent::tools::Ctx;
use crate::fs::{self, FOLDS_CASE};
use crate::gitignore::{Rules, Work};

/// Matches (or paths) one call reports at most: the default and the largest the model may ask for.
const DEFAULT_HITS: usize = 50;
const MAX_HITS: usize = 200;
/// The longest matched line shown, in characters (a longer one is cut around the match), and the whole reply in bytes.
const MATCH_LINE_CHARS: usize = 200;
const REPLY_BYTES: usize = 16 * 1024;
/// What a walk stops at: entries read, folder depth and time.
const ENTRY_BUDGET: usize = 20_000;
const DEPTH: usize = 24;
const TIME: Duration = Duration::from_secs(5);
/// The most of a `.gitignore` read.
const GITIGNORE_BYTES: u64 = 256 * 1024;
const MAX_QUERY_CHARS: usize = 500;
/// What a model's regular expression may cost. Matching is linear in the line either way (no backtracking), but the cost of a
/// byte grows with the size of the program, and one call on one line cannot be interrupted. In processor time, on a line of
/// non-ASCII text where a Unicode word boundary takes the library off its fast engine, the worst program that compiles costs
/// 36 us a byte at 128 KiB and 72 at 256 (`(?i)(?:(?:\b|\B)?a?){N}q` on `é`), so the compiled program, the lazy DFA's cache and
/// the longest line a pattern is matched against are bounded, and the clock is read every `BYTES_PER_CHECK` bytes matched: one
/// call runs at most about 12 KiB past a check, 0.44 s at 128 KiB (0.88 s at 256). Only about two Unicode `\w` fit in 128 KiB.
const REGEX_SIZE_LIMIT: usize = 128 * 1024;
const REGEX_DFA_LIMIT: usize = 2 * 1024 * 1024;
const REGEX_NEST_LIMIT: u32 = 50;
const REGEX_LINE_BYTES: usize = 8 * 1024;
/// Inside a file, a cancel and the time limit are looked at every this many lines, or this many bytes matched, whichever comes first.
const LINES_PER_CHECK: usize = 256;
const BYTES_PER_CHECK: usize = 4 * 1024;

/// What a walk left out, by reason: counts only, never a name.
#[derive(Default)]
struct Left {
    secret: usize,
    links: usize,
    unreadable: usize,
    hard_linked: usize,
    binary_or_large: usize,
    long_lines: usize,
    ignored: usize,
}

/// Which files a walk collects, besides the ones a search or a `.gitignore` leaves out.
enum Want {
    All,
    /// What a model's glob matches, below the folder the rules were made for.
    Glob(Rules),
    /// A part of the path below the folder, lower-cased, matched without regard to case.
    Part(PathBuf, String),
    /// A pattern with `[` and nothing else a glob has: its brackets may be a folder's own name or a class.
    GlobOrPart(Rules, PathBuf, String),
}

impl Want {
    fn of(pattern: &str, start: &Path) -> Result<Want, String> {
        let part = || (start.to_path_buf(), pattern.to_lowercase());

        Ok(if pattern.contains(['*', '?', '{']) {
            Want::Glob(Rules::from_glob(start, pattern, FOLDS_CASE)?)
        } else if pattern.contains('[') {
            let (base, text) = part();

            Want::GlobOrPart(Rules::from_glob(start, pattern, FOLDS_CASE)?, base, text)
        } else {
            let (base, text) = part();

            Want::Part(base, text)
        })
    }

    fn accepts(&self, path: &Path, work: &mut Work<'_>) -> bool {
        let has = |base: &Path, text: &str| {
            path.strip_prefix(base)
                .unwrap_or(path)
                .to_string_lossy()
                .replace('\\', "/")
                .to_lowercase()
                .contains(text)
        };

        match self {
            Want::All => true,
            Want::Glob(rules) => rules.matches(path, false, work),
            Want::Part(base, text) => has(base, text),
            Want::GlobOrPart(rules, base, text) => {
                has(base, text) || rules.matches(path, false, work)
            }
        }
    }
}

struct Walk<'a> {
    roots: &'a [PathBuf],
    /// The approved folder the search lies in: what a name is judged relative to.
    root: &'a Path,
    cancel: &'a AtomicBool,
    started: Instant,
    visited: usize,
    left: Left,
    /// Everything that cut the search short, each once, in the order it happened.
    reasons: Vec<String>,
    /// The walk must end now (cancel, time, entries, enough results), as opposed to one folder being passed over.
    halted: bool,
    /// `.gitignore` rules of the folders from the approved folder down to the one being read.
    ignores: Vec<Rules>,
    /// `.gitignore` lines this reader could not use, and files it read only to their last whole line.
    rules_refused: usize,
    gitignores_cut: usize,
    /// What matching `.gitignore` rules has spent, and (apart, so that a hostile `.gitignore` cannot starve it) the model's own glob.
    work: Work<'a>,
    want_work: Work<'a>,
    want: Want,
}

impl<'a> Walk<'a> {
    fn new(roots: &'a [PathBuf], root: &'a Path, cancel: &'a AtomicBool, want: Want) -> Self {
        let started = Instant::now();

        Walk {
            roots,
            root,
            cancel,
            started,
            visited: 0,
            left: Left::default(),
            reasons: Vec::new(),
            halted: false,
            ignores: Vec::new(),
            rules_refused: 0,
            gitignores_cut: 0,
            work: Work::new(cancel, started + TIME),
            want_work: Work::new(cancel, started + TIME),
            want,
        }
    }

    /// Says why the search is incomplete (once).
    fn note(&mut self, why: String) {
        if !self.reasons.contains(&why) {
            self.reasons.push(why);
        }
    }

    fn halt(&mut self, why: String) {
        self.note(why);
        self.halted = true;
    }

    /// A cancel or the time limit, which also ends the reading of the files a walk found.
    fn out_of_time(&mut self) -> bool {
        if self.cancel.load(Ordering::SeqCst) {
            self.halt("the turn was cancelled".into());
        } else if self.started.elapsed() > TIME {
            self.halt(format!("the time limit ({} s) was reached", TIME.as_secs()));
        } else {
            return false;
        }

        true
    }

    /// Whether the walk must end now.
    fn out_of_budget(&mut self) -> bool {
        if self.visited > ENTRY_BUDGET {
            self.halt(entry_limit());
        }

        self.out_of_time() || self.halted
    }

    /// The `.gitignore` of `folder`, read through the confined open (a link is not followed): what is not UTF-8 is read
    /// lossily, and a file over the limit is read to its last whole line within it.
    fn gitignore_of(&mut self, folder: &Path) -> Option<Rules> {
        let file = fs::open_confined(self.roots, &folder.join(".gitignore")).ok()?;

        if !file.metadata().ok()?.is_file() {
            return None;
        }

        let mut bytes = Vec::new();

        file.take(GITIGNORE_BYTES + 1)
            .read_to_end(&mut bytes)
            .ok()?;

        if bytes.len() as u64 > GITIGNORE_BYTES {
            let whole = bytes[..GITIGNORE_BYTES as usize]
                .iter()
                .rposition(|&b| b == b'\n');

            bytes.truncate(whole.map_or(0, |at| at + 1));
            self.gitignores_cut += 1;
        }

        let rules = Rules::from_gitignore(folder, &String::from_utf8_lossy(&bytes), FOLDS_CASE);

        self.rules_refused += rules.refused;

        Some(rules)
    }

    /// The nearest `.gitignore` with a rule for the path decides.
    fn ignored(&mut self, path: &Path, is_dir: bool) -> bool {
        self.work.next_entry();

        for rules in self.ignores.iter().rev() {
            if let Some(listed) = rules.verdict(path, is_dir, &mut self.work) {
                return listed;
            }
        }

        false
    }

    /// Whether the call's own pattern (its glob, its part of a path) takes the file.
    fn wants(&mut self, path: &Path) -> bool {
        self.want_work.next_entry();

        self.want.accepts(path, &mut self.want_work)
    }

    /// Whether a name inside the approved folder is one a search never reads or lists.
    fn closed(&self, path: &Path) -> bool {
        closed_to_search(path.strip_prefix(self.root).unwrap_or(path))
    }

    /// The `.gitignore` files of the folders above `start`, down from the approved folder.
    fn load_ignores_above(&mut self, start: &Path) {
        let mut chain: Vec<PathBuf> = start
            .ancestors()
            .skip(1)
            .take_while(|folder| folder.starts_with(self.root))
            .map(Path::to_path_buf)
            .collect();

        chain.reverse();

        for folder in chain {
            if let Some(rules) = self.gitignore_of(&folder) {
                self.ignores.push(rules);
            }
        }
    }

    /// Collects the files below `folder` that the walk wants, name-sorted folder by folder, until `limit` are found.
    fn walk(&mut self, folder: &Path, depth: usize, files: &mut Vec<PathBuf>, limit: usize) {
        let Ok((mut entries, cut)) = fs::dir_entries(
            self.roots,
            folder,
            ENTRY_BUDGET.saturating_sub(self.visited),
        ) else {
            self.left.unreadable += 1;

            return;
        };

        if cut {
            // The folder lists in the volume's own order up to the limit, so the part that was left out is not a sorted tail.
            self.note(entry_limit());
        }

        entries.sort();

        let pushed = self
            .gitignore_of(folder)
            .map(|rules| self.ignores.push(rules));

        for (name, kind, _) in entries {
            self.visited += 1;

            if self.out_of_budget() {
                break;
            }

            let path = folder.join(&name);

            if kind == "symlink" {
                self.left.links += 1;
            } else if !matches!(kind, "file" | "dir") || name.contains('\0') {
                // A pipe or a device: not listed, not counted.
            } else if self.closed(&path) {
                self.left.secret += 1;
            } else if self.ignored(&path, kind == "dir") {
                self.left.ignored += 1;
            } else if kind == "dir" {
                if depth >= DEPTH {
                    // Only this folder is passed over; its siblings are still read.
                    self.note(format!("a folder deeper than {DEPTH} levels was skipped"));
                } else {
                    self.walk(&path, depth + 1, files, limit);
                }
            } else if self.wants(&path) {
                files.push(path);

                // One more than asked for, so that an exact fit is not reported as a cut.
                if files.len() >= limit {
                    self.halted = true;
                }
            }

            if self.halted {
                break;
            }
        }

        if pushed.is_some() {
            self.ignores.pop();
        }
    }

    /// What the walk left out and why it stopped, as the closing notes of a reply.
    fn notes(&self, searched: usize, verb: &str, limit: Option<&str>) -> String {
        let s = &self.left;
        let mut left_out = Vec::new();

        for (count, why) in [
            (s.secret, "names that look like secrets"),
            (s.links, "links"),
            (s.hard_linked, "files with more than one name"),
            (s.binary_or_large, "binary files or files over 1 MiB"),
            (
                s.long_lines,
                "lines too long for a pattern (search for them as plain text)",
            ),
            (s.unreadable, "unreadable"),
            (s.ignored, "listed by a .gitignore"),
        ] {
            if count > 0 {
                left_out.push(format!("{count} {why}"));
            }
        }

        let mut out = format!("[{searched} file(s) {verb}");

        if !left_out.is_empty() {
            out.push_str(&format!("; left out: {}", left_out.join(", ")));
        }

        out.push(']');

        let mut unapplied = Vec::new();

        if self.rules_refused > 0 {
            unapplied.push(format!(
                "{} .gitignore rule(s) are not applied (a pattern over 256 characters or with more than 6 *)",
                self.rules_refused
            ));
        }

        if self.gitignores_cut > 0 {
            unapplied.push(format!(
                "{} .gitignore file(s) over {} KiB were read only to their last whole line within that",
                self.gitignores_cut,
                GITIGNORE_BYTES / 1024
            ));
        }

        if self.work.hit {
            unapplied.push("matching .gitignore rules reached its work limit, so some rules were not applied to some entries".into());
        }

        if !unapplied.is_empty() {
            out.push_str(&format!(
                "\n[not all .gitignore rules applied: {}]",
                unapplied.join("; ")
            ));
        }

        let reasons: Vec<&str> = self
            .reasons
            .iter()
            .map(String::as_str)
            .chain(limit)
            .collect();

        if !reasons.is_empty() {
            out.push_str(&format!(
                "\n[the result is incomplete: {}; give a narrower path or glob]",
                reasons.join("; ")
            ));
        }

        out
    }
}

fn entry_limit() -> String {
    format!("the entry limit ({ENTRY_BUDGET}) was reached, so a folder listing was cut short")
}

/// Which limit ended a reply.
enum Limit {
    Results(usize),
    Bytes,
}

impl Limit {
    fn words(&self) -> String {
        match self {
            Limit::Results(count) => format!("the limit of {count} results was reached"),
            Limit::Bytes => format!(
                "the reply reached its size limit ({} KiB)",
                REPLY_BYTES / 1024
            ),
        }
    }
}

/// The lines of a reply, bounded in how many there are and in bytes, and which limit stopped it. `push` is only asked
/// when there is another line to add, so a limit is reported only when something was left out.
struct Reply {
    text: String,
    lines: usize,
    /// How many files have a line in it.
    files: usize,
    most: usize,
    ended_by: Option<Limit>,
}

impl Reply {
    fn new(most: usize) -> Self {
        Reply {
            text: String::new(),
            lines: 0,
            files: 0,
            most,
            ended_by: None,
        }
    }

    fn push(&mut self, line: &str) -> bool {
        if self.lines >= self.most {
            self.ended_by = Some(Limit::Results(self.most));
        } else if self.text.len() >= REPLY_BYTES {
            self.ended_by = Some(Limit::Bytes);
        } else {
            if !self.text.is_empty() {
                self.text.push('\n');
            }

            self.text.push_str(line);
            self.lines += 1;

            return true;
        }

        false
    }
}

/// The header, the lines and the closing notes of a reply, one under the other.
fn assemble(header: &str, lines: &str, notes: &str) -> String {
    [header, lines, notes]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// `text` cut to [`MATCH_LINE_CHARS`] characters around the character at `at`.
fn excerpt(text: &str, at: usize) -> String {
    let chars: Vec<char> = text.chars().collect();

    if chars.len() <= MATCH_LINE_CHARS {
        return text.to_owned();
    }

    let from = at
        .saturating_sub(MATCH_LINE_CHARS / 4)
        .min(chars.len() - MATCH_LINE_CHARS);
    let shown: String = chars[from..from + MATCH_LINE_CHARS].iter().collect();

    format!(
        "{}{shown}{}",
        if from > 0 { "…" } else { "" },
        if from + MATCH_LINE_CHARS < chars.len() {
            "…"
        } else {
            ""
        }
    )
}

/// The text of a candidate file, or `None` when it is not one to search: read through [`read_text`] (the gate every reader of
/// a shared folder uses, text, and no larger than a read takes). What is left out is counted.
fn open_text(walk: &mut Walk<'_>, path: &Path) -> Option<String> {
    match read_text(walk.roots, path) {
        Ok(read) if !read.too_long => return Some(read.text),
        Ok(_) | Err(Skip::Binary) => walk.left.binary_or_large += 1,
        Err(Skip::Unreadable | Skip::Refused(fs::Refusal::Open(_))) => walk.left.unreadable += 1,
        Err(Skip::Refused(fs::Refusal::NotAFile)) => {}
        Err(Skip::Refused(fs::Refusal::HardLinked)) => walk.left.hard_linked += 1,
        Err(Skip::Refused(fs::Refusal::Closed)) => walk.left.secret += 1,
    }

    None
}

/// The pattern of a call: text, not empty, without a NUL, of a bounded length.
fn pattern_of(input: &Value) -> Result<&str, String> {
    let pattern = text_arg(input, "pattern")?;

    if pattern.trim().is_empty()
        || pattern.contains('\0')
        || pattern.chars().count() > MAX_QUERY_CHARS
    {
        return Err(format!(
            "pattern is a non-empty text of at most {MAX_QUERY_CHARS} characters"
        ));
    }

    Ok(pattern)
}

/// How many results the call asked for, within the bounds.
fn most_results(input: &Value) -> usize {
    number_arg(input, "max_results")
        .unwrap_or(DEFAULT_HITS)
        .clamp(1, MAX_HITS)
}

/// What `search` looks for in one line.
enum Matcher {
    /// Plain text, taken as it is; case is folded by lower-casing the line when asked (the query already is).
    Text { wanted: String, fold: bool },
    /// A regular expression of the `regex` crate: linear time, no look-around or backreferences.
    Pattern(Regex),
}

impl Matcher {
    fn new(query: &str, fold: bool, regex: bool) -> Result<Matcher, String> {
        if regex {
            return Ok(Matcher::Pattern(compile(query, fold)?));
        }

        if query.contains(['\n', '\r']) {
            return Err("matching is per line: search for one line of text, not a text with a line break (search for its first or its longest line)".into());
        }

        Ok(Matcher::Text {
            wanted: if fold {
                query.to_lowercase()
            } else {
                query.to_owned()
            },
            fold,
        })
    }

    fn is_pattern(&self) -> bool {
        matches!(self, Matcher::Pattern(_))
    }

    /// The index, in characters of `line`, where its first match starts (in a lower-cased line, when text is folded).
    fn first(&self, line: &str) -> Option<usize> {
        match self {
            Matcher::Text { wanted, fold } => {
                let lowered = fold.then(|| line.to_lowercase());
                let haystack = lowered.as_deref().unwrap_or(line);
                let byte = haystack.find(wanted.as_str())?;

                Some(haystack[..byte].chars().count())
            }
            Matcher::Pattern(pattern) => pattern
                .find(line)
                .map(|found| line[..found.start()].chars().count()),
        }
    }
}

/// Whether a pattern spells a line break: a literal one, or `\n` or `\r` anywhere but inside a negated class, where it only says
/// what a character must not be. An odd number of negations around it counts as negated.
fn spells_line_break(query: &str) -> bool {
    let mut chars = query.chars();
    // One entry for each class that is open: whether it is negated.
    let mut classes: Vec<bool> = Vec::new();
    // Just after `[` or `[^`, where a `]` is a member and not the end.
    let mut first = false;

    while let Some(c) = chars.next() {
        match c {
            '\n' | '\r' => return true,
            '\\' => {
                let negated = classes.iter().filter(|negated| **negated).count() % 2 == 1;

                if matches!(chars.next(), Some('n' | 'r')) && !negated {
                    return true;
                }
            }
            '[' => {
                let negated = chars.as_str().starts_with('^');

                if negated {
                    chars.next();
                }

                classes.push(negated);

                first = true;

                continue;
            }
            ']' if !first => {
                classes.pop();
            }
            _ => {}
        }

        first = false;
    }

    false
}

/// A model's regular expression, or why it cannot be used, in one short line. A line break in it is refused rather than left to
/// match nothing: a line is what lies between two `\n`, and a `\r` at its end is dropped.
fn compile(query: &str, fold: bool) -> Result<Regex, String> {
    if spells_line_break(query) {
        return Err("matching is per line: a regular expression cannot match a line break (no \\n or \\r outside [^...]); match one line of the text".into());
    }

    RegexBuilder::new(query)
        .case_insensitive(fold)
        .size_limit(REGEX_SIZE_LIMIT)
        .dfa_size_limit(REGEX_DFA_LIMIT)
        .nest_limit(REGEX_NEST_LIMIT)
        .build()
        .map_err(|error| match error {
            regex::Error::Syntax(text) => {
                // The library's message draws the pattern under the error; only its last line says what is wrong.
                let reason = text
                    .lines()
                    .rev()
                    .find_map(|line| line.trim().strip_prefix("error: "))
                    .unwrap_or("it is not valid");

                format!("invalid regular expression: {reason:.200} (Rust regex syntax: no look-around, no backreferences)")
            }
            _ => format!(
                "the regular expression is too large (over {} KiB compiled): each Unicode \\w is large and about two fit, so write [A-Za-z0-9_]+ or (?-u:\\w)+ (ASCII only) for most of them, or use a smaller counted repeat",
                REGEX_SIZE_LIMIT / 1024
            ),
        })
}

/// The name, the description and the schema of `search` (or of `find_files`, when `find`), made from the constants the tools
/// are bound by, so the words and the limits cannot drift apart.
pub(super) fn spec(find: bool) -> (&'static str, &'static str, Value) {
    static TEXT: OnceLock<[String; 2]> = OnceLock::new();

    let text = TEXT.get_or_init(|| {
        let shared = format!(
            "Gives at most max_results (default {DEFAULT_HITS}, at most {MAX_HITS}) and at most {} KiB; the reply says which limit it reached, and what it left out (links, binary files, names that look like secrets, files a .gitignore lists), counted, never named. Files a .gitignore lists are left out ({} KiB of it is read; its rules are the common subset).",
            REPLY_BYTES / 1024,
            GITIGNORE_BYTES / 1024
        );

        let long = REGEX_LINE_BYTES / 1024;

        [
            format!("Finds text in the files of a folder: pattern is plain text on one line, or, with regex true, a regular expression matched per line (Rust syntax, for example \"foo|bar\" or \"\\bname\\b\"; no look-around, backreferences or line breaks; a line over {long} KiB is left out and counted, search it as plain text), matched case-sensitively unless ignore_case is true. Gives path:line: text for each match, each line cut to {MATCH_LINE_CHARS} characters around the match. path is a folder or a file (default: the working folder); glob limits it to file names (for example \"*.rs\" or \"src/**/*.{{ts,tsx}}\"). {shared}"),
            format!("Finds files by name below a folder (the working folder when no path is given). pattern is a glob when it holds * ? or {{ (for example \"*.test.ts\" or \"src/**/mod.rs\"; one level of {{a,b}}), else a part of the path matched without regard to case; a name with [ is read both ways. Gives paths that read_file takes. {shared}"),
        ]
    });

    let mut properties = json!({
        "pattern": { "type": "string", "maxLength": MAX_QUERY_CHARS },
        "path": { "type": "string" },
        "max_results": { "type": "integer", "minimum": 1, "maximum": MAX_HITS },
    });

    if !find {
        properties["glob"] = json!({ "type": "string" });
        properties["ignore_case"] = json!({ "type": "boolean" });
        properties["regex"] = json!({ "type": "boolean" });
    }

    (
        if find { "find_files" } else { "search" },
        &text[usize::from(find)],
        json!({ "type": "object", "properties": properties, "required": ["pattern"] }),
    )
}

/// What the person is shown for a call.
pub(super) fn title(find: bool, input: &Value) -> String {
    let pattern = input.get("pattern").and_then(Value::as_str).unwrap_or("");
    let path = input.get("path").and_then(Value::as_str).unwrap_or("");
    let shown: String = pattern.chars().take(60).collect();
    let regex = input.get("regex").and_then(Value::as_bool).unwrap_or(false);
    let verb = match (find, regex) {
        (true, _) => "Find files",
        (false, false) => "Search",
        (false, true) => "Search (regex)",
    };

    format!(
        "{verb} {shown:?}{}",
        if path.is_empty() {
            String::new()
        } else {
            format!(" in {path}")
        }
    )
}

impl Toolkit {
    /// Where a search starts: the approved folder it lies in, and the folder or file, both canonical and inside it.
    fn search_start(&self, ctx: &Ctx, input: &Value) -> Result<Target, String> {
        let raw = input.get("path").and_then(Value::as_str).unwrap_or("");

        self.resolve_read(ctx, raw, "search")
    }

    pub(super) fn search(
        &self,
        ctx: &Ctx,
        input: &Value,
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        let active = self.active()?;
        let query = pattern_of(input)?;

        let fold = input
            .get("ignore_case")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let matcher = Matcher::new(
            query,
            fold,
            input.get("regex").and_then(Value::as_bool).unwrap_or(false),
        )?;
        let most = most_results(input);
        let Target {
            cwd,
            root,
            path: start,
        } = self.search_start(ctx, input)?;
        let want = match input
            .get("glob")
            .and_then(Value::as_str)
            .filter(|glob| !glob.is_empty())
        {
            Some(glob) => Want::Glob(Rules::from_glob(&start, glob, FOLDS_CASE)?),
            None => Want::All,
        };
        let mut walk = Walk::new(&active.roots, &root, cancel, want);
        let mut files = Vec::new();

        if std::fs::metadata(&start).is_ok_and(|meta| meta.is_file()) {
            files.push(start);
        } else {
            walk.load_ignores_above(&start);
            walk.walk(&start, 0, &mut files, usize::MAX);
        }

        let (mut reply, mut searched) = (Reply::new(most), 0);

        for path in files {
            if walk.out_of_time() {
                break;
            }

            let Some(text) = open_text(&mut walk, &path) else {
                continue;
            };

            searched += 1;

            if !self.scan_file(&matcher, &mut walk, &cwd, &path, &text, &mut reply) {
                break;
            }
        }

        if walk.left.long_lines > 0 {
            walk.note(format!(
                "{} line(s) over {} KiB were not matched",
                walk.left.long_lines,
                REGEX_LINE_BYTES / 1024
            ));
        }

        let header = if reply.lines == 0 && walk.left.long_lines > 0 {
            "no matches in the lines that were searched".to_owned()
        } else if reply.lines == 0 {
            "no matches".to_owned()
        } else {
            format!("{} match(es) in {} file(s)", reply.lines, reply.files)
        };
        let ended = reply.ended_by.as_ref().map(Limit::words);

        Ok(assemble(
            &header,
            &reply.text,
            &walk.notes(searched, "searched", ended.as_deref()),
        ))
    }

    /// Adds the matching lines of one file's `text` to `reply`. False when the search must end: the reply is full, or a
    /// cancel or the time limit came while the lines were read.
    fn scan_file(
        &self,
        matcher: &Matcher,
        walk: &mut Walk<'_>,
        cwd: &Path,
        path: &Path,
        text: &str,
        reply: &mut Reply,
    ) -> bool {
        // A pattern is matched against what the model may see: a held key is removed from the whole text first, so a match
        // shows the key's characters to no one (the marker that replaces it can be matched; plain text is matched as it
        // always was). A key with line breaks in it leaves as many, so the lines below keep their numbers.
        let scrubbed = (matcher.is_pattern() && self.scrubber.reach() > 0)
            .then(|| self.scrubber.scrub_keeping_lines(text));
        let text = scrubbed.as_deref().unwrap_or(text);
        // A file that ends in a line break has no empty line after it, and an empty file has no line at all.
        if matcher.is_pattern() && text.is_empty() {
            return true;
        }

        let text = if matcher.is_pattern() {
            text.strip_suffix('\n').unwrap_or(text)
        } else {
            text
        };

        let mut matched = false;
        let (mut lines_since, mut bytes_since) = (0, 0);

        for (number, line) in text.split('\n').enumerate() {
            if lines_since >= LINES_PER_CHECK || bytes_since >= BYTES_PER_CHECK {
                if walk.out_of_time() {
                    return false;
                }

                (lines_since, bytes_since) = (0, 0);
            }

            if matcher.is_pattern() && line.len() > REGEX_LINE_BYTES {
                walk.left.long_lines += 1;

                continue;
            }

            lines_since += 1;
            bytes_since += line.len();

            let line = line.trim_end_matches('\r');
            let Some(at) = matcher.first(line) else {
                continue;
            };
            // Held keys are removed before the line is cut, so none can straddle the cut. A lower-cased line can differ in
            // length from the original, and removing a key changes it: the index only has to stay within the line.
            let clean = self.scrubber.scrub(line);
            let trimmed = clean.trim_start();
            let at = at.saturating_sub(clean.chars().count() - trimmed.chars().count());
            let shown = format!(
                "{}:{}: {}",
                shown_path(cwd, path),
                number + 1,
                excerpt(trimmed, at)
            );

            if !reply.push(&shown) {
                return false;
            }

            if !std::mem::replace(&mut matched, true) {
                reply.files += 1;
            }
        }

        true
    }

    pub(super) fn find_files(
        &self,
        ctx: &Ctx,
        input: &Value,
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        let active = self.active()?;
        let pattern = pattern_of(input)?.trim();
        let most = most_results(input);
        let Target {
            cwd,
            root,
            path: start,
        } = self.search_start(ctx, input)?;

        if !start.is_dir() {
            return Err("path is a file; find_files looks in a folder".into());
        }

        let mut walk = Walk::new(&active.roots, &root, cancel, Want::of(pattern, &start)?);
        let mut files = Vec::new();

        walk.load_ignores_above(&start);
        // One more than asked for: whether there was one more is what says the list was cut.
        walk.walk(&start, 0, &mut files, most + 1);

        let mut reply = Reply::new(most);

        for path in &files {
            if !reply.push(&shown_path(&cwd, path)) {
                break;
            }
        }

        let ended = reply.ended_by.as_ref().map(Limit::words);
        let header = if reply.lines == 0 {
            "no files".to_owned()
        } else {
            format!("{} file(s)", reply.lines)
        };

        Ok(assemble(
            &header,
            &reply.text,
            &walk.notes(reply.lines, "found", ended.as_deref()),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_specs_are_made_from_the_limits_the_tools_are_bound_by() {
        for find in [false, true] {
            let (name, description, schema) = spec(find);
            let results = &schema["properties"]["max_results"];

            assert_eq!(name, if find { "find_files" } else { "search" });
            assert_eq!(results["maximum"], MAX_HITS);
            assert_eq!(
                schema["properties"]["pattern"]["maxLength"],
                MAX_QUERY_CHARS
            );
            assert!(
                description.contains(&format!("default {DEFAULT_HITS}, at most {MAX_HITS}")),
                "{description}"
            );
            assert!(
                description.contains(&format!("{} KiB", REPLY_BYTES / 1024)),
                "{description}"
            );
            assert_eq!(schema["properties"].get("glob").is_some(), !find);
            assert_eq!(schema["properties"].get("regex").is_some(), !find);
            assert_eq!(description.contains("regex"), !find, "{description}");
        }

        assert!(spec(false)
            .1
            .contains(&format!("{MATCH_LINE_CHARS} characters")));
    }

    #[test]
    fn a_regular_expression_compiles_within_its_limits_and_its_errors_are_one_line() {
        for fine in [
            r"\bname\b",
            "foo|bar",
            r"^\s*fn\s+\w+",
            r"(a|b){1,20}",
            "(?i)é+",
        ] {
            assert!(compile(fine, false).is_ok(), "{fine}");
        }

        for (bad, says) in [
            ("(a", "unclosed group"),
            (r"\p{Greek}", "not found"),
            (r"(\w{1,200}){1,200}", "too large"),
            (r"a\nb", "per line"),
        ] {
            let error = compile(bad, false).unwrap_err();

            assert!(
                error.contains(says) && !error.contains('\n'),
                "{bad}: {error}"
            );
        }
    }

    #[test]
    fn the_text_matcher_finds_where_the_line_was_searched_and_the_pattern_where_the_line_is() {
        let text = Matcher::new("ÉCOLE", true, false).unwrap();
        let pattern = Matcher::new("é+cole", false, true).unwrap();

        // Characters, not bytes, and in the lower-cased line for folded text.
        assert_eq!(text.first("la école"), Some(3));
        assert_eq!(pattern.first("la école"), Some(3));
        assert_eq!(text.first("la ecole"), None);
        assert!(Matcher::new("a\nb", false, false).is_err());
    }

    fn kit(held: &[&str]) -> std::sync::Arc<Toolkit> {
        let root = std::env::temp_dir();
        let policy = crate::agent_policy::AgentPolicy::parse(
            &json!({ "roots": [root], "dataDir": null }).to_string(),
        )
        .unwrap();

        Toolkit::new(
            policy.resolve(),
            crate::agent::Scrubber::new(held.iter().map(|value| (*value).to_owned())),
        )
    }

    #[test]
    fn a_cancel_is_seen_between_the_lines_of_one_file() {
        let (roots, root) = (Vec::new(), PathBuf::from("/w"));
        let text = "hit\n".repeat(1000);

        for (cancelled, lines) in [(false, 1000), (true, LINES_PER_CHECK)] {
            let cancel = AtomicBool::new(cancelled);
            let mut walk = Walk::new(&roots, &root, &cancel, Want::All);
            let mut reply = Reply::new(2000);
            let matcher = Matcher::new("hit", false, true).unwrap();
            let more = kit(&[]).scan_file(
                &matcher,
                &mut walk,
                &root,
                Path::new("/w/a.txt"),
                &text,
                &mut reply,
            );

            // Uncancelled, every line is read; cancelled, the scan stops at the first check, after 256 lines.
            assert_eq!(reply.lines, lines, "cancelled: {cancelled}");
            assert_eq!(more, !cancelled);
            assert_eq!(walk.reasons.is_empty(), !cancelled);
        }
    }

    /// The lines a scan of `text` adds to a reply, with the walk it used.
    fn scanned(text: &str, pattern: &str, cancelled: bool) -> (String, usize) {
        scanned_as(text, pattern, cancelled, true)
    }

    fn scanned_as(text: &str, pattern: &str, cancelled: bool, regex: bool) -> (String, usize) {
        let (roots, root) = (Vec::new(), PathBuf::from("/w"));
        let cancel = AtomicBool::new(cancelled);
        let mut walk = Walk::new(&roots, &root, &cancel, Want::All);
        let mut reply = Reply::new(5000);

        kit(&[]).scan_file(
            &Matcher::new(pattern, false, regex).unwrap(),
            &mut walk,
            &root,
            Path::new("/w/a.txt"),
            text,
            &mut reply,
        );

        (reply.text, walk.left.long_lines)
    }

    #[test]
    fn a_cancel_is_seen_after_a_few_long_lines_and_not_only_after_many_lines() {
        // 60 lines of 5,000 bytes: the bytes matched, not the number of lines, end the scan, after one of them.
        let text = format!("{}\n", "a".repeat(5000)).repeat(60);

        assert_eq!(scanned(&text, "a", true).0.lines().count(), 1);
        assert_eq!(scanned(&text, "a", false).0.lines().count(), 60);
    }

    #[test]
    fn a_cancel_is_seen_in_a_plain_search_between_lines_and_after_so_many_bytes() {
        let short = "hit\n".repeat(1000);

        assert_eq!(
            scanned_as(&short, "hit", false, false).0.lines().count(),
            1000
        );
        assert_eq!(
            scanned_as(&short, "hit", true, false).0.lines().count(),
            LINES_PER_CHECK
        );

        // 2,048-byte lines: the second one brings the bytes matched to 4,096, so the scan ends before the third.
        let wide = format!("hit{}\n", "x".repeat(2045)).repeat(60);

        assert_eq!(scanned_as(&wide, "hit", true, false).0.lines().count(), 2);
        assert_eq!(scanned_as(&wide, "hit", true, true).0.lines().count(), 2);
    }

    #[test]
    fn the_limits_on_a_pattern_are_those_measured() {
        // Two Unicode `\w` compile and three do not: this is what 128 KiB is, and 64 or 256 KiB would change one of them.
        assert!(compile(r"\b\w+\b\s*=\s*\w+", false).is_ok());

        let error = compile(r"\w+\.\w+\.\w+", false).unwrap_err();

        assert!(
            error.contains("too large") && error.contains("[A-Za-z0-9_]+"),
            "{error}"
        );
        assert!(!error.contains('\n'));

        // What the error suggests compiles, for the patterns it is given for.
        for fine in [
            r"[A-Za-z0-9_]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_]+",
            r"(?-u:\w)+\.(?-u:\w)+\.(?-u:\w)+",
            r"fn\s+(?-u:\w)+\((?-u:\w)+:\s*(?-u:\w)+\)",
        ] {
            assert!(compile(fine, false).is_ok(), "{fine}");
        }
    }

    #[test]
    fn a_held_key_with_line_breaks_in_it_leaves_the_line_numbers_below_it_as_they_were() {
        let held = "sk-test-line-one\nsk-test-line-two";
        let text = format!("first\n{held}\nneedle\n");
        let kit = kit(&[held]);
        let (roots, root, cancel) = (Vec::new(), PathBuf::from("/w"), AtomicBool::new(false));

        for regex in [false, true] {
            let mut walk = Walk::new(&roots, &root, &cancel, Want::All);
            let mut reply = Reply::new(10);

            kit.scan_file(
                &Matcher::new("needle", false, regex).unwrap(),
                &mut walk,
                &root,
                Path::new("/w/a.txt"),
                &text,
                &mut reply,
            );

            assert_eq!(reply.text, "a.txt:4: needle", "regex: {regex}");
        }
    }

    #[test]
    fn a_line_too_long_for_a_pattern_is_left_out_and_counted_and_only_for_a_pattern() {
        let long = "abc dé ".repeat(REGEX_LINE_BYTES / 6);
        let text = format!(
            "short q\n{long} q\nat the limit {} q\nlast q\n",
            "x".repeat(REGEX_LINE_BYTES - 15)
        );

        let (shown, left) = scanned(&text, r"\bq", false);

        assert_eq!(left, 1, "{shown}");
        assert_eq!(
            shown
                .lines()
                .map(|line| line.split_once(": ").unwrap().0)
                .collect::<Vec<_>>(),
            ["a.txt:1", "a.txt:3", "a.txt:4"]
        );
        assert!(
            Matcher::new("q", false, false)
                .unwrap()
                .first(&long)
                .is_none()
                && Matcher::new(" q", false, false)
                    .unwrap()
                    .first(&format!("{long} q"))
                    .is_some()
        );
    }

    #[test]
    fn a_file_has_no_line_after_its_last_line_break_and_an_empty_file_has_none_for_a_pattern() {
        assert_eq!(scanned("one\ntwo\n", r"^\s*$", false).0, "");
        assert_eq!(scanned("", r"^\s*$", false).0, "");
        assert_eq!(scanned("one\n\ntwo", r"^\s*$", false).0, "a.txt:2: ");
        assert_eq!(scanned("\n", r"^$", false).0, "a.txt:1: ");
        assert_eq!(scanned("one\r\ntwo\r\n", r"two$", false).0, "a.txt:2: two");
    }

    #[test]
    fn a_line_break_is_refused_in_a_pattern_unless_a_negated_class_only_says_a_character_is_not_one(
    ) {
        for refused in [
            r"a\nb",
            r"a\rb",
            "a\nb",
            "[\\n]",
            r"[\r\n]",
            r"[^a]\n",
            r"a[^\n]\n",
            r"\\\n",
            r"\[\n\]",
        ] {
            assert!(spells_line_break(refused), "{refused}");
        }

        for allowed in [
            r#"[^"\n]*"#,
            r"[^\r\n]+",
            r"[^\n]",
            r"[^]\n]+",
            r"[^[\n]]",
            r"a\\nb",
            r"[a-z]+\d",
        ] {
            assert!(!spells_line_break(allowed), "{allowed}");
        }
    }

    #[test]
    fn a_pattern_is_matched_on_text_without_a_held_key_and_plain_text_as_it_always_was() {
        let held = format!("sk-test-held-key-{}", "0123456789");
        let (roots, root, cancel) = (Vec::new(), PathBuf::from("/w"), AtomicBool::new(false));
        let text = format!("TOKEN={held}\nplain line\n");
        let kit = kit(&[held.as_str()]);
        let scan = |pattern: &str, regex: bool| {
            let mut walk = Walk::new(&roots, &root, &cancel, Want::All);
            let mut reply = Reply::new(10);

            kit.scan_file(
                &Matcher::new(pattern, false, regex).unwrap(),
                &mut walk,
                &root,
                Path::new("/w/a.txt"),
                &text,
                &mut reply,
            );

            reply.text
        };

        // What only the key spells is not there for a pattern, so it cannot be found a character at a time.
        for pattern in [
            r"held-key-\d+",
            r"sk-test-held-key-01234[5-9]",
            r"^TOKEN=sk-",
        ] {
            assert_eq!(scan(pattern, true), "", "{pattern}");
        }

        assert!(scan(r"^TOKEN=\[secret removed\]$", true).contains("TOKEN=[secret removed]"));
        assert!(scan(r"plain\s+line", true).contains("plain line"));
        // Plain text is matched on the line as it is (its shown text is scrubbed), as before this argument.
        assert!(scan("sk-test-held-key-01234", false).contains("TOKEN=[secret removed]"));
    }

    #[test]
    fn every_reason_noted_is_kept_once_and_all_are_in_the_notes() {
        let (roots, root, cancel) = (Vec::new(), PathBuf::from("/w"), AtomicBool::new(false));
        let mut walk = Walk::new(&roots, &root, &cancel, Want::All);

        walk.note("first".into());
        walk.note("second".into());
        walk.note("first".into());

        let notes = walk.notes(0, "searched", Some("third"));

        assert!(
            notes.contains("the result is incomplete: first; second; third;"),
            "{notes}"
        );
    }

    #[test]
    fn a_reply_says_which_limit_ended_it_and_only_when_something_was_left_out() {
        let mut reply = Reply::new(2);

        assert!(reply.push("a") && reply.push("b") && reply.ended_by.is_none());
        assert!(!reply.push("c"));
        assert!(matches!(reply.ended_by, Some(Limit::Results(2))));

        let mut bytes = Reply::new(100);

        assert!(bytes.push(&"x".repeat(REPLY_BYTES)));
        assert!(!bytes.push("more"));
        assert!(matches!(bytes.ended_by, Some(Limit::Bytes)));
    }
}
