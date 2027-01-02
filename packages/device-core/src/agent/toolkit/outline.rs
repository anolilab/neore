//! `outline`: the declarations of one file (functions, types, headings) with their line numbers, so the model can find its
//! way in a long file before it reads a part of it.
//!
//! Line rules, no parser: a line is a declaration when it starts with a keyword its language declares with, at an indentation
//! where declarations live. That is a guide, not a proof: a declaration inside a string or a comment, or one in an unusual
//! layout, can be shown or missed, and the reply says so. Rust, Python, TypeScript/JavaScript and Markdown are covered; any
//! other file is refused with the way to read it.
//!
//! An outline shows lines of a file, so it holds to what `search` holds to ([`Toolkit::resolve_read`]): approved folders only,
//! never a name that looks like it holds secrets (refused outright, not asked about), one regular text file read through
//! [`read_text`], bounded in bytes read, declarations shown, width of a line and bytes of the reply. A line is scrubbed of held
//! keys BEFORE it is cut, so none can straddle the cut. It records nothing a write could rely on.

use std::path::Path;
use std::sync::OnceLock;

use serde_json::{json, Value};

use super::confined::{read_text, shown_path, Skip, Target};
use super::{line_count, text_arg, Toolkit};
use crate::agent::tools::Ctx;
use crate::fs;

/// The most declarations shown, the longest line shown whole (characters) and the most bytes of the reply.
const MAX_ITEMS: usize = 300;
const LINE_CHARS: usize = 120;
const REPLY_BYTES: usize = 16 * 1024;

/// The name, the description and the schema of `outline`, made from the limits it is bound by.
pub(super) fn spec() -> (&'static str, &'static str, Value) {
    static TEXT: OnceLock<String> = OnceLock::new();

    let text = TEXT.get_or_init(|| {
        format!("Lists the declarations of one file with their line numbers (functions, types, headings) for Rust, Python, TypeScript/JavaScript and Markdown, so you can read just the part you need with read_file offset and limit. It is found by line, not parsed: Rust and Python methods are listed, the methods of a TypeScript or JavaScript class are not (only what starts a line), and a declaration in a string or a comment can be shown. At most {MAX_ITEMS} declarations and {} KiB, each line cut after {LINE_CHARS} characters; only the first {} MiB of a file is read. It refuses files that look like they hold secrets and binary files.", REPLY_BYTES / 1024, fs::MAX_FILE_BYTES / (1024 * 1024))
    });

    (
        "outline",
        text.as_str(),
        json!({ "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] }),
    )
}

/// What the person is shown for a call.
pub(super) fn title(input: &Value) -> String {
    format!(
        "Outline {}",
        input.get("path").and_then(Value::as_str).unwrap_or("")
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Language {
    Rust,
    Python,
    Script,
    Markdown,
}

impl Language {
    fn of(path: &Path) -> Option<(Language, &'static str)> {
        let extension = path.extension()?.to_string_lossy().to_ascii_lowercase();

        Some(match extension.as_str() {
            "rs" => (Language::Rust, "Rust"),
            "py" | "pyi" => (Language::Python, "Python"),
            "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" => {
                (Language::Script, "TypeScript/JavaScript")
            }
            "md" | "markdown" => (Language::Markdown, "Markdown"),
            _ => return None,
        })
    }
}

/// How a language's declarations are told: the words that may come before the keyword, how deep a line may be indented
/// (a tab counts four columns), the keywords that declare, and the bindings (`const`, `let`, `var`) that declare only when
/// exported or when they bind a function.
///
/// Indentation stands for depth, and that is all it knows: the limit lets through the items of a module and of an `impl` or a
/// class body (four or eight columns) and with them anything of that depth in the body of a top-level function, a nested
/// `fn` or `const` at four columns for one; what is deeper is left out.
struct Rules {
    visibility: bool,
    qualifiers: &'static [&'static str],
    max_indent: usize,
    starts: &'static [&'static str],
    bindings: &'static [&'static str],
}

const RUST: Rules = Rules {
    visibility: true,
    qualifiers: &["async", "unsafe", "default", "extern \"C\""],
    max_indent: 8,
    starts: &[
        "fn ",
        "struct ",
        "enum ",
        "trait ",
        "impl ",
        "impl<",
        "mod ",
        "type ",
        "const ",
        "static ",
        "union ",
        "macro_rules!",
    ],
    bindings: &[],
};

const PYTHON: Rules = Rules {
    visibility: false,
    qualifiers: &["async"],
    max_indent: 4,
    starts: &["def ", "class "],
    bindings: &[],
};

/// Only what starts a line at the left margin: the methods of a class are not listed.
const SCRIPT: Rules = Rules {
    visibility: false,
    qualifiers: &["export", "default", "declare", "abstract", "async"],
    max_indent: 0,
    starts: &[
        "function ",
        "function*",
        "class ",
        "interface ",
        "type ",
        "enum ",
        "namespace ",
        "module ",
    ],
    bindings: &["const ", "let ", "var "],
};

/// The leading width of a line, a tab counting four.
fn indent(line: &str) -> usize {
    line.chars()
        .take_while(|c| matches!(c, ' ' | '\t'))
        .map(|c| if c == '\t' { 4 } else { 1 })
        .sum()
}

/// `text` without any of the words in `words` at its start, each followed by a space, as often as they come.
fn without_words<'a>(mut text: &'a str, words: &[&str]) -> &'a str {
    'again: loop {
        for word in words {
            if let Some(rest) = text
                .strip_prefix(word)
                .and_then(|rest| rest.strip_prefix(' '))
            {
                text = rest.trim_start();

                continue 'again;
            }
        }

        return text;
    }
}

