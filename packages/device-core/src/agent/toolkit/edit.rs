//! `edit_file`'s matching, on text alone: an exact match, line endings kept, a unique match that differs only in quote
//! style, dashes or trailing whitespace accepted (and the result says so), and for a miss the closest numbered lines or
//! "the new text is already present". Several matches ask for more context.

/// How many close lines a miss shows, and how many lines around each.
const CLOSE_LINES: usize = 3;
const CONTEXT: usize = 2;
/// The least similarity (0 to 1) of a line to be called close.
const CLOSE_ENOUGH: f64 = 0.5;
/// The most a text may grow to while an edit is made (a patch of several edits may pass the file limit midway and shrink
/// again, but never this far: one `replace_all` of one character by a long text would otherwise need gigabytes).
pub const MAX_WORKING_BYTES: usize = 4 * 1024 * 1024;
/// The most characters the approximate match compares before it gives up: the cost is the product of the sizes of the file
/// and of `old_string`, and a person is waiting.
const NEAR_WORK_LIMIT: usize = 20_000_000;

/// `Err` when a text that would be `projected` bytes after replacing `places` places passes [`MAX_WORKING_BYTES`].
fn within_working_limit(projected: usize, places: usize) -> Result<(), String> {
    if projected > MAX_WORKING_BYTES {
        return Err(format!(
            "the replacement would make the text larger than {} MiB (over {places} place(s)); split it into smaller edits",
            MAX_WORKING_BYTES / (1024 * 1024)
        ));
    }

    Ok(())
}

pub struct Edited {
    pub text: String,
    /// What the person and the model should know about how the match was made.
    pub note: Option<String>,
    pub replaced: usize,
}

/// `content` with `old` replaced by `new`: once, or everywhere when `all`.
pub fn apply(content: &str, old: &str, new: &str, all: bool) -> Result<Edited, String> {
    if old.is_empty() {
        return Err("old_string is empty; to make or replace a whole file use write_file".into());
    }

    if old == new {
        return Err("old_string and new_string are the same; nothing to change".into());
    }

    // A file that uses CRLF throughout is edited as LF text and written back with CRLF; any other file is edited as it is.
    let crlf = content.contains("\r\n") && !content.replace("\r\n", "").contains('\n');
    let lf = |text: &str| text.replace("\r\n", "\n");
    let (work, old, new) = if crlf {
        (lf(content), lf(old), lf(new))
    } else {
        (content.to_owned(), old.to_owned(), new.to_owned())
    };
    let back = |text: String| {
        if crlf {
            text.replace('\n', "\r\n")
        } else {
            text
        }
    };
    let starts: Vec<usize> = work.match_indices(&old).map(|(at, _)| at).collect();

    let places = starts.len().max(1);

    within_working_limit(
        work.len()
            .saturating_add(places.saturating_mul(new.len().saturating_sub(old.len()))),
        places,
    )?;

    match starts.len() {
        1 => Ok(Edited {
            text: back(format!(
                "{}{new}{}",
                &work[..starts[0]],
                &work[starts[0] + old.len()..]
            )),
            note: None,
            replaced: 1,
        }),
        0 => near(&work, &old, &new, all).map(|edited| Edited {
            text: back(edited.text),
            ..edited
        }),
        count if all => Ok(Edited {
            text: back(work.replace(&old, &new)),
            note: None,
            replaced: count,
        }),
        count => Err(format!(
            "old_string matches {count} places; include more of the lines around the one to change so that exactly one matches, or set replace_all to change every one"
        )),
    }
}

/// The character a normalised comparison sees: curly quotes, dashes and a non-breaking space become their plain forms.
fn plain(c: char) -> char {
    match c {
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => '\'',
        '\u{201C}' | '\u{201D}' | '\u{201E}' => '"',
        '\u{2010}'..='\u{2015}' | '\u{2212}' => '-',
        '\u{00A0}' => ' ',
        other => other,
    }
}

/// The characters of `text` as compared, each with the bytes of the text it came from; trailing spaces, tabs and returns
/// of a line are left out.
fn normalised(text: &str) -> Vec<(char, usize, usize)> {
    let mut out = Vec::new();
    let mut offset = 0;

    for line in text.split_inclusive('\n') {
        let body = line.strip_suffix('\n').unwrap_or(line);
        let kept = body.trim_end_matches([' ', '\t', '\r', '\u{00A0}']).len();

        for (at, c) in body[..kept].char_indices() {
            out.push((plain(c), offset + at, offset + at + c.len_utf8()));
        }

        if line.ends_with('\n') {
            out.push(('\n', offset + body.len(), offset + line.len()));
        }

        offset += line.len();
    }

    out
}

