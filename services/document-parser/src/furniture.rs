//! What a page adds around its text: PPTX speaker notes, and the running headers and footers of a
//! PDF that change from page to page ("Report — 3", "Page 3 of 10"). xberg strips text that
//! repeats verbatim; a number in the line defeats that.

use std::collections::{HashMap, HashSet};

/// The longest line taken for a running header or footer.
const MAX_FURNITURE_CHARS: usize = 100;
/// How many non-empty lines at either end of a page can be furniture.
const BAND: usize = 2;

/// `notes` as a block, or `None` when they are blank or the page text already holds them.
pub fn notes_block<'a>(notes: Option<&'a str>, page_text: &str) -> Option<&'a str> {
    let notes = notes?.trim();

    (!notes.is_empty() && !page_text.contains(notes)).then_some(notes)
}

/// `text` with the page's `Notes:` block under it.
pub fn with_notes(text: &str, notes: &str) -> String {
    format!("{}\n\nNotes:\n{notes}", text.trim_end())
}

/// Puts each slide's `Notes:` block into the plain `content`, after the last line of that slide's
/// text, so the text keeps its order and spacing. `slides` is `(text, notes)` in order. `None`
/// when the slides' lines do not follow one another in `content`: the caller then rebuilds it.
pub fn insert_notes(content: &str, slides: &[(&str, Option<&str>)]) -> Option<String> {
    // `(start, end, trimmed line)` of every non-empty line.
    let mut lines = Vec::new();
    let mut start = 0;

    for line in content.split_inclusive('\n') {
        let trimmed = line.trim();

        if !trimmed.is_empty() {
            let leading = line.len() - line.trim_start().len();

            lines.push((start + leading, start + leading + trimmed.len(), trimmed));
        }

        start += line.len();
    }

    let mut cursor = 0;
    let mut last_end = 0;
    let mut inserts: Vec<(usize, String)> = Vec::new();

    for (text, notes) in slides {
        for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
            let (_, end, own) = lines.get(cursor)?;

            if *own != line {
                return None;
            }

            last_end = *end;
            cursor += 1;
        }

        if let Some(notes) = notes_block(*notes, content) {
            let before = if last_end == 0 { "" } else { "\n\n" };
            let after = if last_end == 0 && !content.trim().is_empty() {
                "\n\n"
            } else {
                ""
            };

            inserts.push((last_end, format!("{before}Notes:\n{notes}{after}")));
        }
    }

    // Everything but the lines of the slides must be consumed: a leftover line is text the
    // slides do not hold, and the alignment is wrong.
    if cursor != lines.len() {
        return None;
    }

    let mut out = String::with_capacity(content.len());
    let mut from = 0;

    for (at, text) in inserts {
        out.push_str(&content[from..at]);
        out.push_str(&text);
        from = at;
    }

    out.push_str(&content[from..]);

    Some(out)
}

/// `line` with each digit run replaced by `#`, whitespace trimmed.
fn normalize(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut in_digits = false;

    for character in line.trim().chars() {
        if character.is_ascii_digit() {
            if !in_digits {
                out.push('#');
            }

            in_digits = true;
        } else {
            in_digits = false;
            out.push(character);
        }
    }

    out
}

/// A line that only counts pages: `3`, `Page 3 of 10`, `- 3 -`, `p. 3`.
fn is_page_number_like(normalized: &str) -> bool {
    let lower = normalized.to_lowercase();

    lower
        .split(|character: char| !character.is_alphanumeric() && character != '#')
        .filter(|word| !word.is_empty())
        .all(|word| matches!(word, "#" | "page" | "p" | "of" | "seite" | "von" | "pg"))
}

/// A line that speaks of pages: `Page 3 of 10`, `Seite 3`, `3`. Any other line with a changing
/// number (`Report - 3`, `Part 3`) is furniture only as the outermost line of the page.
fn names_pages(normalized: &str) -> bool {
    is_page_number_like(normalized)
        || normalized
            .to_lowercase()
            .split(|character: char| !character.is_alphanumeric())
            .any(|word| matches!(word, "page" | "pages" | "seite" | "pg" | "of" | "von"))
}