fn starts_with_any(text: &str, starts: &[&str]) -> bool {
    starts.iter().any(|start| text.starts_with(start))
}

impl Rules {
    fn declares(&self, line: &str) -> bool {
        if indent(line) > self.max_indent {
            return false;
        }

        let mut text = line.trim_start();

        // `pub(crate)` and the other forms of visibility before the keyword.
        if self.visibility {
            text = match text.strip_prefix("pub") {
                Some(rest) if rest.starts_with('(') => rest
                    .split_once(')')
                    .map_or("", |(_, rest)| rest.trim_start()),
                Some(rest) if rest.starts_with(' ') => rest.trim_start(),
                _ => text,
            };
        }

        let text = without_words(text, self.qualifiers);

        starts_with_any(text, self.starts)
            || (starts_with_any(text, self.bindings)
                && (line.starts_with("export") || line.contains("=>") || line.contains("function")))
    }
}

/// The fence a Markdown line opens or closes: its character and its length, when it is one. A backtick fence's info string
/// cannot hold a backtick, so a line like ```` ```npm install``` ```` (a code span) is no fence.
fn fence_of(line: &str) -> Option<(char, usize)> {
    let text = line.trim_start();
    let mark = text.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let length = text.chars().take_while(|c| *c == mark).count();
    let opens_ok = mark == '~' || !text[length..].contains('`');

    (length >= 3 && indent(line) <= 3 && opens_ok).then_some((mark, length))
}

/// A heading, `#` to `######` and a space, indented at most three; an empty one is not shown.
fn heading(line: &str) -> bool {
    let text = line.trim_start();
    let hashes = text.chars().take_while(|c| *c == '#').count();

    indent(line) <= 3
        && (1..=6).contains(&hashes)
        && text[hashes..].starts_with([' ', '\t'])
        && !text[hashes..].trim().is_empty()
}

/// The headings of a Markdown text, outside code fences and outside a YAML block at the top (its `#` lines are comments).
fn markdown_headings(text: &str) -> Vec<(usize, String)> {
    let mut lines = text.lines();
    let mut front_matter = lines.next().is_some_and(|line| line.trim_end() == "---")
        && lines.any(|line| line.trim_end() == "---");
    let mut fence: Option<(char, usize)> = None;
    let mut found = Vec::new();

    for (index, line) in text.split('\n').enumerate() {
        let line = line.trim_end();

        if front_matter {
            front_matter = index == 0 || line != "---";
        } else if let Some((mark, length)) = fence_of(line) {
            fence = match fence {
                None => Some((mark, length)),
                // A closing fence is the same mark, at least as long, with nothing after it.
                Some((open, from)) if open == mark && length >= from => {
                    (!line.trim_start().trim_start_matches(mark).trim().is_empty())
                        .then_some((open, from))
                }
                keep => keep,
            };
        } else if fence.is_none() && heading(line) {
            found.push((index + 1, line.to_owned()));
        }
    }

    found
}

