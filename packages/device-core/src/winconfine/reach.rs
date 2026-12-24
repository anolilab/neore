//! Whether an AppContainer can reach an approved folder at all, judged from the folders above it, and what is said when it cannot.
//!
//! PowerShell's `Set-Location` asks for the attributes of every folder above the one it enters, and a container has access to none
//! of them unless its own entry (or one for `ALL APPLICATION PACKAGES`) is on the folder. Tier B gives each ancestor such an entry
//! ([`super::ancestors`]), which needs the right to change the folder's permissions. A user who is not an administrator has it
//! only on folders they own, so for them a project in their home folder (`C:\Users\<name>\proj`: `C:\Users` is the system's) is
//! out of reach: measured, the shell cannot enter it and the command does not run (`docs/agents/windows-confinement.md`, "Standard
//! user in a home folder"). The drive's root is not one of the folders that matters: the same measurement entered a folder at the top
//! of a drive with the root unopened.
//!
//! [`judge`] is the one place that reads the folders and decides: from their **current** descriptors, every time it is asked, so an
//! administrator's entry made while an agent runs is seen at its next command. Everything else here is plain text work, tested on every
//! platform with a fake store.

use std::path::{Path, PathBuf};

use super::ancestors::{self, RIGHTS};
use super::dacl;
use super::journal::Store;
use crate::winpath;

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
    /// A folder above it has no entry the container can use and could not be given one, **or could not be judged**: what cannot be
    /// shown to work is not tried.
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
    for (path, fact) in ancestors.iter().skip(1) {
        if *fact != Fact::Reaches {
            let missing = machine_folder
                .is_some_and(|folder| winpath::same(Path::new(folder), Path::new(path)));

            return Reach::Blocked(if missing {
                Cause::MachineGrantMissing
            } else {
                Cause::Ancestor
            });
        }
    }

    Reach::Fine
}

/// What the folders above `root` mean for a shell that is to enter it, read from their descriptors **now**.
///
/// - `session` is the profile whose own entry counts (Tier B, after its grant), or `None` before any session exists.
/// - `approved` are all the approved folders: one that lies inside another has that folder's grant already.
/// - `machine_folder` is the folder a managed policy says carries the machine entry (see [`verdict`]).
/// - `can_change` says whether this account may change a folder's permissions, so that a folder a session will open up counts before
///   it has. A caller that has already granted passes a closure that says no: what the descriptors show is then the whole answer.
///
/// A descriptor that cannot be read is [`Fact::Unknown`], which is a block (the owner's rule: what cannot be judged is not run in the
/// sandbox), unless this account may change it.
pub fn judge(
    store: &dyn Store,
    root: &Path,
    session: Option<&str>,
    approved: &[PathBuf],
    machine_folder: Option<&str>,
    can_change: &dyn Fn(&Path) -> bool,
) -> Reach {
    let Ok(folders) = ancestors::of(&root.to_string_lossy()) else {
        return Reach::Fine;
    };
    let facts: Vec<(String, Fact)> = folders
        .into_iter()
        .enumerate()
        .map(|(index, name)| {
            let at = Path::new(&name);
            let fact = if index == 0 || approved.iter().any(|folder| winpath::inside(folder, at)) {
                // The drive's root is not judged, and a folder inside an approved one has that one's grant.
                Fact::Reaches
            } else {
                let read = store
                    .seen(at)
                    .map_or(Fact::Unknown, |seen| fact_of(&seen.dacl, session));

                if read == Fact::Reaches || can_change(at) {
                    Fact::Reaches
                } else {
                    read
                }
            };

            (name, fact)
        })
        .collect();

    verdict(&facts, machine_folder)
}

/// What a person is told when the container cannot reach `folder`, the approved folder (plain form), or `None` when it can. The only
/// path in it is the one the person approved: no folder above it, and no user's name.
pub fn words(folder: &str, reach: Reach) -> Option<String> {
    match reach {
        Reach::Fine => None,
        Reach::Blocked(Cause::Ancestor) => Some(format!(
            "the approved folder {folder} is in a place that your Windows account cannot make reachable for the sandbox (a folder above it, such as the one that holds every user's home folder, can only be changed by an administrator). Choose a folder you own at the top of a drive, such as C:\\work, or ask an administrator to allow it"
        )),
        Reach::Blocked(Cause::MachineGrantMissing) => Some(format!(
            "the approved folder {folder} is in a place that needs the machine-wide access entry for the sandbox that this computer's policy expects, and it is not there. Ask an administrator to run `neore-host windows-allow-home-folders`, or choose a folder you own at the top of a drive, such as C:\\work"
        )),
    }
}

