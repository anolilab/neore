//! Whether an AppContainer can reach an approved folder at all, judged from the folders above it, and what is said when it cannot.
//!
//! PowerShell's `Set-Location` asks for the attributes of every folder above the one it enters, and a container has access to none
//! of them unless its own entry (or one for `ALL APPLICATION PACKAGES`) is on the folder. Tier B gives each ancestor such an entry
//! ([`super::ancestors`]), which needs the right to change the folder's permissions. A user who is not an administrator has it
//! only on folders they own, so for them a project in their home folder (`C:\Users\<name>\proj`: `C:\Users` is the system's) is
//! out of reach: measured, the shell cannot enter it and the command does not run (`docs/agents/windows-confinement.md`, "The
//! folders above an approved folder"). The drive's root is not one of the folders that matters: the same measurement entered a folder
//! at the top of a drive with the root unopened.
//!
//! This module decides and words that, as plain text, so its tests run on every platform. It reads no disk: the facts come from
//! `session.rs` (the descriptors, after the session's grant) and `machine.rs` (the one entry an administrator may add by hand).

use std::path::Path;

use super::ancestors::RIGHTS;
use super::dacl;

/// How `ALL APPLICATION PACKAGES` (`S-1-15-2-1`) is written in a descriptor's text: the system prints its short name, and a
/// descriptor set from the SID reads back that way.
pub const ALL_APPLICATION_PACKAGES: [&str; 2] = ["AC", "S-1-15-2-1"];

/// What one folder above an approved folder offers the container.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fact {
    /// An entry that applies to the folder itself gives its rights: the session's own, or one for `ALL APPLICATION PACKAGES`.
    Reaches,
    /// The descriptor was read whole and holds no such entry.
    Cannot,
    /// The descriptor could not be read or judged (a user may not read some, and a rights field may be one we do not know).
    Unknown,
}

/// Why the container cannot reach a folder, so the words can say what to do about it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cause {
    /// A folder above it cannot be opened up for the container by this account.
    Ancestor,
    /// A managed policy says an administrator gave the machine the entry, and it is not there.
    MachineGrantMissing,
}

/// What the folders above an approved folder mean for a shell that is to enter it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reach {
    /// Every folder that matters has an entry.
    Fine,
    /// None is known to lack one, but at least one could not be judged: the command is tried, and a refusal to enter is worded.
    Doubtful,
    /// A folder above it is known to have no entry the container can use, and could not be given one.
    Blocked(Cause),
}

/// What the descriptor text of a folder above an approved folder offers, with `session` the SID of the container's profile (its
/// own entry counts), judged by the rights Tier B asks for on an ancestor.
pub fn fact_of(descriptor: &str, session: Option<&str>) -> Fact {
    let mut who = ALL_APPLICATION_PACKAGES.to_vec();

    who.extend(session);

    match dacl::allows(descriptor, &who, RIGHTS) {
        Some(true) => Fact::Reaches,
        Some(false) => Fact::Cannot,
        None => Fact::Unknown,
    }
}

/// The verdict for one approved folder from the facts of the folders above it, outermost first, the drive's root first of all (the
/// list `ancestors::of` makes). The root is not judged. `machine_folder` is the folder a managed policy says carries the machine
/// entry: where that folder is the one that cannot be reached, the cause is the missing entry, not the account.
pub fn verdict(ancestors: &[(String, Fact)], machine_folder: Option<&str>) -> Reach {
    let judged = ancestors.iter().skip(1);
    let mut doubtful = false;

    for (path, fact) in judged {
        match fact {
            Fact::Reaches => {}
            Fact::Unknown => doubtful = true,
            Fact::Cannot => {
                let missing = machine_folder.is_some_and(|folder| same_folder(folder, path));

                return Reach::Blocked(if missing {
                    Cause::MachineGrantMissing
                } else {
                    Cause::Ancestor
                });
            }
        }
    }

    if doubtful {
        Reach::Doubtful
    } else {
        Reach::Fine
    }
}

