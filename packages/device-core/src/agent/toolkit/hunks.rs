//! The lines that change between two texts, as the person reads them when asked to approve a patch: every changed place
//! as its own hunk with a few lines around it, never one span from the first change to the last (a change far down a file
//! would be left out of what is approved).
//!
//! The lines are matched with Myers' shortest edit script. It is bounded: a text with more differences than
//! [`MAX_EDITS`], or one that takes more than [`MAX_COMPARED`] line comparisons, is shown as one hunk from the first
//! difference to the last, which the caller then finds too large to approve, rather than spending a person's time.

use std::ops::Range;

/// Lines of the unchanged text shown on each side of a hunk.
const CONTEXT_LINES: usize = 3;
/// The most differing lines the shortest edit script is searched for.
const MAX_EDITS: usize = 400;
/// The most line comparisons the search makes.
const MAX_COMPARED: usize = 4_000_000;

type Region = (Range<usize>, Range<usize>);

/// `new` against `old` in the form of a unified diff without the file header: `@@ -from,count +from,count @@` and the lines,
/// ` ` for one that stays, `-` for one that goes and `+` for one that comes. Nothing for two equal texts.
pub fn unified(old: &str, new: &str) -> String {
    let (old, new): (Vec<&str>, Vec<&str>) = (
        old.split_inclusive('\n').collect(),
        new.split_inclusive('\n').collect(),
    );
    let regions = regions(&old, &new);
    let line = |sign: char, text: &str| format!("{sign}{}\n", text.trim_end_matches(['\n', '\r']));
    let mut out = String::new();
    let mut next = 0;

    while next < regions.len() {
        // Hunks whose lines of context would meet are one.
        let mut last = next;

        while last + 1 < regions.len()
            && regions[last + 1].0.start <= regions[last].0.end + 2 * CONTEXT_LINES
        {
            last += 1;
        }

        let group = &regions[next..=last];
        let from = group[0].0.start.saturating_sub(CONTEXT_LINES);
        let to = (group[last - next].0.end + CONTEXT_LINES).min(old.len());
        let new_from = group[0].1.start - (group[0].0.start - from);
        let new_to = group[last - next].1.end + (to - group[last - next].0.end);

        out.push_str(&format!(
            "@@ -{},{} +{},{} @@\n",
            from + 1,
            to - from,
            new_from + 1,
            new_to - new_from
        ));

        let mut at = from;

        for (gone, came) in group {
            old[at..gone.start]
                .iter()
                .for_each(|text| out.push_str(&line(' ', text)));
            old[gone.clone()]
                .iter()
                .for_each(|text| out.push_str(&line('-', text)));
            new[came.clone()]
                .iter()
                .for_each(|text| out.push_str(&line('+', text)));
            at = gone.end;
        }

        old[at..to]
            .iter()
            .for_each(|text| out.push_str(&line(' ', text)));
        next = last + 1;
    }

    out
}

/// How many lines `new` has lost and gained against `old`: the lines of the places that differ.
pub fn changed_lines(old: &str, new: &str) -> (usize, usize) {
    let (old, new): (Vec<&str>, Vec<&str>) = (
        old.split_inclusive('\n').collect(),
        new.split_inclusive('\n').collect(),
    );

    regions(&old, &new)
        .iter()
        .fold((0, 0), |(gone, came), (out, into)| {
            (gone + out.len(), came + into.len())
        })
}

