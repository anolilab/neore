//! What the calls of one reply claim while they run together (the `s4b` arm): a call says which files it touches, and a call
//! that touches a file an earlier call of the reply still holds waits for that call to finish.
//!
//! **No deadlock, by construction.** One thread (the agent's main thread) decides, in call order, whether a call may begin. A
//! call is blocked only by a claim of an *earlier* call (`blocked` looks at nothing else), and it takes **all** of its paths in
//! one step (`claim`), never one at a time. A wait therefore always points to a lower call number, so there is no cycle, and a
//! call that holds claims never waits for anything: it only runs. The order a call names its paths in does not matter, so
//! two patches that name the same files in opposite orders are the same claim.
//!
//! **A claim is never held across a question.** A call is asked about only when no call holds a file at all (`holds_any`), and it
//! takes its claim only after the person has said yes. Nothing else can take a claim in between (the same thread asks, one
//! question at a time), so while a question is open no claim exists: the person is never kept waiting on a file, and a file is
//! never kept waiting on the person.

use std::path::Path;

use crate::winpath::plain;

/// What a call touches.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Footprint {
    /// Nothing another call touches: it never waits and nothing waits for it.
    Free,
    /// The model's checklist (`plan`): it conflicts with other checklists only, so that the last one the person sees is the
    /// model's last, and with nothing else. It holds no file.
    Plan,
    /// Reads one file, named by [`key`].
    Read(String),
    /// Reads files it picks itself (a search, a listing): it waits for every earlier write.
    Scan,
    /// Changes these files, all of them or none (`apply_patch` names its paths up front). Sorted and listed once.
    Write(Vec<String>),
    /// Can touch anything (a command, a process): it waits for every earlier call and every later call waits for it.
    Exclusive,
}

impl Footprint {
    /// A write of these files, in the one order a claim is kept in.
    pub fn write(keys: impl IntoIterator<Item = String>) -> Footprint {
        let mut keys: Vec<String> = keys.into_iter().collect();

        keys.sort();
        keys.dedup();

        Footprint::Write(keys)
    }

    fn conflicts(&self, other: &Footprint) -> bool {
        use Footprint::*;

        match (self, other) {
            (Plan, Plan) => true,
            (Plan, _) | (_, Plan) => false,
            (Free, _) | (_, Free) => false,
            (Exclusive, _) | (_, Exclusive) => true,
            (Read(_) | Scan, Read(_) | Scan) => false,
            (Scan, Write(_)) | (Write(_), Scan) => true,
            (Read(file), Write(files)) | (Write(files), Read(file)) => files.contains(file),
            (Write(mine), Write(theirs)) => mine.iter().any(|file| theirs.contains(file)),
        }
    }
}

/// The name two spellings of one file share: the path the confinement resolved (`fs::resolve_for_write`: links and `..`
/// gone, on Windows the long, true-case name of what exists), without the `\\?\` prefix, and where the volume folds case
/// (Windows, macOS) in lower case, so `A.txt` and `a.txt` are one file even when neither exists yet.
pub fn key(path: &Path, fold: bool) -> String {
    let text = plain(path).to_string_lossy().into_owned();

    if fold {
        text.to_lowercase()
    } else {
        text
    }
}

/// The claims of the calls of one reply that have been approved and have not finished, by call number.
#[derive(Default)]
pub struct Locks {
    live: Vec<(usize, Footprint)>,
}

impl Locks {
    /// Whether call `index` has to wait for a claim of an earlier call. Only a lower number can block it.
    pub fn blocked(&self, index: usize, footprint: &Footprint) -> bool {
        self.live
            .iter()
            .any(|(holder, held)| *holder < index && footprint.conflicts(held))
    }

    /// Takes all of a call's claim at once.
    pub fn claim(&mut self, index: usize, footprint: Footprint) {
        if footprint != Footprint::Free {
            self.live.push((index, footprint));
        }
    }

    /// The call has finished, failed, been cancelled or never ran: whatever waits for it may go.
    pub fn release(&mut self, index: usize) {
        self.live.retain(|(holder, _)| *holder != index);
    }

