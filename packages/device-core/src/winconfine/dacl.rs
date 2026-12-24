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

/// The rights of one entry as a number: hexadecimal (`0x1000a0`, how the system writes a set it has no short names for) or the
/// system's two-letter names written together (`FRFX`). `None` for anything else, so a caller never reads a right it did not
/// understand as one it did.
pub fn mask_of(entry: &str) -> Option<u32> {
    let rights = entry.split(';').nth(2)?;

    if let Some(hex) = rights
        .strip_prefix("0x")
        .or_else(|| rights.strip_prefix("0X"))
    {
        return u32::from_str_radix(hex, 16).ok();
    }

    if rights.is_empty() || rights.len() % 2 != 0 {
        return None;
    }

    rights.as_bytes().chunks(2).try_fold(0u32, |all, name| {
        let bits = match name {
            b"FA" => 0x001f_01ff,
            b"FR" => 0x0012_0089,
            b"FW" => 0x0012_0116,
            b"FX" => 0x0012_00a0,
            b"SD" => 0x0001_0000,
            b"RC" => 0x0002_0000,
            b"WD" => 0x0004_0000,
            b"WO" => 0x0008_0000,
            // The names the system writes some file rights with, from the directory service's list (`DCLCRPCR` on `ProgramData`):
            // add file, add folder, read extended attributes, write attributes, and the rest of the low bits.
            b"CC" => 0x1,
            b"DC" => 0x2,
            b"LC" => 0x4,
            b"SW" => 0x8,
            b"RP" => 0x10,
            b"WP" => 0x20,
            b"DT" => 0x40,
            b"LO" => 0x80,
            b"CR" => 0x100,
            _ => return None,
        };

        Some(all | bits)
    })
}

/// Whether the entry is an allow entry that applies to the object itself (not one that only its children inherit).
fn allows_here(entry: &str) -> bool {
    entry.split(';').next() == Some("A") && !flags_of(entry).contains("IO")
}

/// Whether some entry that applies to the object itself allows every right of `mask` to one of `trustees`. `Some(false)` is a
/// list that was read whole and has none; `None` is a list that cannot be judged (text that does not parse, or an entry for one of
/// the trustees whose rights could not be read), which a caller must not take for either answer.
pub fn allows(text: &str, trustees: &[&str], mask: u32) -> Option<bool> {
    let (_, entries) = split(text)?;
    let mut unreadable = false;

    for entry in entries
        .iter()
        .filter(|entry| allows_here(entry) && trustees.contains(&trustee_of(entry)))
    {
        match mask_of(entry) {
            Some(rights) if rights & mask == mask => return Some(true),
            Some(_) => {}
            None => unreadable = true,
        }
    }

    (!unreadable).then_some(false)
}

/// `text` without the first entry that is exactly `mask` for one of `trustees` and has no flags (the entry [`with_ace`] writes for a
/// single object); `None` when there is none. Another entry for the same trustee stays, so a grant a person made by hand is never
/// taken out with ours.
pub fn without_exact(text: &str, trustees: &[&str], mask: u32) -> Option<String> {
    let (header, entries) = split(text)?;
    let at = entries.iter().position(|entry| {
        entry.split(';').next() == Some("A")
            && flags_of(entry).is_empty()
            && trustees.contains(&trustee_of(entry))
            && mask_of(entry) == Some(mask)
    })?;
    let mut kept = entries;

    kept.remove(at);

    Some(join(header, &kept))
}

/// The system and the administrators, as the descriptor text writes them and as SIDs: the only trustees whose write access to a folder
/// keeps a file in it out of an ordinary user's reach.
const TRUSTED: [&str; 4] = ["SY", "BA", "S-1-5-18", "S-1-5-32-544"];

/// The right an OWNER RIGHTS entry may leave the owner: to read the permissions. Without such an entry the owner of an object can always
/// change its permissions, whatever the list says.
const READ_CONTROL: u32 = 0x0002_0000;

/// Whether `entry` is the one entry that holds an object's owner to reading its permissions (`OW`, OWNER RIGHTS, `S-1-3-4`).
fn holds_owner_to_reading(entry: &str) -> bool {
    entry.split(';').next() == Some("A")
        && matches!(trustee_of(entry), "OW" | "S-1-3-4")
        && mask_of(entry) == Some(READ_CONTROL)
}