/// The places where the two lists differ: the range of each in `old` and in `new`, in order.
fn regions(old: &[&str], new: &[&str]) -> Vec<Region> {
    let start = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let end = old[start..]
        .iter()
        .rev()
        .zip(new[start..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (a, b) = (&old[start..old.len() - end], &new[start..new.len() - end]);
    let shifted = |range: Range<usize>| range.start + start..range.end + start;

    match matched(a, b) {
        Some(pairs) => gaps(&pairs, a.len(), b.len())
            .into_iter()
            .map(|(gone, came)| (shifted(gone), shifted(came)))
            .collect(),
        None if a.is_empty() && b.is_empty() => Vec::new(),
        None => vec![(shifted(0..a.len()), shifted(0..b.len()))],
    }
}

/// What lies between the matched pairs of lines (and before the first, and after the last): the changed places.
fn gaps(pairs: &[(usize, usize)], old_len: usize, new_len: usize) -> Vec<Region> {
    let mut out = Vec::new();
    let (mut old, mut new) = (0, 0);

    for &(x, y) in pairs {
        if x > old || y > new {
            out.push((old..x, new..y));
        }

        (old, new) = (x + 1, y + 1);
    }

    if old_len > old || new_len > new {
        out.push((old..old_len, new..new_len));
    }

    out
}

/// The pairs `(index in a, index in b)` of equal lines in a shortest edit script, in order, or `None` when the search is
/// given up.
fn matched(a: &[&str], b: &[&str]) -> Option<Vec<(usize, usize)>> {
    let (n, m) = (a.len() as isize, b.len() as isize);
    let max = (n + m).min(MAX_EDITS as isize);
    let offset = max + 1;
    let mut v = vec![0isize; (2 * max + 3) as usize];
    let mut trace: Vec<Vec<isize>> = Vec::new();
    let mut compared = 0usize;
    let at = |k: isize| (k + offset) as usize;

    for d in 0..=max {
        trace.push(v.clone());

        let mut k = -d;

        while k <= d {
            let mut x = if k == -d || (k != d && v[at(k - 1)] < v[at(k + 1)]) {
                v[at(k + 1)]
            } else {
                v[at(k - 1)] + 1
            };
            let mut y = x - k;

            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
                compared += 1;
            }

            v[at(k)] = x;

            if x >= n && y >= m {
                return Some(walk_back(&trace, n, m, offset));
            }

            k += 2;
        }

        if compared > MAX_COMPARED {
            return None;
        }
    }

    None
}

/// The diagonal runs of the path that ended at `(n, m)`, from the trace of every round's furthest points.
fn walk_back(trace: &[Vec<isize>], n: isize, m: isize, offset: isize) -> Vec<(usize, usize)> {
    let at = |k: isize| (k + offset) as usize;
    let (mut x, mut y) = (n, m);
    let mut pairs = Vec::new();

    for (d, v) in trace.iter().enumerate().rev() {
        let d = d as isize;
        let k = x - y;
        let previous = if k == -d || (k != d && v[at(k - 1)] < v[at(k + 1)]) {
            k + 1
        } else {
            k - 1
        };
        let (previous_x, previous_y) = (v[at(previous)], v[at(previous)] - previous);

        while x > previous_x && y > previous_y {
            pairs.push(((x - 1) as usize, (y - 1) as usize));
            x -= 1;
            y -= 1;
        }

        (x, y) = (previous_x, previous_y);
    }

    pairs.reverse();

    pairs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn numbered(count: usize) -> String {
        (1..=count).map(|n| format!("line {n}\n")).collect()
    }

    #[test]
    fn equal_texts_have_no_hunk() {
        assert_eq!(unified("a\nb\n", "a\nb\n"), "");
        assert_eq!(unified("", ""), "");
    }

    #[test]
    fn one_change_has_a_few_lines_around_it() {
        let old = numbered(20);
        let new = old.replace("line 10\n", "LINE TEN\n");

        assert_eq!(
            unified(&old, &new),
            "@@ -7,7 +7,7 @@\n line 7\n line 8\n line 9\n-line 10\n+LINE TEN\n line 11\n line 12\n line 13\n"
        );
    }

    #[test]
    fn every_change_far_apart_is_its_own_hunk_and_none_is_left_out() {
        let old = numbered(1000);
        let new = old
            .replace("line 100\n", "FIRST EDIT\n")
            .replace("line 900\n", "SECOND EDIT\n");
        let shown = unified(&old, &new);

        assert_eq!(shown.matches("@@ ").count(), 2, "{shown}");
        assert!(
            shown.contains("+FIRST EDIT") && shown.contains("+SECOND EDIT"),
            "{shown}"
        );
        assert!(shown.contains("@@ -97,7 +97,7 @@") && shown.contains("@@ -897,7 +897,7 @@"));
        assert!(shown.len() < 400, "{shown}");
    }

    #[test]
    fn changes_whose_context_meets_are_one_hunk_and_an_added_or_removed_line_is_shown_as_such() {
        let old = "a\nb\nc\nd\ne\nf\ng\nh\n";
        let new = "a\nb\nC\nd\ne\nf\nh\nh2\n";
        let shown = unified(old, new);

        assert_eq!(shown.matches("@@ ").count(), 1, "{shown}");
        assert!(shown.contains("-c\n+C\n") && shown.contains("-g\n") && shown.contains("+h2\n"));
    }

    #[test]
    fn a_text_with_too_many_differences_is_one_hunk_from_the_first_to_the_last() {
        let old: String = (0..2000).map(|n| format!("a{n}\n")).collect();
        let new: String = (0..2000).map(|n| format!("b{n}\n")).collect();
        let shown = unified(&old, &new);

        assert_eq!(shown.matches("@@ ").count(), 1);
        assert!(shown.contains("-a1999\n") && shown.contains("+b0\n"));
    }

    #[test]
    fn crlf_lines_are_shown_without_their_returns() {
        assert_eq!(
            unified("a\r\nb\r\n", "a\r\nB\r\n"),
            "@@ -1,2 +1,2 @@\n a\n-b\n+B\n"
        );
    }
}