fn near(work: &str, old: &str, new: &str, all: bool) -> Result<Edited, String> {
    let wanted: Vec<char> = normalised(old).into_iter().map(|(c, ..)| c).collect();
    let haystack = normalised(work);
    let mut found: Vec<(usize, usize)> = Vec::new();
    let (mut at, mut compared) = (0, 0usize);

    while !wanted.is_empty() && at + wanted.len() <= haystack.len() {
        let same = haystack[at..]
            .iter()
            .zip(&wanted)
            .take_while(|((c, ..), wanted)| c == *wanted)
            .count();

        compared += same + 1;

        if compared > NEAR_WORK_LIMIT {
            return Err("old_string was not found exactly, and looking for a close match in a text and an old_string this large was given up; use a shorter old_string (a few lines) or read the file again".into());
        }

        if same == wanted.len() {
            found.push((haystack[at].1, haystack[at + wanted.len() - 1].2));
            at += wanted.len();
        } else {
            at += 1;
        }
    }

    if found.len() == 1 || (all && !found.is_empty()) {
        let removed: usize = found.iter().map(|(start, end)| end - start).sum();

        within_working_limit(
            (work.len() - removed).saturating_add(found.len().saturating_mul(new.len())),
            found.len(),
        )?;

        let mut text = String::with_capacity(work.len());
        let mut from = 0;

        for (start, end) in &found {
            text.push_str(&work[from..*start]);
            text.push_str(new);
            from = *end;
        }

        text.push_str(&work[from..]);

        return Ok(Edited {
            text,
            note: Some("old_string did not match exactly; the one place that differs only in quote style, dashes or trailing whitespace was changed".into()),
            replaced: found.len(),
        });
    }

    if found.len() > 1 {
        return Err(format!(
            "old_string matches {} places once quote style, dashes and trailing whitespace are ignored; include more of the lines around the one to change",
            found.len()
        ));
    }

    if !new.is_empty() && work.contains(new) {
        return Err(
            "old_string was not found, but the new text is already present; no change was made"
                .into(),
        );
    }

    Err(closest(work, old))
}

fn bigrams(text: &str) -> Vec<(char, char)> {
    let chars: Vec<char> = text.to_lowercase().chars().collect();
    let mut pairs: Vec<(char, char)> = chars.windows(2).map(|pair| (pair[0], pair[1])).collect();

    pairs.sort_unstable();
    pairs
}

/// Sørensen–Dice similarity of two lines on their character pairs: 1 for the same text, 0 for nothing in common.
fn similarity(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }

    let (left, right) = (bigrams(a), bigrams(b));

    if left.is_empty() || right.is_empty() {
        return 0.0;
    }

    let (mut i, mut j, mut shared) = (0, 0, 0usize);

    while i < left.len() && j < right.len() {
        match left[i].cmp(&right[j]) {
            std::cmp::Ordering::Equal => {
                shared += 1;
                i += 1;
                j += 1;
            }
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
        }
    }

    2.0 * shared as f64 / (left.len() + right.len()) as f64
}