/// The declarations of `text`: `(line number, line)` for each. A leading byte-order mark is not part of the first line.
fn declarations(language: Language, text: &str) -> Vec<(usize, String)> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let rules = match language {
        Language::Markdown => return markdown_headings(text),
        Language::Rust => &RUST,
        Language::Python => &PYTHON,
        Language::Script => &SCRIPT,
    };

    text.split('\n')
        .enumerate()
        .map(|(index, line)| (index + 1, line.trim_end()))
        .filter(|(_, line)| rules.declares(line))
        .map(|(number, line)| (number, line.to_owned()))
        .collect()
}

/// `line` cut to [`LINE_CHARS`] characters, with a sign when it was.
fn cut(line: &str) -> String {
    if line.chars().count() > LINE_CHARS {
        format!("{}…", line.chars().take(LINE_CHARS).collect::<String>())
    } else {
        line.to_owned()
    }
}

/// Why a file that could not be read for an outline was not.
fn why(skip: &Skip) -> &'static str {
    match skip {
        Skip::Refused(fs::Refusal::NotAFile) => "is not a regular file; use list for a folder",
        Skip::Refused(fs::Refusal::HardLinked) => {
            "has more than one name (a hard link), which outline does not read"
        }
        Skip::Refused(fs::Refusal::Closed) => {
            "looks like it holds secrets, which outline never reads"
        }
        Skip::Binary => "is a binary file, which has no outline",
        Skip::Refused(fs::Refusal::Open(_)) | Skip::Unreadable => "cannot be read",
    }
}