/// Whether `text` has the entry that holds the owner to reading the permissions.
pub fn owner_is_held(text: &str) -> bool {
    split(text)
        .is_some_and(|(_, entries)| entries.iter().any(|entry| holds_owner_to_reading(entry)))
}

/// Whether an owner as [`crate::winsys`]'s text gives it (`O:BA`) is the system or the administrators, **or** `own`, the SID of the
/// administrator who runs this, while `descriptor` holds the owner to reading the permissions ([`owner_is_held`]): a computer without
/// the policy that makes an administrator's objects belong to the group (a hosted runner, for one) gives the creator's own SID, and an
/// owner who can no longer change the permissions is no more than a name.
pub fn trusted_owner(text: &str, own: Option<&str>, descriptor: &str) -> bool {
    let Some(owner) = text.strip_prefix("O:") else {
        return false;
    };

    TRUSTED.contains(&owner) || (own == Some(owner) && owner_is_held(descriptor))
}

/// Whether `text` gives nobody but the system and the administrators any access that is **not a denial**, and does not inherit from the
/// folder above (protected). Every kind of entry that is not a plain or conditional denial counts as access (an allow, a conditional
/// allow, an object entry), so the one parser of an entry's trustee ([`trustee_of`]) decides for all of them; the one exception is the
/// entry that holds the owner to reading the permissions. Text that does not parse is not trusted.
pub fn only_trusted_access(text: &str) -> bool {
    let Some((header, entries)) = split(text) else {
        return false;
    };

    header.contains('P')
        && entries.iter().all(|entry| {
            matches!(entry.split(';').next(), Some("D" | "OD" | "XD"))
                || TRUSTED.contains(&trustee_of(entry))
                || holds_owner_to_reading(entry)
        })
}

/// Whether someone other than the system and the administrators holds a right on the folder itself with which they could replace it or
/// its permissions (delete it or a child, change its permissions or owner, or everything). The right to create things in it is not
/// one. A rights field that cannot be read counts as a yes.
pub fn others_can_replace(text: &str) -> bool {
    const REPLACE: u32 =
        0x0000_0040 | 0x0001_0000 | 0x0004_0000 | 0x0008_0000 | 0x1000_0000 | 0x4000_0000;

    let Some((_, entries)) = split(text) else {
        return true;
    };

    entries.iter().any(|entry| {
        allows_here(entry)
            && !TRUSTED.contains(&trustee_of(entry))
            && mask_of(entry).is_none_or(|rights| rights & REPLACE != 0)
    })
}