/// The shorter form for the agent's start notice, which the desktop cuts at 600 characters (`winconfine::notice` composes it and
/// tests the whole): the cause and the one thing to do, nothing more.
pub fn notice(folder: &str, reach: Reach) -> Option<String> {
    match reach {
        Reach::Fine => None,
        Reach::Blocked(Cause::Ancestor) => Some(format!(
            "The approved folder {folder} is in a place your Windows account cannot make reachable for the sandbox; choose a folder you own at the top of a drive, such as C:\\work"
        )),
        Reach::Blocked(Cause::MachineGrantMissing) => Some(format!(
            "The approved folder {folder} needs the machine-wide sandbox entry this computer's policy expects, and it is not there; ask an administrator to run `neore-host windows-allow-home-folders`"
        )),
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    use super::super::journal::{Edit, Seen};
    use super::super::tree::{Facts, Tree};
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

    /// A few folders and their descriptors, which a test changes between two judgements, as an administrator does. A folder with no
    /// descriptor cannot be read.
    #[derive(Default)]
    struct Folders(RefCell<BTreeMap<String, String>>);

    impl Folders {
        fn with(list: &[(&str, &str)]) -> Folders {
            Folders(RefCell::new(
                list.iter()
                    .map(|(path, dacl)| ((*path).to_owned(), (*dacl).to_owned()))
                    .collect(),
            ))
        }

        fn set(&self, path: &str, dacl: &str) {
            self.0.borrow_mut().insert(path.to_owned(), dacl.to_owned());
        }
    }

    impl Tree for Folders {
        fn facts(&self, _: &Path) -> Result<Facts, String> {
            Err("not used".into())
        }

        fn children(&self, _: &Path) -> Result<Vec<PathBuf>, String> {
            Ok(Vec::new())
        }
    }

    impl Store for Folders {
        fn seen(&self, path: &Path) -> Result<Seen, String> {
            let dacl = self
                .0
                .borrow()
                .get(&*path.to_string_lossy())
                .cloned()
                .ok_or("access is denied")?;

            Ok(Seen {
                facts: Facts {
                    dir: true,
                    reparse: false,
                    links: 1,
                    identity: (1, 1),
                },
                dacl,
            })
        }

        fn edit(
            &self,
            _: &Path,
            _: &mut dyn FnMut(&Seen) -> Result<Edit, String>,
        ) -> Result<Option<String>, String> {
            Err("judging changes nothing".into())
        }

        fn exists(&self, _: &Path) -> bool {
            true
        }
    }

    /// A standard user's computer: the profile folder is theirs, `C:\Users` is the system's.
    fn standard_user() -> Folders {
        Folders::with(&[
            ("C:\\Users", HOME_PLAIN),
            (
                "C:\\Users\\someone",
                "D:PAI(A;OICI;FA;;;S-1-5-21-1-2-3-1001)(A;OICI;FA;;;SY)(A;;0x1000a0;;;S-1-15-2-11-22-33-44-55-66-77)",
            ),
        ])
    }

    fn judged(
        folders: &Folders,
        session: Option<&str>,
        approved: &[&str],
        machine: Option<&str>,
    ) -> Reach {
        let approved: Vec<PathBuf> = approved.iter().map(PathBuf::from).collect();

        judge(
            folders,
            Path::new(r"C:\Users\someone\proj"),
            session,
            &approved,
            machine,
            &|_| false,
        )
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
    fn a_folder_above_that_cannot_be_opened_up_or_cannot_be_judged_blocks_the_folder_below_it() {
        // The measured cases: the home folder of a standard user (C:\Users is the system's), and a folder an administrator made.
        for facts in [
            [Fact::Cannot, Fact::Cannot, Fact::Reaches],
            [Fact::Reaches, Fact::Reaches, Fact::Cannot],
            // Not judged is blocked too: the owner's rule.
            [Fact::Cannot, Fact::Unknown, Fact::Reaches],
            [Fact::Reaches, Fact::Reaches, Fact::Unknown],
        ] {
            assert_eq!(
                verdict(&chain(facts), None),
                Reach::Blocked(Cause::Ancestor),
                "{facts:?}"
            );
        }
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
    fn a_folder_that_is_blocked_stays_blocked_and_is_judged_fine_the_moment_an_entry_is_there() {
        let folders = standard_user();

        // Judged again and again: the same answer while nothing changes.
        for _ in 0..3 {
            assert_eq!(
                judged(&folders, Some(SESSION), &[r"C:\Users\someone\proj"], None),
                Reach::Blocked(Cause::Ancestor)
            );
        }

        // An administrator runs the grant while the agent runs: the next judgement sees it, with no restart.
        folders.set("C:\\Users", &format!("{HOME_PLAIN}(A;;0x1000a0;;;AC)"));

        for _ in 0..3 {
            assert_eq!(
                judged(&folders, Some(SESSION), &[r"C:\Users\someone\proj"], None),
                Reach::Fine
            );
        }

        // And the removal: blocked again.
        folders.set("C:\\Users", HOME_PLAIN);

        assert_eq!(
            judged(&folders, Some(SESSION), &[r"C:\Users\someone\proj"], None),
            Reach::Blocked(Cause::Ancestor)
        );
    }

    #[test]
    fn the_sessions_own_entry_makes_a_folder_fine_and_one_that_cannot_be_read_is_blocked() {
        let folders = standard_user();

        folders.set(
            "C:\\Users",
            &format!("{HOME_PLAIN}(A;;0x1000a0;;;{SESSION})"),
        );

        assert_eq!(
            judged(&folders, Some(SESSION), &[r"C:\Users\someone\proj"], None),
            Reach::Fine
        );
        // Not the session's: another profile's entry does not count.
        assert_eq!(
            judged(
                &folders,
                Some("S-1-15-2-9-9-9-9-9-9-9"),
                &[r"C:\Users\someone\proj"],
                None
            ),
            Reach::Blocked(Cause::Ancestor)
        );

        // A folder the account cannot even read the permissions of.
        let hidden = Folders::with(&[("C:\\Users", HOME_PLAIN)]);

        assert_eq!(
            judged(&hidden, Some(SESSION), &[r"C:\Users\someone\proj"], None),
            Reach::Blocked(Cause::Ancestor)
        );
    }

    #[test]
    fn a_folder_this_account_may_change_counts_before_a_session_has_changed_it() {
        let folders = standard_user();
        let approved = [PathBuf::from(r"C:\Users\someone\proj")];
        let root = Path::new(r"C:\Users\someone\proj");

        // The start notice, before any session: `C:\Users` cannot be changed, `C:\Users\someone` can.
        assert_eq!(
            judge(&folders, root, None, &approved, None, &|path| path
                != Path::new(r"C:\Users")),
            Reach::Blocked(Cause::Ancestor)
        );
        // An administrator may change every one.
        assert_eq!(
            judge(&folders, root, None, &approved, None, &|_| true),
            Reach::Fine
        );
    }

    #[test]
    fn a_folder_inside_another_approved_one_and_one_at_the_top_of_a_drive_are_fine() {
        let folders = Folders::default();

        // The drive's root alone is above it, and is not judged.
        assert_eq!(
            judge(&folders, Path::new(r"D:\work"), None, &[], None, &|_| false),
            Reach::Fine
        );
        // The folders between `C:\a` and the root lie inside an approved folder, which has its grant: nothing is read.
        let inner = judge(
            &standard_user(),
            Path::new(r"C:\a\b\c"),
            None,
            &[PathBuf::from(r"C:\a")],
            None,
            &|_| false,
        );

        assert_eq!(inner, Reach::Fine);
        // The policy expects the machine entry and the folder lacks it.
        assert_eq!(
            judged(
                &standard_user(),
                None,
                &[r"C:\Users\someone\proj"],
                Some(r"C:\Users")
            ),
            Reach::Blocked(Cause::MachineGrantMissing)
        );
    }

    #[test]
    fn the_words_name_the_cause_and_what_to_do_and_carry_no_path_but_the_approved_one() {
        let text = words(r"C:\Users\someone\proj", Reach::Blocked(Cause::Ancestor)).unwrap();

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
        assert_eq!(notice(r"C:\work\proj", Reach::Fine), None);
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
}