impl Toolkit {
    pub(super) fn outline(&self, ctx: &Ctx, input: &Value) -> Result<String, String> {
        let active = self.active()?;
        let Target { cwd, path, .. } =
            self.resolve_read(ctx, text_arg(input, "path")?, "outline")?;
        let shown = shown_path(&cwd, &path);
        let Some((language, label)) = Language::of(&path) else {
            return Err(format!(
                "{shown}: no outline for this kind of file (Rust, Python, TypeScript/JavaScript and Markdown have one); use read_file with offset and limit"
            ));
        };
        let read =
            read_text(&active.roots, &path).map_err(|skip| format!("{shown}: {}", why(&skip)))?;
        // The first MiB of a longer file may end inside a held key, whose half no scrub of a line can see: it goes.
        let text = if read.too_long {
            self.scrubber.without_cut_value(&read.text)
        } else {
            &read.text
        };
        let found = declarations(language, text);
        let mut out = format!(
            "{shown}: {} lines, {label}, {} declaration(s) (found by line, not parsed: one in an unusual layout can be missed, one in a string or comment shown)",
            line_count(text),
            found.len()
        );
        let mut listed = 0;

        for (number, line) in &found {
            if listed >= MAX_ITEMS || out.len() >= REPLY_BYTES {
                break;
            }

            // Held keys are removed before the line is cut, so none can straddle the cut.
            out.push_str(&format!(
                "\n{number:>6}\t{}",
                cut(&self.scrubber.scrub(line))
            ));
            listed += 1;
        }

        if listed < found.len() {
            out.push_str(&format!("\n[{} more not shown]", found.len() - listed));
        }

        if read.too_long {
            out.push_str("\n[the file is larger than 1 MiB; only the first 1 MiB was outlined]");
        }

        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(language: Language, text: &str) -> Vec<usize> {
        declarations(language, text)
            .into_iter()
            .map(|(number, _)| number)
            .collect()
    }

    #[test]
    fn rust_items_are_found_by_how_deep_they_are_indented_and_not_by_what_encloses_them() {
        let text = "pub fn a() {\n    let x = 1;\n    const NESTED: u8 = 1;\n}\nimpl X {\n    pub(crate) async fn b(&self) {}\n            fn too_deep() {}\n}\npub struct S;\nconst N: usize = 1;\nlet y = 1;\n#[cfg(test)]\nmod tests {}\n";

        // The `const` at four columns inside the body of `a` is shown: the rule is the depth, not the enclosing item.
        assert_eq!(lines(Language::Rust, text), [1, 3, 5, 6, 9, 10, 13]);
    }

    #[test]
    fn python_defs_and_classes_are_found_to_one_level_in() {
        let text =
            "def a():\n    pass\nclass C:\n    async def m(self):\n        def inner(): pass\n";

        assert_eq!(lines(Language::Python, text), [1, 3, 4]);
    }

    #[test]
    fn script_declarations_at_the_left_margin_are_found_and_class_methods_are_not() {
        let text = "export async function a() {}\nexport default class B {\n  method() {}\n  async other() {}\n}\nconst f = (x) => x;\nconst n = 1;\nexport const m = 1;\n  function nested() {}\ninterface I {}\ntype T = string;\n";

        assert_eq!(lines(Language::Script, text), [1, 2, 6, 8, 10, 11]);
    }

    #[test]
    fn markdown_headings_are_found_outside_fences_and_front_matter() {
        let text = "---\n# yaml comment\n---\n# One\n```\n# not a heading\n~~~\n# still not\n```\n## Two\n#hashtag\n####### seven\n   ### Three\n#\n";

        assert_eq!(lines(Language::Markdown, text), [4, 10, 13]);
    }

    #[test]
    fn a_code_span_that_starts_with_three_backticks_is_no_fence() {
        let text =
            "# Intro\n```npm install```\n## Setup\n```\n# a shell comment\nmake\n```\n## Usage\n";

        assert_eq!(lines(Language::Markdown, text), [1, 3, 8]);
        // A real fence may carry an info string, and a longer fence is closed only by one as long.
        assert_eq!(
            lines(
                Language::Markdown,
                "````sh\n# no\n```\n# still no\n````\n# yes\n"
            ),
            [6]
        );
    }

    #[test]
    fn a_line_ending_and_a_byte_order_mark_change_nothing() {
        let plain = "# One\nfn x\n## Two\n";
        let windows = "\u{feff}# One\r\nfn x\r\n## Two\r\n";

        assert_eq!(lines(Language::Markdown, windows), [1, 3]);
        assert_eq!(
            declarations(Language::Markdown, windows)[0].1,
            "# One",
            "the mark and the carriage return are not shown"
        );
        assert_eq!(
            lines(Language::Markdown, plain),
            lines(Language::Markdown, windows)
        );
        assert_eq!(
            lines(Language::Rust, "\u{feff}pub fn a() {}\r\nfn b() {}\r\n"),
            [1, 2]
        );
    }

    #[test]
    fn a_file_kind_is_told_by_its_extension() {
        assert!(Language::of(Path::new("dir/lib.RS")).is_some());
        assert!(Language::of(Path::new("Makefile")).is_none());
        assert!(Language::of(Path::new("data.json")).is_none());
    }

    #[test]
    fn a_cut_line_says_so() {
        assert_eq!(cut("short"), "short");
        assert_eq!(cut(&"x".repeat(LINE_CHARS)), "x".repeat(LINE_CHARS));
        assert_eq!(
            cut(&"x".repeat(LINE_CHARS + 1)),
            format!("{}…", "x".repeat(LINE_CHARS))
        );
    }

    #[test]
    fn the_spec_is_made_from_the_limits_it_is_bound_by() {
        let (name, description, schema) = spec();

        assert_eq!(name, "outline");
        assert!(description.contains("300 declarations") && description.contains("120 characters"));
        assert!(description.contains("methods of a TypeScript or JavaScript class are not"));
        assert_eq!(schema["required"], json!(["path"]));
    }
}