/// How many entries are the one [`with_ace`] writes for a single object (no flags, exactly `mask`) for a trustee that is an
/// AppContainer's own SID (a profile: `S-1-15-2-` and seven more numbers, which `ALL APPLICATION PACKAGES` is not). A folder that
/// has one is held by a live Tier B session, or by one that crashed and is not yet recovered.
pub fn profile_entries(text: &str, mask: u32) -> usize {
    split(text).map_or(0, |(_, entries)| {
        entries
            .iter()
            .filter(|entry| {
                entry.split(';').next() == Some("A")
                    && flags_of(entry).is_empty()
                    && mask_of(entry) == Some(mask)
                    && trustee_of(entry)
                        .strip_prefix("S-1-15-2-")
                        .is_some_and(|rest| rest.split('-').count() >= 7)
            })
            .count()
    })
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
    fn rights_are_read_as_hexadecimal_or_as_the_systems_names_and_nothing_else() {
        assert_eq!(mask_of("A;;0x1000a0;;;AC"), Some(0x0010_00a0));
        assert_eq!(mask_of("A;;0X1000A0;;;AC"), Some(0x0010_00a0));
        assert_eq!(mask_of("A;;FA;;;SY"), Some(0x001f_01ff));
        assert_eq!(mask_of("A;;FRFX;;;AC"), Some(0x0012_00a9));
        // `ProgramData`'s own entry for users: add a file, add a folder, read and write attributes; nothing that deletes.
        assert_eq!(
            mask_of("A;CI;DCLCRPCR;;;BU"),
            Some(0x2 | 0x4 | 0x10 | 0x100)
        );
        assert_eq!(mask_of("A;;GR;;;AC"), None);
        assert_eq!(mask_of("A;;0xzz;;;AC"), None);
        assert_eq!(mask_of("A;;FRF;;;AC"), None);
        assert_eq!(mask_of("A;;;;;AC"), None);
    }

    #[test]
    fn a_list_allows_a_set_of_rights_only_through_an_entry_that_applies_to_the_object_itself() {
        let who = ["AC", "S-1-15-2-1"];
        let need = 0x0010_00a0;

        for (text, expected) in [
            ("D:PAI(A;;FA;;;SY)(A;;0x1000a0;;;AC)", Some(true)),
            ("D:PAI(A;;FA;;;SY)(A;;0x1000a0;;;S-1-15-2-1)", Some(true)),
            ("D:PAI(A;OICI;0x1200a9;;;AC)", Some(true)),
            // Only the children inherit it.
            ("D:PAI(A;OICIIO;0x1200a9;;;AC)", Some(false)),
            // Too little, or someone else.
            ("D:PAI(A;;0x80;;;AC)", Some(false)),
            ("D:PAI(A;;0x1200a9;;;BU)(A;;FA;;;SY)", Some(false)),
            // A deny entry is not an allow.
            ("D:PAI(D;;0x1000a0;;;AC)", Some(false)),
            // Rights that cannot be read are not taken for "none".
            ("D:PAI(A;;GR;;;AC)", None),
            ("D:", None),
        ] {
            assert_eq!(allows(text, &who, need), expected, "{text}");
        }

        // A readable entry that is enough wins over one that cannot be read.
        assert_eq!(
            allows("D:(A;;GR;;;AC)(A;;0x1000a0;;;AC)", &who, need),
            Some(true)
        );
    }

    #[test]
    fn only_the_exact_entry_is_taken_out_and_a_hand_made_one_for_the_same_trustee_stays() {
        let who = ["AC", "S-1-15-2-1"];
        let text =
            "D:PAI(A;;FA;;;SY)(A;;0x1000a0;;;AC)(A;OICI;0x1200a9;;;AC)(A;OICIID;0x1200a9;;;BU)";

        assert_eq!(
            without_exact(text, &who, 0x0010_00a0).as_deref(),
            Some("D:PAI(A;;FA;;;SY)(A;OICI;0x1200a9;;;AC)(A;OICIID;0x1200a9;;;BU)")
        );
        assert_eq!(
            without_exact("D:PAI(A;OICI;0x1200a9;;;AC)", &who, 0x0010_00a0),
            None
        );
        assert_eq!(count_naming(text, &who), 2);
        assert_eq!(count_naming("D:(A;;FA;;;SY)", &who), 0);
    }

    #[test]
    fn every_entry_that_names_the_identity_is_taken_out() {
        let text = format!("D:(A;;FA;;;{SID})(A;;FA;;;SY)(D;;FW;;;{SID})");

        assert_eq!(without_ace(&text, SID).as_deref(), Some("D:(A;;FA;;;SY)"));
    }

    /// How many entries name one of `trustees`.
    fn count_naming(text: &str, trustees: &[&str]) -> usize {
        split(text).map_or(0, |(_, entries)| {
            entries
                .iter()
                .filter(|entry| trustees.contains(&trustee_of(entry)))
                .count()
        })
    }

    #[test]
    fn a_folder_is_trusted_only_when_nobody_but_the_system_and_administrators_have_access_and_it_is_protected(
    ) {
        assert!(only_trusted_access("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"));
        assert!(only_trusted_access(
            "D:PAI(A;OICI;FA;;;SY)(D;;FW;;;BU)(A;;FA;;;S-1-5-32-544)"
        ));
        // Inheriting from the folder above, or text that does not parse.
        assert!(!only_trusted_access("D:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"));
        assert!(!only_trusted_access("D:"));
        // Anyone else's access, of any kind of entry.
        for other in [
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BU)",
            "D:P(A;OICI;FA;;;SY)(A;;FA;;;S-1-5-21-1-2-3-1001)",
            "D:P(A;OICI;FA;;;SY)(XA;;FA;;;S-1-1-0;(@User.Title==\"PM\"))",
            "D:P(A;OICI;FA;;;SY)(OA;;CC;bf967aba-0de6-11d0-a285-00aa003049e2;;BU)",
        ] {
            assert!(!only_trusted_access(other), "{other}");
        }
        assert!(
            trusted_owner("O:BA", None, "")
                && trusted_owner("O:SY", None, "")
                && trusted_owner("O:S-1-5-32-544", None, "")
        );
        assert!(
            !trusted_owner("O:BU", None, "")
                && !trusted_owner("O:S-1-5-21-1-2-3-1001", None, "")
                && !trusted_owner("", None, "")
        );
    }

    #[test]
    fn what_lets_others_replace_a_folder_is_deleting_it_or_changing_its_permissions_and_not_making_things_in_it(
    ) {
        // `ProgramData` as the system makes it: users may create things in it, which is not replacing it.
        assert!(!others_can_replace("D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICIIO;GA;;;CO)(A;;0x1200a9;;;BU)(A;CI;0x4;;;BU)"));
        // The real one, read from a Windows 11 25H2 and a Windows 10 22H2 guest.
        assert!(!others_can_replace(
            "D:PAI(A;OICIIO;GA;;;CO)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;CI;DCLCRPCR;;;BU)"
        ));
        for risky in [
            "D:P(A;;0x1301bf;;;BU)",
            "D:P(A;;FA;;;AU)",
            "D:P(A;;0x40;;;BU)",
            "D:P(A;;GA;;;WD)",
            "D:P(A;;0x40000;;;S-1-5-21-1-2-3-1001)",
            "D:P(A;;GX;;;BU)",
            "D:",
        ] {
            assert!(others_can_replace(risky), "{risky}");
        }
        // Only for the children: not the folder itself.
        assert!(!others_can_replace("D:P(A;OICIIO;FA;;;BU)"));
    }

    #[test]
    fn a_live_sessions_own_entry_is_told_from_the_machine_entry_and_from_a_hand_made_one() {
        let session = "S-1-15-2-11-22-33-44-55-66-77";
        let text = format!(
            "D:PAI(A;;FA;;;SY)(A;;0x1000a0;;;AC)(A;;0x1000a0;;;S-1-15-2-1)(A;;0x1000a0;;;{session})(A;OICI;0x1000a0;;;S-1-15-2-9-9-9-9-9-9-9)(A;;0x80;;;S-1-15-2-9-9-9-9-9-9-9)"
        );

        assert_eq!(profile_entries(&text, 0x0010_00a0), 1);
        assert_eq!(profile_entries("D:P(A;;FA;;;SY)", 0x0010_00a0), 0);
    }

    #[test]
    fn the_administrator_who_runs_it_may_own_a_folder_only_if_the_owner_is_held_to_reading_its_permissions(
    ) {
        let own = "S-1-5-21-1-2-3-500";
        let held = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;RC;;;OW)";
        let held_by_sid = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x20000;;;S-1-3-4)";
        let not_held = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";

        // A computer that gives an administrator's objects to the creator, not to the group (a hosted runner): the folder is the
        // administrator's own, and the owner can do no more than read its permissions.
        for descriptor in [held, held_by_sid] {
            assert!(
                trusted_owner(&format!("O:{own}"), Some(own), descriptor),
                "{descriptor}"
            );
            assert!(only_trusted_access(descriptor), "{descriptor}");
        }

        // An owner who could still change the permissions is not trusted, nor is anyone else's SID, nor an owner with no `own`.
        assert!(!trusted_owner(&format!("O:{own}"), Some(own), not_held));
        assert!(!trusted_owner("O:S-1-5-21-1-2-3-1001", Some(own), held));
        assert!(!trusted_owner(&format!("O:{own}"), None, held));
        // Holding the owner to reading is no access for anyone else, and more than reading is not "held".
        assert!(!only_trusted_access("D:P(A;OICI;FA;;;SY)(A;;FA;;;OW)"));
        assert!(!owner_is_held("D:P(A;;FA;;;OW)(A;;RCWD;;;OW)"));
        assert!(!only_trusted_access("D:P(A;;RC;;;BU)"));
    }
}
