//! Discretionary access lists as the text the system writes them in (SDDL), and the two edits Tier B makes to them: add one
//! allow entry for the session's identity, take it out again. Plain text work, so its tests run on every platform.
//!
//! A list reads `D:` and its flags (`P` protected, `AI` auto-inherited, `AR` auto-inherit requested), then entries in
//! parentheses: `D:PAI(A;;FA;;;SY)(A;OICIID;0x1200a9;;;BU)`. An entry is `type;flags;rights;object;inherited object;trustee`;
//! a conditional entry (`XA`) nests parentheses in its last field, which [`split`] counts.

/// The list's header (`D:` and its flags) and the text of each entry without its parentheses; `None` for a list with no
/// entries or text that does not close its parentheses (such an object is left out of a grant, never edited).
pub fn split(text: &str) -> Option<(&str, Vec<&str>)> {
    let first = text.find('(')?;
    let mut entries = Vec::new();
    let (mut depth, mut start) = (0usize, 0usize);

    for (index, character) in text.char_indices().skip(first) {
        match character {
            '(' => {
                if depth == 0 {
                    start = index + 1;
                }

                depth += 1;
            }
            ')' => {
                depth = depth.checked_sub(1)?;

                if depth == 0 {
                    entries.push(&text[start..index]);
                }
            }
            _ => {}
        }
    }

    if depth != 0 {
        return None;
    }

    Some((&text[..first], entries))
}

fn flags_of(entry: &str) -> &str {
    entry.split(';').nth(1).unwrap_or("")
}

fn trustee_of(entry: &str) -> &str {
    entry.split(';').nth(5).unwrap_or("")
}

fn join(header: &str, entries: &[&str]) -> String {
    format!(
        "{header}{}",
        entries
            .iter()
            .map(|entry| format!("({entry})"))
            .collect::<String>()
    )
}

/// `original` with an allow entry for `sid` (`mask` as a hexadecimal number; inherited by files and folders below when `dir`),
/// placed after the explicit entries and before the inherited ones, which is where the system keeps its own. The header and
/// every other entry are as they were.
pub fn with_ace(original: &str, sid: &str, mask: u32, dir: bool) -> Option<String> {
    let (header, entries) = split(original)?;
    let new = format!("A;{};0x{mask:x};;;{sid}", if dir { "OICI" } else { "" });
    let mut all = entries;
    let at = all
        .iter()
        .position(|entry| flags_of(entry).contains("ID"))
        .unwrap_or(all.len());

    all.insert(at, &new);

    Some(join(header, &all))
}

/// `text` without any entry that names `sid`; `None` when there was none (nothing to take out).
pub fn without_ace(text: &str, sid: &str) -> Option<String> {
    let (header, entries) = split(text)?;
    let kept: Vec<&str> = entries
        .iter()
        .copied()
        .filter(|entry| trustee_of(entry) != sid)
        .collect();

    (kept.len() != entries.len()).then(|| join(header, &kept))
}

/// Whether `text` has an entry that names `sid`.
pub fn names(text: &str, sid: &str) -> bool {
    split(text).is_some_and(|(_, entries)| entries.iter().any(|entry| trustee_of(entry) == sid))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SID: &str = "S-1-15-2-1-2-3-4-5-6-7";
    const PLAIN: &str =
        "D:PAI(A;;FA;;;SY)(A;OICI;FA;;;BA)(A;OICIID;0x1200a9;;;BU)(A;ID;0x1200a9;;;WD)";

    #[test]
    fn a_list_splits_into_its_header_and_entries() {
        let (header, entries) = split(PLAIN).unwrap();

        assert_eq!(header, "D:PAI");
        assert_eq!(
            entries,
            [
                "A;;FA;;;SY",
                "A;OICI;FA;;;BA",
                "A;OICIID;0x1200a9;;;BU",
                "A;ID;0x1200a9;;;WD"
            ]
        );
    }

    #[test]
    fn a_conditional_entry_keeps_its_nested_parentheses_in_one_piece() {
        let text = "D:(XA;;FX;;;S-1-1-0;(@User.Title==\"PM\"))(A;;FA;;;SY)";
        let (_, entries) = split(text).unwrap();

        assert_eq!(entries.len(), 2);
        assert!(entries[0].ends_with("(@User.Title==\"PM\")"));
    }

    #[test]
    fn a_list_without_entries_or_with_unbalanced_text_is_not_edited() {
        assert!(split("D:").is_none());
        assert!(split("D:NO_ACCESS_CONTROL").is_none());
        assert!(split("D:PAI(A;;FA;;;SY").is_none());
        assert!(split("D:PAI(A;;FA;;;SY))").is_none());
        assert!(with_ace("D:", SID, 0x1f01ff, true).is_none());
    }

    #[test]
    fn the_new_entry_goes_after_the_explicit_ones_and_before_the_inherited_ones() {
        let text = with_ace(PLAIN, SID, 0x1f01ff, true).unwrap();

        assert_eq!(
            text,
            format!(
                "D:PAI(A;;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1f01ff;;;{SID})(A;OICIID;0x1200a9;;;BU)(A;ID;0x1200a9;;;WD)"
            )
        );
    }

    #[test]
    fn a_file_gets_an_entry_with_no_inheritance_flags() {
        let text = with_ace("D:AI(A;;FA;;;SY)", SID, 0x1200a9, false).unwrap();

        assert_eq!(text, format!("D:AI(A;;FA;;;SY)(A;;0x1200a9;;;{SID})"));
    }

    #[test]
    fn a_list_with_only_explicit_entries_gets_the_new_one_last() {
        let text = with_ace("D:P(A;;FA;;;SY)", SID, 0x1f01ff, true).unwrap();

        assert!(text.ends_with(&format!("(A;OICI;0x1f01ff;;;{SID})")));
    }

    #[test]
    fn taking_the_entry_out_gives_back_the_original_text() {
        for original in [PLAIN, "D:P(A;;FA;;;SY)", "D:AI(A;;FA;;;SY)(A;ID;FA;;;BA)"] {
            let granted = with_ace(original, SID, 0x1f01ff, true).unwrap();

            assert!(names(&granted, SID));
            assert_eq!(without_ace(&granted, SID).as_deref(), Some(original));
        }
    }

    #[test]
    fn nothing_is_taken_out_where_the_identity_is_not_named() {
        assert_eq!(without_ace(PLAIN, SID), None);
        assert!(!names(PLAIN, SID));
        // A SID that merely starts the same is another trustee.
        let other = format!("{SID}0");
        let granted = with_ace(PLAIN, &other, 0x1f01ff, true).unwrap();

        assert_eq!(without_ace(&granted, SID), None);
        assert!(names(&granted, &other));
    }

    #[test]
    fn every_entry_that_names_the_identity_is_taken_out() {
        let text = format!("D:(A;;FA;;;{SID})(A;;FA;;;SY)(D;;FW;;;{SID})");

        assert_eq!(without_ace(&text, SID).as_deref(), Some("D:(A;;FA;;;SY)"));
    }
}
