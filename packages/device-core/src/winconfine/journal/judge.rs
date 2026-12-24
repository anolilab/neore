//! The two decisions about one object that must be right whatever the store is, as pure functions both stores and the tests share.
//!
//! **Before a change** ([`still_as_planned`]): the object is the one the plan saw, a plain object still, with the descriptor the plan
//! recorded. **At the end** ([`undo`]): what to write back. The journal holds each object's original text, but what the object
//! holds *now* is judged first: a descriptor the person edited during the session, a file whose name now leads to another file (the
//! names of two files swapped), and a file that gained a second name are not the object the journal recorded, and writing the
//! recorded text over them would undo the person's own change or put one file's permissions on another.

use super::super::dacl;
use super::{Object, Seen};

/// Whether `seen` is still what `planned` recorded: not a link or a file with several names, the same object, the same descriptor.
pub fn still_as_planned(seen: &Seen, planned: &Object) -> Result<(), String> {
    if let Some(why) = seen.facts.hidden_from_path_rules() {
        return Err(format!("became {why} after the plan"));
    }

    if seen.facts.identity != planned.identity {
        return Err("is another object than the plan saw".into());
    }

    if seen.dacl != planned.original {
        return Err("changed after the plan".into());
    }

    Ok(())
}

/// What the end of a session does to one object.
#[derive(Debug, PartialEq, Eq)]
pub enum Undo {
    /// Nothing: it has its original descriptor (the grant never reached it, or this is a second recovery).
    Nothing,
    /// The object is as the session left it: write the original back, exactly.
    Restore(String),
    /// Someone changed it during the session: take out the session's own entries and keep everything else as it is now.
    KeepTheirs(String),
    /// It is not the object the journal recorded (another file under the name, a link, a file with several names now): left alone.
    Replaced(String),
}

/// What to do with `seen`, for an object `recorded` and the session's identity `sid`.
pub fn undo(seen: &Seen, recorded: &Object, sid: &str) -> Undo {
    if let Some(why) = seen.facts.hidden_from_path_rules() {
        return Undo::Replaced(format!("it is {why} now"));
    }

    if seen.facts.identity != recorded.identity {
        return Undo::Replaced("another object has its name now".into());
    }

    if seen.dacl == recorded.original {
        return Undo::Nothing;
    }

    // As the session left it: the text it read back after the change, or (a crash before that was written down) the original with
    // the session's entry in it.
    let ours = match &recorded.granted {
        Some(granted) => &seen.dacl == granted,
        None => dacl::without_ace(&seen.dacl, sid).as_deref() == Some(recorded.original.as_str()),
    };

    if ours {
        return Undo::Restore(recorded.original.clone());
    }

    match dacl::without_ace(&seen.dacl, sid) {
        Some(theirs) => Undo::KeepTheirs(theirs),
        None => Undo::Nothing,
    }
}
