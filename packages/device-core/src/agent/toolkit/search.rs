//! `search` (text in files) and `find_files` (file names): in-process, no shell, bounded, and confined as the read tools are.
//!
//! One walk serves both. It goes through [`fs::dir_entries`] (every folder opened below the approved root without
//! following a link), skips links, names and paths [`closed_to_search`] (secret-looking names, so `.git` too), and what a
//! `.gitignore` of the folders it passes through lists (the subset of [`super::gitignore`], read through the confined open,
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

use serde_json::{json, Value};

use super::gitignore::{Rules, Work};
use super::{number_arg, text_arg, Toolkit};
use crate::agent::secrets::{closed_to_search, looks_secret};
use crate::agent::tools::Ctx;
use crate::fs::{self, FOLDS_CASE};
use crate::winpath::plain;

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

/// What a walk left out, by reason: counts only, never a name.
#[derive(Default)]
struct Left {
    secret: usize,
    links: usize,
    unreadable: usize,
    hard_linked: usize,
    binary_or_large: usize,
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
    most: usize,
    ended_by: Option<Limit>,
}

impl Reply {
    fn new(most: usize) -> Self {
        Reply {
            text: String::new(),
            lines: 0,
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

/// The text of a candidate file, or `None` when it is not one to search: through the gate every reader of a shared folder
/// uses, then text (no NUL anywhere, as `fs::read_text` judges) and no larger than a read takes. What is left out is counted.
fn open_text(walk: &mut Walk<'_>, path: &Path) -> Option<String> {
    let mut file = match fs::open_regular(walk.roots, path, &closed_to_search) {
        Ok(file) => file,
        Err(refusal) => {
            match refusal {
                fs::Refusal::Open(_) => walk.left.unreadable += 1,
                fs::Refusal::NotAFile => {}
                fs::Refusal::HardLinked => walk.left.hard_linked += 1,
                fs::Refusal::Closed => walk.left.secret += 1,
            }

            return None;
        }
    };
    let mut bytes = Vec::new();

    if file
        .by_ref()
        .take(fs::MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        walk.left.unreadable += 1;

        return None;
    }

    if bytes.len() as u64 > fs::MAX_FILE_BYTES || bytes.contains(&0) {
        walk.left.binary_or_large += 1;

        return None;
    }

    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// A path for the model: relative to the session's folder (what `read_file` takes), else in full.
pub(super) fn shown_path(cwd: &Path, path: &Path) -> String {
    let shown = path
        .strip_prefix(cwd)
        .map_or_else(|_| plain(path), Path::to_path_buf);

    shown.to_string_lossy().replace('\\', "/")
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

        [
            format!("Finds text in the files of a folder: pattern is plain text on one line (not a regular expression), matched case-sensitively unless ignore_case is true. Gives path:line: text for each match, each line cut to {MATCH_LINE_CHARS} characters around the match. path is a folder or a file (default: the working folder); glob limits it to file names (for example \"*.rs\" or \"src/**/*.{{ts,tsx}}\"). {shared}"),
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
    let verb = if find { "Find files" } else { "Search" };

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
    fn search_start(
        &self,
        ctx: &Ctx,
        input: &Value,
    ) -> Result<(PathBuf, PathBuf, PathBuf), String> {
        let active = self.active()?;
        let cwd = self.working(ctx)?;
        let raw = input.get("path").and_then(Value::as_str).unwrap_or("");
        let start = fs::resolve_existing(&Self::absolute(&cwd, raw)?, &active.roots)?;
        let root = active
            .roots
            .iter()
            .find(|root| start.starts_with(root))
            .cloned()
            .ok_or("the path is outside the approved folders")?;

        if closed_to_search(start.strip_prefix(&root).unwrap_or(&start)) {
            return Err("search never reads or lists files that look like they hold secrets; read such a file with read_file, which asks the person first".into());
        }

        Ok((cwd, root, start))
    }

    /// Whether the person is asked before this call: when the folder it starts in is one `read_file` would ask about, as
    /// written and as the real path it leads to. Below the approved folder, names that look like secrets are left out and
    /// need no question (a project under a folder called `gcloud` is searched after one).
    pub(super) fn search_asks(&self, ctx: &Ctx, input: &Value) -> bool {
        let Ok(cwd) = self.working(ctx) else {
            return false;
        };
        let raw = input.get("path").and_then(Value::as_str).unwrap_or("");
        let Ok(asked) = Self::absolute(&cwd, raw) else {
            return false;
        };
        let asked = PathBuf::from(asked);

        // A folder is asked about when what lies inside it would be (`gcloud` and `.aws` hold secrets by being the folder).
        let asks = |path: &Path| looks_secret(path) || looks_secret(&path.join("x"));

        asks(&asked) || std::fs::canonicalize(&asked).is_ok_and(|real| asks(&real))
    }

    pub(super) fn search(
        &self,
        ctx: &Ctx,
        input: &Value,
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        let active = self.active()?;
        let query = pattern_of(input)?;

        if query.contains(['\n', '\r']) {
            return Err("matching is per line: search for one line of text, not a text with a line break (search for its first or its longest line)".into());
        }

        let fold = input
            .get("ignore_case")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let most = most_results(input);
        let (cwd, root, start) = self.search_start(ctx, input)?;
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

        let wanted = if fold {
            query.to_lowercase()
        } else {
            query.to_owned()
        };
        let (mut reply, mut matching_files, mut searched) = (Reply::new(most), 0, 0);

        'files: for path in files {
            if walk.out_of_time() {
                break;
            }

            let Some(text) = open_text(&mut walk, &path) else {
                continue;
            };

            searched += 1;

            let mut matched = false;

            for (number, line) in text.split('\n').enumerate() {
                let line = line.trim_end_matches('\r');
                let lowered = fold.then(|| line.to_lowercase());
                let haystack = lowered.as_deref().unwrap_or(line);
                let Some(byte) = haystack.find(&wanted) else {
                    continue;
                };
                // Held keys are removed before the line is cut, so none can straddle the cut. A lower-cased line can differ in
                // length from the original, and removing a key changes it: the index only has to stay within the line.
                let clean = self.scrubber.scrub(line);
                let trimmed = clean.trim_start();
                let at = haystack[..byte].chars().count();
                let at = at.saturating_sub(clean.chars().count() - trimmed.chars().count());
                let shown = format!(
                    "{}:{}: {}",
                    shown_path(&cwd, &path),
                    number + 1,
                    excerpt(trimmed, at)
                );

                if !reply.push(&shown) {
                    break 'files;
                }

                if !std::mem::replace(&mut matched, true) {
                    matching_files += 1;
                }
            }
        }

        let header = if reply.lines == 0 {
            "no matches".to_owned()
        } else {
            format!("{} match(es) in {matching_files} file(s)", reply.lines)
        };
        let ended = reply.ended_by.as_ref().map(Limit::words);

        Ok(assemble(
            &header,
            &reply.text,
            &walk.notes(searched, "searched", ended.as_deref()),
        ))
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
        let (cwd, root, start) = self.search_start(ctx, input)?;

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
        }

        assert!(spec(false)
            .1
            .contains(&format!("{MATCH_LINE_CHARS} characters")));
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