/// Folder names are compared as text, without regard to case or a trailing separator, in the plain form (`C:\a`, not `\\?\C:\a`).
pub fn same_folder(a: &str, b: &str) -> bool {
    let plain = |text: &str| {
        text.strip_prefix(r"\\?\")
            .unwrap_or(text)
            .trim_end_matches(['\\', '/'])
            .replace('/', "\\")
            .to_lowercase()
    };

    plain(a) == plain(b)
}

/// What a person is told when the container cannot reach `folder`, the approved folder (plain form), or `None` when it can. The only
/// path in it is the one the person approved: no folder above it, and no user's name.
pub fn words(folder: &str, reach: Reach) -> Option<String> {
    match reach {
        Reach::Fine => None,
        Reach::Blocked(Cause::Ancestor) | Reach::Doubtful => Some(format!(
            "the approved folder {folder} is in a place that your Windows account cannot make reachable for the sandbox (a folder above it, such as the one that holds every user's home folder, can only be changed by an administrator). Choose a folder you own at the top of a drive, such as C:\\work, or ask an administrator to allow it"
        )),
        Reach::Blocked(Cause::MachineGrantMissing) => Some(format!(
            "the approved folder {folder} is in a place that needs the machine-wide access entry for the sandbox that this computer's policy expects, and it is not there. Ask an administrator to run `neore-host windows-allow-home-folders`, or choose a folder you own at the top of a drive, such as C:\\work"
        )),
    }
}

/// [`words`] for a folder as a path.
pub fn words_for(folder: &Path, reach: Reach) -> Option<String> {
    words(&folder.to_string_lossy(), reach)
}

/// The shorter form for the agent's start notice, which the desktop cuts at 600 characters ([`NOTICE_ROOM`] is what is left after the
/// decision's own summary, the longest of which is about 260): the cause and the one thing to do, nothing more.
pub fn notice(folder: &str, reach: Reach) -> Option<String> {
    match reach {
        Reach::Blocked(Cause::Ancestor) => Some(format!(
            "The approved folder {folder} is in a place your Windows account cannot make reachable for the sandbox; choose a folder you own at the top of a drive, such as C:\\work"
        )),
        Reach::Blocked(Cause::MachineGrantMissing) => Some(format!(
            "The approved folder {folder} needs the machine-wide sandbox entry this computer's policy expects, and it is not there; ask an administrator to run `neore-host windows-allow-home-folders`"
        )),
        Reach::Fine | Reach::Doubtful => None,
    }
}

/// What the notice may add to a decision's summary and still fit the desktop's 600 characters, for a folder name of 100.
pub const NOTICE_ROOM: usize = 600 - 260 - 100 - 2;

#[cfg(test)]
mod tests {
    use super::*;

    const HOME_PLAIN: &str = "D:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;OICIIO;0x1200a9;;;BU)";
    const SESSION: &str = "S-1-15-2-11-22-33-44-55-66-77";

    fn chain(facts: [Fact; 3]) -> Vec<(String, Fact)> {
        ["C:\\", "C:\\Users", "C:\\Users\\someone"]
            .into_iter()
            .map(str::to_owned)
            .zip(facts)
            .collect()
    }

    #[test]
    fn a_folder_with_no_entry_for_the_container_cannot_be_passed_and_one_with_either_entry_can() {
        assert_eq!(fact_of(HOME_PLAIN, Some(SESSION)), Fact::Cannot);
        assert_eq!(
            fact_of(
                &format!("{HOME_PLAIN}(A;;0x1000a0;;;{SESSION})"),
                Some(SESSION)
            ),
            Fact::Reaches
        );
        assert_eq!(
            fact_of(&format!("{HOME_PLAIN}(A;;0x1000a0;;;AC)"), Some(SESSION)),
            Fact::Reaches
        );
        assert_eq!(
            fact_of(&format!("{HOME_PLAIN}(A;;0x1000a0;;;S-1-15-2-1)"), None),
            Fact::Reaches
        );
        // The session's entry counts only when the caller names the session.
        assert_eq!(
            fact_of(&format!("{HOME_PLAIN}(A;;0x1000a0;;;{SESSION})"), None),
            Fact::Cannot
        );
        // Not enough rights, or only for the children.
        assert_eq!(
            fact_of(&format!("{HOME_PLAIN}(A;;0x80;;;AC)"), None),
            Fact::Cannot
        );
        assert_eq!(
            fact_of(&format!("{HOME_PLAIN}(A;OICIIO;0x1200a9;;;AC)"), None),
            Fact::Cannot
        );
        // A list that cannot be judged is not "none".
        assert_eq!(fact_of("D:", None), Fact::Unknown);
        assert_eq!(fact_of("D:(A;;GR;;;AC)", None), Fact::Unknown);
    }

    #[test]
    fn the_drive_root_is_not_judged_and_an_administrators_chain_is_fine() {
        assert_eq!(
            verdict(&chain([Fact::Cannot, Fact::Reaches, Fact::Reaches]), None),
            Reach::Fine
        );
        assert_eq!(verdict(&chain([Fact::Reaches; 3]), None), Reach::Fine);
        // The same for a folder at the top of a drive: only the root is above it.
        assert_eq!(verdict(&[("D:\\".into(), Fact::Cannot)], None), Reach::Fine);
        assert_eq!(verdict(&[], None), Reach::Fine);
    }

    #[test]
    fn a_folder_above_that_cannot_be_opened_up_blocks_the_folder_below_it() {
        // The measured cases: the home folder of a standard user (C:\Users is the system's), and a folder an administrator made.
        assert_eq!(
            verdict(&chain([Fact::Cannot, Fact::Cannot, Fact::Reaches]), None),
            Reach::Blocked(Cause::Ancestor)
        );
        assert_eq!(
            verdict(&chain([Fact::Reaches, Fact::Reaches, Fact::Cannot]), None),
            Reach::Blocked(Cause::Ancestor)
        );
    }

    #[test]
    fn what_cannot_be_judged_never_refuses_but_is_worded_when_the_shell_then_fails() {
        assert_eq!(
            verdict(&chain([Fact::Cannot, Fact::Unknown, Fact::Reaches]), None),
            Reach::Doubtful
        );
        // A folder known to lack the entry wins over one that is unknown.
        assert_eq!(
            verdict(&chain([Fact::Reaches, Fact::Unknown, Fact::Cannot]), None),
            Reach::Blocked(Cause::Ancestor)
        );
    }

    #[test]
    fn a_policy_that_expects_the_machine_entry_names_it_when_it_is_the_folder_that_lacks_it() {
        let facts = chain([Fact::Cannot, Fact::Cannot, Fact::Reaches]);

        assert_eq!(
            verdict(&facts, Some("c:\\users\\")),
            Reach::Blocked(Cause::MachineGrantMissing)
        );
        assert_eq!(
            verdict(&facts, Some(r"\\?\C:\Users")),
            Reach::Blocked(Cause::MachineGrantMissing)
        );
        // Another folder lacking it is the account's limit as before.
        assert_eq!(
            verdict(&facts, Some(r"C:\Other")),
            Reach::Blocked(Cause::Ancestor)
        );
        // The entry there: nothing to say.
        assert_eq!(
            verdict(
                &chain([Fact::Cannot, Fact::Reaches, Fact::Reaches]),
                Some(r"C:\Users")
            ),
            Reach::Fine
        );
    }

    #[test]
    fn the_words_name_the_cause_and_what_to_do_and_carry_no_path_but_the_approved_one() {
        for reach in [Reach::Blocked(Cause::Ancestor), Reach::Doubtful] {
            let text = words(r"C:\Users\someone\proj", reach).unwrap();

            assert!(text.contains(r"C:\Users\someone\proj"), "{text}");
            assert!(
                text.contains("cannot make reachable for the sandbox"),
                "{text}"
            );
            assert!(
                text.contains("top of a drive") && text.contains("administrator"),
                "{text}"
            );
            // The folders above it are described, never written down (one holds a user's name): once the approved folder and the
            // example are taken out, no path is left.
            let rest = text
                .replace(r"C:\Users\someone\proj", "")
                .replace(r"C:\work", "");

            assert!(
                !rest.contains('\\') && !rest.contains("someone") && !rest.contains("C:"),
                "{rest}"
            );
        }

        let missing = words(
            r"C:\Users\someone\proj",
            Reach::Blocked(Cause::MachineGrantMissing),
        )
        .unwrap();

        assert!(
            missing.contains("windows-allow-home-folders") && missing.contains("policy"),
            "{missing}"
        );
        assert_eq!(words(r"C:\work\proj", Reach::Fine), None);
    }

    #[test]
    fn the_wording_goes_through_the_refusal_and_the_fallback_note_as_one_sentence_each() {
        let text = words(r"C:\work\proj", Reach::Blocked(Cause::Ancestor)).unwrap();
        let refusal = crate::sandbox::confinement_refusal(&text);
        let note = crate::sandbox::confinement_fallback_note(&text);

        // No full stop inside the reason: the refusal and the note add their own.
        assert!(!text.ends_with('.'));
        assert!(
            refusal.contains(&text) && refusal.contains("Require sandbox"),
            "{refusal}"
        );
        assert!(
            note.contains(&text) && note.contains("WITHOUT a sandbox"),
            "{note}"
        );
    }

    #[test]
    fn the_start_notice_names_the_cause_and_fits_what_the_desktop_keeps_of_it() {
        let folder = format!(r"C:\Users\{}", "x".repeat(91));

        assert_eq!(folder.len(), 100);

        for reach in [
            Reach::Blocked(Cause::Ancestor),
            Reach::Blocked(Cause::MachineGrantMissing),
        ] {
            let text = notice(&folder, reach).unwrap();

            assert!(
                text.contains(&folder)
                    && (text.contains("administrator") || text.contains("top of a drive")),
                "{text}"
            );
            assert!(
                text.len() - folder.len() <= NOTICE_ROOM,
                "{} characters: {text}",
                text.len()
            );
        }

        // The ones that are only a guess, or fine, say nothing at start.
        assert_eq!(notice(&folder, Reach::Doubtful), None);
        assert_eq!(notice(&folder, Reach::Fine), None);
    }

    #[test]
    fn folder_names_compare_as_text_in_their_plain_form() {
        assert!(same_folder(r"C:\Users", r"c:\users\"));
        assert!(same_folder(r"\\?\C:\Users", "C:/Users"));
        assert!(!same_folder(r"C:\Users", r"C:\Users\x"));
    }
}