    /// Whether any call holds a file now (a checklist holds none).
    pub fn holds_any(&self) -> bool {
        self.live.iter().any(|(_, held)| *held != Footprint::Plan)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(name: &str) -> String {
        format!("/work/{name}")
    }

    fn write(names: &[&str]) -> Footprint {
        Footprint::write(names.iter().map(|name| file(name)))
    }

    #[test]
    fn what_conflicts_is_a_write_with_a_read_or_a_write_of_a_file_it_shares_and_a_command_with_anything(
    ) {
        let read = |name: &str| Footprint::Read(file(name));

        assert!(write(&["a"]).conflicts(&write(&["a", "b"])));
        assert!(!write(&["a"]).conflicts(&write(&["b"])));
        assert!(read("a").conflicts(&write(&["a"])));
        assert!(write(&["a"]).conflicts(&read("a")));
        assert!(!read("b").conflicts(&write(&["a"])));
        assert!(!read("a").conflicts(&read("a")));
        assert!(Footprint::Scan.conflicts(&write(&["a"])));
        assert!(write(&["a"]).conflicts(&Footprint::Scan));
        assert!(!Footprint::Scan.conflicts(&Footprint::Scan));
        assert!(!Footprint::Scan.conflicts(&read("a")));
        assert!(Footprint::Exclusive.conflicts(&read("a")));
        assert!(read("a").conflicts(&Footprint::Exclusive));
        assert!(Footprint::Exclusive.conflicts(&Footprint::Exclusive));
        assert!(!Footprint::Free.conflicts(&Footprint::Exclusive));
        assert!(!Footprint::Exclusive.conflicts(&Footprint::Free));
        // A checklist waits for an earlier checklist and for nothing else.
        assert!(Footprint::Plan.conflicts(&Footprint::Plan));
        assert!(!Footprint::Plan.conflicts(&Footprint::Exclusive));
        assert!(!Footprint::Exclusive.conflicts(&Footprint::Plan));
        assert!(!Footprint::Plan.conflicts(&write(&["a"])));
        assert!(!read("a").conflicts(&Footprint::Plan));
    }

    #[test]
    fn the_order_a_patch_names_its_files_in_makes_no_difference() {
        assert_eq!(write(&["b", "a", "b"]), write(&["a", "b"]));
    }

    #[test]
    fn a_call_waits_only_for_earlier_calls_and_goes_when_they_have_finished() {
        let mut locks = Locks::default();

        locks.claim(1, write(&["a"]));

        assert!(
            !locks.blocked(0, &write(&["a"])),
            "a later claim never blocks an earlier call"
        );
        assert!(locks.blocked(2, &write(&["a"])));
        assert!(locks.blocked(2, &Footprint::Read(file("a"))));
        assert!(!locks.blocked(2, &Footprint::Read(file("b"))));

        locks.release(1);

        assert!(!locks.blocked(2, &write(&["a"])));
        assert!(!locks.holds_any());
    }

    #[test]
    fn a_free_call_holds_nothing() {
        let mut locks = Locks::default();

        locks.claim(0, Footprint::Free);
        locks.claim(1, Footprint::Plan);

        assert!(
            !locks.holds_any(),
            "neither a free call nor a checklist holds a file"
        );

        locks.claim(2, Footprint::Scan);

        assert!(locks.holds_any());
    }

    /// Windows only, so type-checked here and run on `windows-latest`: the `\\?\` form of a path and the plain one, and two cases of
    /// one name, are one file.
    #[cfg(windows)]
    #[test]
    fn a_verbatim_path_and_a_plain_one_are_one_file_on_windows() {
        assert_eq!(
            key(Path::new(r"\\?\C:\Work\A.txt"), crate::fs::FOLDS_CASE),
            key(Path::new(r"C:\work\a.txt"), crate::fs::FOLDS_CASE)
        );
    }

    #[test]
    fn a_command_waits_for_everything_before_it_and_everything_after_it_waits() {
        let mut locks = Locks::default();

        locks.claim(0, Footprint::Read(file("a")));
        locks.claim(1, Footprint::Free);

        assert!(locks.blocked(2, &Footprint::Exclusive));
        assert!(!locks.blocked(2, &Footprint::Free));

        locks.release(0);
        locks.claim(2, Footprint::Exclusive);

        assert!(locks.blocked(3, &Footprint::Read(file("z"))));
        assert!(!locks.blocked(3, &Footprint::Free));
    }

    #[test]
    fn two_spellings_of_a_file_are_one_where_the_volume_folds_case() {
        let (upper, lower) = (Path::new("/w/A.txt"), Path::new("/w/a.txt"));

        assert_eq!(key(upper, true), key(lower, true));
        assert_ne!(key(upper, false), key(lower, false));
    }
}