/// The miss: the lines of the file closest to the first line of `old`, numbered, each with a little around it.
fn closest(work: &str, old: &str) -> String {
    let Some(target) = old.lines().map(str::trim).find(|line| !line.is_empty()) else {
        return "old_string was not found".into();
    };
    let lines: Vec<&str> = work.split('\n').collect();
    let mut scored: Vec<(f64, usize)> = lines
        .iter()
        .enumerate()
        .map(|(index, line)| (similarity(target, line.trim()), index))
        .filter(|(score, _)| *score >= CLOSE_ENOUGH)
        .collect();

    // Best first; the earlier line on a tie.
    scored.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
    scored.truncate(CLOSE_LINES);

    if scored.is_empty() {
        return "old_string was not found, and no line of the file is close to its first line; read the file again".into();
    }

    let mut shown = vec!["old_string was not found. The closest lines in the file:".to_owned()];

    scored.sort_by_key(|(_, index)| *index);

    for (_, index) in scored {
        let (from, to) = (
            index.saturating_sub(CONTEXT),
            (index + CONTEXT + 1).min(lines.len()),
        );

        shown.push(
            (from..to)
                .map(|n| format!("{:>6}\t{}", n + 1, lines[n].trim_end_matches('\r')))
                .collect::<Vec<_>>()
                .join("\n"),
        );
    }

    shown.join("\n…\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(result: Result<Edited, String>) -> String {
        result.unwrap().text
    }

    #[test]
    fn an_exact_match_is_replaced_once() {
        assert_eq!(text(apply("a b c", "b", "X", false)), "a X c");
    }

    #[test]
    fn several_matches_ask_for_more_context_unless_every_one_is_wanted() {
        let error = apply("x\nx\n", "x", "y", false).err().unwrap();

        assert!(
            error.contains("2 places") && error.contains("more of the lines"),
            "{error}"
        );

        let all = apply("x\nx\n", "x", "y", true).unwrap();

        assert_eq!((all.text.as_str(), all.replaced), ("y\ny\n", 2));
    }

    #[test]
    fn crlf_is_kept_and_a_mixed_file_is_edited_as_it_is() {
        assert_eq!(
            text(apply("a\r\nb\r\nc\r\n", "a\nb", "X\nY", false)),
            "X\r\nY\r\nc\r\n"
        );
        assert_eq!(text(apply("a\r\nb\nc", "b\nc", "Z", false)), "a\r\nZ");
        // Not an exact match (the first line ends in a return), so it goes through the near match and says so.
        let near = apply("a\r\nb\nc", "a\nb", "Z", false).unwrap();

        assert_eq!(near.text, "Z\nc");
        assert!(near.note.is_some());
    }

    #[test]
    fn a_byte_order_mark_and_crlf_both_survive_an_edit_of_the_first_line_or_another() {
        let file = "\u{feff}first line\r\nsecond line\r\nthird line\r\n";
        let first = apply(file, "first line", "FIRST", false).unwrap().text;
        let later = apply(file, "second line\nthird", "2nd\n3rd", false)
            .unwrap()
            .text;

        assert_eq!(first, "\u{feff}FIRST\r\nsecond line\r\nthird line\r\n");
        assert_eq!(later, "\u{feff}first line\r\n2nd\r\n3rd line\r\n");
    }

    #[test]
    fn a_unique_near_match_is_accepted_and_says_so() {
        let done = apply(
            "say “hi” – now   \nnext\n",
            "say \"hi\" - now",
            "say hello",
            false,
        )
        .unwrap();

        assert_eq!(done.text, "say hello   \nnext\n");
        assert!(done.note.unwrap().contains("quote style"));
    }

    #[test]
    fn a_near_match_that_is_not_unique_is_not_guessed() {
        let error = apply("“a”\n“a”\n", "\"a\"", "b", false).err().unwrap();

        assert!(error.contains("2 places"), "{error}");
    }

    #[test]
    fn a_miss_shows_the_closest_numbered_lines_or_says_the_new_text_is_there() {
        let file = "fn one() {}\nfn compute_total(a: u32) -> u32 {\n    a\n}\nfn two() {}\n";
        let error = apply(file, "fn compute_totl(a: u32) -> u32 {", "x", false)
            .err()
            .unwrap();

        assert!(
            error.contains("closest lines") && error.contains("     2\tfn compute_total"),
            "{error}"
        );
        assert!(apply(file, "nothing alike at all here", "y", false)
            .err()
            .unwrap()
            .contains("no line of the file is close"));
        assert!(apply(file, "fn gone() {}", "fn two() {}", false)
            .err()
            .unwrap()
            .contains("already present"));
    }

    #[test]
    fn a_replacement_that_would_pass_the_working_limit_is_refused_before_it_is_made() {
        let text = "a".repeat(1000);
        let long = "b".repeat(MAX_WORKING_BYTES / 500);
        let error = apply(&text, "a", &long, true).err().unwrap();

        assert!(error.contains("larger than 4 MiB"), "{error}");
        // The same through the approximate match, which also replaces every place.
        let near = apply(&"“a” ".repeat(1000), "\"a\"", &long, true)
            .err()
            .unwrap();

        assert!(near.contains("larger than 4 MiB"), "{near}");
        assert!(apply(&text, "a", "bb", true).is_ok());
    }

    #[test]
    fn the_approximate_match_gives_up_on_a_text_and_an_old_string_that_are_too_large_and_says_so() {
        let file = "x".repeat(4_000_000);
        let old = format!("{}!", "x".repeat(40_000));
        let started = std::time::Instant::now();
        let error = apply(&file, &old, "y", false).err().unwrap();

        assert!(error.contains("given up"), "{error}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn an_empty_or_unchanged_edit_is_refused() {
        assert!(apply("a", "", "b", false).is_err());
        assert!(apply("a", "a", "a", false).is_err());
    }
}