/// A candidate line: short, has a digit (the part that changes), does not end like a sentence, and
/// is not a table row or a heading.
fn candidate(line: &str) -> Option<String> {
    let trimmed = line.trim();

    if trimmed.is_empty()
        || trimmed.starts_with('|')
        || trimmed.starts_with('#')
        || trimmed.chars().count() > MAX_FURNITURE_CHARS
        || !trimmed.chars().any(|character| character.is_ascii_digit())
        || trimmed.ends_with(['.', '!', '?', ':', ';', ','])
    {
        return None;
    }

    Some(normalize(trimmed))
}

/// How many pages a line must be on, of `pages` pages that hold text: 3, or more than half when
/// the document has fewer than 6 pages but at least 2. `None` for a single page.
fn threshold(pages: usize) -> Option<usize> {
    match pages {
        0 | 1 => None,
        2..=5 => Some(pages / 2 + 1),
        _ => Some(3),
    }
}

/// Where a line was: its page, its line index there, its text.
type Seen<'a> = (usize, usize, &'a str);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Band {
    Top,
    Bottom,
}

/// Cuts from each page the lines in its first or last two non-empty lines that, digits aside, are
/// in the same band on enough pages. Returns whether anything was cut. The first non-empty line
/// of page 1 stays when it is a title: not page-number-like, and the same on every page it
/// repeats on (a numbered header is not).
pub fn drop_running_furniture(pages: &mut [String]) -> bool {
    let Some(needed) = threshold(pages.iter().filter(|page| !page.trim().is_empty()).count())
    else {
        return false;
    };

    // Per page: the non-empty lines `(index, text)`.
    let layouts: Vec<Vec<(usize, &str)>> = pages
        .iter()
        .map(|page| {
            page.lines()
                .enumerate()
                .filter(|(_, line)| !line.trim().is_empty())
                .collect()
        })
        .collect();

    // `(band, normalized line)` -> the pages it is on, with the line's index and raw text.
    let mut seen: HashMap<(Band, String), Vec<Seen>> = HashMap::new();

    for (page, lines) in layouts.iter().enumerate() {
        let mut once: HashSet<(Band, String)> = HashSet::new();

        for (band, picked) in [
            (Band::Top, lines.iter().take(BAND).collect::<Vec<_>>()),
            (
                Band::Bottom,
                lines.iter().rev().take(BAND).collect::<Vec<_>>(),
            ),
        ] {
            for (position, &(index, line)) in picked.into_iter().enumerate() {
                let Some(normalized) = candidate(line) else {
                    continue;
                };

                // Only the outermost line can be a header that does not name pages: the line
                // under it is a section label (`Part 2`) more often than furniture.
                if position > 0 && !names_pages(&normalized) {
                    continue;
                }

                if once.insert((band, normalized.clone())) {
                    seen.entry((band, normalized))
                        .or_default()
                        .push((page, index, line.trim()));
                }
            }
        }
    }

    let mut cut: Vec<HashSet<usize>> = vec![HashSet::new(); pages.len()];
    let title = layouts
        .first()
        .and_then(|lines| lines.first())
        .map(|&(index, _)| index);

    for ((_, normalized), found) in &seen {
        if found.len() < needed {
            continue;
        }

        let same_everywhere = found.iter().all(|(_, _, line)| *line == found[0].2);
        let keeps_title = same_everywhere
            && !is_page_number_like(normalized)
            && found
                .iter()
                .any(|&(page, index, _)| page == 0 && Some(index) == title);

        for &(page, index, _) in found {
            if !(keeps_title && page == 0) {
                cut[page].insert(index);
            }
        }
    }

    let counts: Vec<usize> = layouts.iter().map(Vec::len).collect();
    let mut any = false;

    for ((page, cut), lines) in pages.iter_mut().zip(cut).zip(counts) {
        // A page that would be left without text keeps it: its lines are body, not furniture.
        if cut.is_empty() || cut.len() >= lines {
            continue;
        }

        any = true;

        let mut out = String::with_capacity(page.len());
        let mut skip_blank = false;

        for (index, line) in page.lines().enumerate() {
            if cut.contains(&index) {
                skip_blank = true;
                continue;
            }

            if skip_blank && line.trim().is_empty() {
                continue;
            }

            skip_blank = false;
            out.push_str(line);
            out.push('\n');
        }

        *page = out.trim().to_owned();
    }

    any
}
