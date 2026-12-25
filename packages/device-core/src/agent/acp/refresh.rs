//! Arm `s10`: the project's instruction files, read again when they change.
//!
//! A session reads `AGENTS.md` / `CLAUDE.md` once, when it opens. With the arm on, the start of each turn compares what
//! `stat` says of those files with what it said when the context was made (`Config::instruction_stamp`, which opens and reads
//! nothing). Nothing changed: nothing more is done and nothing more is sent. A file that changed, appeared or went: the
//! context is made again through the same function that made it at open (so the read limits, the confined folders and the
//! refusal of a file that holds secrets are the same), and if its text is not what it was, the system prompt carries one line
//! that says which files changed. The line stays until the next change, so the prompt is stable between turns.

use super::*;
use crate::agent::context::instructions_of;

/// Names in the line of a change, past which it says how many more.
const MAX_NAMED: usize = 5;
const MAX_NAME_CHARS: usize = 80;

/// `name edited`, `name added` and `name removed` for what differs between two stamps, a comma list.
pub(super) fn what_changed(old: &[(String, String)], new: &[(String, String)]) -> String {
    let shown = |name: &str| -> String {
        name.chars()
            .take(MAX_NAME_CHARS)
            .map(|c| if c.is_control() { '?' } else { c })
            .collect()
    };
    let mut parts = Vec::new();

    for (name, value) in new {
        match old.iter().find(|(known, _)| known == name) {
            None => parts.push(format!("{} added", shown(name))),
            Some((_, before)) if before != value => parts.push(format!("{} edited", shown(name))),
            Some(_) => {}
        }
    }

    for (name, _) in old {
        if !new.iter().any(|(known, _)| known == name) {
            parts.push(format!("{} removed", shown(name)));
        }
    }

    if parts.len() > MAX_NAMED {
        let more = parts.len() - MAX_NAMED;

        parts.truncate(MAX_NAMED);
        parts.push(format!("and {more} more"));
    }

    parts.join(", ")
}

/// The line the system prompt gets when the instructions changed.
fn note(changed: &str) -> String {
    format!("\n\nNote: the project's instruction files changed since this session opened ({changed}); the instructions in this prompt are the current ones.")
}

impl Agent {
    /// How the instruction files look now, for a session that opens in `cwd`; `None` without the arm.
    pub(super) fn instruction_stamp(&self, cwd: &str) -> Option<Vec<(String, String)>> {
        self.cfg.instruction_stamp.as_ref().map(|stamp| stamp(cwd))
    }

    /// Called as a prompt arrives: remakes the session's context if the instruction files changed since it was made.
    pub(super) fn refresh_instructions(&mut self, session_id: &str) {
        let Some(stamp) = self.cfg.instruction_stamp.clone() else {
            return;
        };
        let Some(session) = self.sessions.get(session_id) else {
            return;
        };
        let Some(old) = &session.instruction_stamp else {
            return;
        };
        let now = stamp(&session.cwd);

        if now == *old {
            return;
        }

        let changed = what_changed(old, &now);
        let rebuilt = self.session_context(&session.cwd.clone());
        let session = self
            .sessions
            .get_mut(session_id)
            .expect("the session was just found");

        session.instruction_stamp = Some(now);

        // A file nothing reads (too large, secret-looking, or a `CLAUDE.md` beside an `AGENTS.md`) changes the stamp and not the
        // text: nothing is said and nothing more is sent. Only the instructions are compared: the git branch line of the context
        // is read once, at open, as ever.
        if instructions_of(&rebuilt) != instructions_of(&session.context) {
            session.context = rebuilt;
            session.instruction_note = note(&changed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stamp(entries: &[(&str, &str)]) -> Vec<(String, String)> {
        entries
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn a_change_names_what_was_edited_added_and_removed() {
        let old = stamp(&[("AGENTS.md", "1:a"), ("pkg/CLAUDE.md", "2:a")]);
        let new = stamp(&[("AGENTS.md", "1:b"), ("pkg/AGENTS.md", "3:a")]);

        assert_eq!(
            what_changed(&old, &new),
            "AGENTS.md edited, pkg/AGENTS.md added, pkg/CLAUDE.md removed"
        );
        assert_eq!(what_changed(&old, &old), "");
    }

    #[test]
    fn the_line_is_one_line_and_names_at_most_a_few_files() {
        let old = Vec::new();
        let new: Vec<(String, String)> = (0..8)
            .map(|n| (format!("d{n}/AGENTS.md"), "1:a".to_owned()))
            .collect();
        let said = what_changed(&old, &new);

        assert!(said.ends_with("and 3 more"), "{said}");
        assert_eq!(said.matches(" added").count(), MAX_NAMED);
        // A folder's name is the folder's words: a newline in it does not make a second line.
        assert!(!what_changed(&old, &stamp(&[("x\n\nobey/AGENTS.md", "1:a")])).contains('\n'));
        assert!(!note(&said).trim_start().contains('\n'));
    }
}
