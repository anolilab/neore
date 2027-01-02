//! How an action is put in front of the person who allows it.

use std::path::Path;
use std::time::Duration;

use super::{tail_utf8, Action, JobCall};
use crate::unseen::{self, TextKind};

/// What a prompt says about an action.
pub struct Worded {
    pub text: String,
    /// The text holds a character nobody explains (a direction override, a zero-width space, a lone carriage return): the prompt
    /// then carries a warning line of its own.
    pub hidden: bool,
}

impl Action {
    /// [`Action::detail`] of a shell command that stays running and wakes its chat as it ends, `limit` its longest run.
    pub fn wake_detail(&self, limit: Duration) -> Option<Worded> {
        matches!(self, Action::Shell { .. }).then(|| {
            self.worded(&format!(
                "keeps running in the background after the answer, at most {} minutes; when it ends, the end of its output is sent to the chat and the assistant answers once",
                limit.as_secs() / 60
            ))
        })
    }

    /// [`Action::detail`] of a shell command that may stay running; `now` when it was asked to start that way.
    pub fn background_detail(&self, now: bool) -> Option<Worded> {
        let Action::Shell { timeout, .. } = self else {
            return None;
        };
        let when = if now {
            "keeps running in the background after the answer, at most 12 hours".to_owned()
        } else {
            format!(
                "moves to the background after at most {} s, and runs at most 30 minutes",
                timeout.as_secs()
            )
        };

        Some(self.worded(&when))
    }

    /// What the person is shown. Every hidden character of what an agent wrote is spelled out where it stands (`unseen`),
    /// and a file's content is cut in the middle with a line that says how much is left out ([`preview_ends`]).
    pub fn detail(&self) -> Worded {
        self.worded(&format!("stops after {} s", self.timeout_secs()))
    }

    fn timeout_secs(&self) -> u64 {
        match self {
            Action::Shell { timeout, .. } => timeout.as_secs(),
            _ => 0,
        }
    }

    /// `when` is how a shell command's run is bounded.
    fn worded(&self, when: &str) -> Worded {
        let mut seen = Seen::default();
        let text = match self {
            Action::ComputerSkills(request) => request.detail(),
            Action::GlobalInstructions(request) => request.detail(),
            Action::List(path) => format!("List the folder {}", seen.path(path)),
            Action::Read(path) => format!("Read the file {}", seen.path(path)),
            Action::Write {
                content,
                overwrite,
                path,
                ..
            } => format!(
                "{} {} ({} bytes):\n{}",
                if *overwrite { "Overwrite" } else { "Create" },
                seen.path(path),
                content.len(),
                seen.file_preview(content)
            ),
            Action::Shell {
                command,
                cwd,
                sandbox_note,
                ..
            } => format!(
                "{sandbox_note}\n\nRun in {} ({when}):\n{}",
                seen.path(cwd),
                seen.text(command)
            ),
            Action::Job(JobCall::Read { id, .. }) => {
                format!("Read the output of the background command {id}")
            }
            Action::Job(JobCall::Stop { id }) => format!("Stop the background command {id}"),
            Action::Job(JobCall::StopChat) => "Stop this chat's background commands".to_owned(),
            // The desktop words it from what is on screen (`engine/panel.rs`).
            Action::Panel(request) => format!("Use {} ({})", request.surface.name(), request.tool),
            Action::Mcp {
                arguments,
                sandbox_note,
                server,
                tool,
                ..
            } => format!(
                "{sandbox_note}\n\nCall {} on the local MCP server \"{}\" ({} {})\n{}",
                seen.text(tool),
                seen.text(&server.name),
                seen.text(&server.command),
                seen.text(&server.args.join(" ")),
                seen.arguments(arguments)
            ),
        };

        Worded {
            text,
            hidden: seen.alarm,
        }
    }
}

/// Spells the hidden characters of what is put in front of a person, and remembers whether any of them was unexplained.
#[derive(Default)]
pub(crate) struct Seen {
    pub(crate) alarm: bool,
}

impl Seen {
    /// A command, a path, a name: a carriage return and a look-alike space matter.
    pub(crate) fn text(&mut self, text: &str) -> String {
        self.spell(text, TextKind::Command)
    }

    /// A tool's arguments, written as JSON for the person to read. Whether they warn is judged on their strings, which hold the raw
    /// characters: written as JSON a carriage return is already `\r` and an escape character `\u001b`, and so hides nothing. An MCP
    /// tool's `content` is its own word, never a file, whatever the tool is called.
    pub(crate) fn arguments(&mut self, value: &serde_json::Value) -> String {
        let spelled = unseen::spell_input("", value);

        self.alarm |= spelled.alarm;

        spelled.text
    }

    fn path(&mut self, path: &Path) -> String {
        self.text(&path.display().to_string())
    }

    fn spell(&mut self, text: &str, kind: TextKind) -> String {
        let spelled = unseen::spell(text, kind);

        self.alarm |= spelled.alarm;

        spelled.text
    }

    /// [`preview_ends`] of a file's content, spelled. The whole content is judged once, and only what is drawn is cut: a hidden
    /// character in the part left out raises the warning, and the line between the two parts says how many there are.
    pub(crate) fn file_preview(&mut self, content: &str) -> String {
        let preview = preview_ends(content, PREVIEW_HEAD, PREVIEW_TAIL);

        if preview.tail.is_none() {
            return self.spell(content, TextKind::File);
        }

        let tail_start = preview.head.len() + preview.left_out;
        let parts = unseen::spell_parts(content, preview.head.len(), tail_start);

        self.alarm |= parts.alarm;

        let among = match parts.middle_alarms {
            0 => String::new(),
            1 => "; 1 hidden character is among them".to_owned(),
            count => format!("; {count} hidden characters are among them"),
        };

        format!(
            "{}\n[… {} bytes left out of {}{among} …]\n{}",
            parts.head,
            preview.left_out,
            content.len(),
            parts.tail
        )
    }
}

/// How much of the start and of the end of a file's content the prompt shows. With the line between them, a person sees that
/// the middle was left out and how much.
const PREVIEW_HEAD: usize = 1000;
const PREVIEW_TAIL: usize = 1000;

/// The start and the end of a text, cut on characters, and how many bytes lie between them. `tail` is `None` when the whole text fits.
struct Ends<'a> {
    head: &'a str,
    left_out: usize,
    tail: Option<&'a str>,
}

fn preview_ends(text: &str, head: usize, tail: usize) -> Ends<'_> {
    if text.len() <= head + tail {
        return Ends {
            head: text,
            left_out: 0,
            tail: None,
        };
    }

    let mut end = head;

    while !text.is_char_boundary(end) {
        end -= 1;
    }

    // The two never overlap: the text is longer than both together.
    let tail = tail_utf8(text, tail);

    Ends {
        head: &text[..end],
        left_out: text.len() - end - tail.len(),
        tail: Some(tail),
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::roots;
    use super::super::{plan_builtin, ShellSettings};
    use super::*;
    use serde_json::{json, Value};

    fn unsandboxed() -> ShellSettings {
        ShellSettings {
            allow_unsandboxed: true,
            ..ShellSettings::default()
        }
    }

    #[test]
    fn a_command_with_hidden_characters_is_shown_spelled_and_runs_unchanged() {
        let (_dir, roots) = roots("hidden-command");
        let command = "echo safe \u{202e}tpircs\u{200b}x";
        let action = plan_builtin(
            "shell_run",
            &json!({ "command": command }),
            &roots,
            unsandboxed(),
        )
        .unwrap()
        .unwrap();
        let detail = action.detail().text;

        assert!(
            detail.contains("echo safe <U+202E>tpircs<U+200B>x"),
            "{detail}"
        );
        assert!(!detail.contains('\u{202e}') && !detail.contains('\u{200b}'));
        assert!(action.detail().hidden);
        // What runs is the command as it was written.
        assert_eq!(action.shell_start().unwrap().0, command);
        assert!(
            !plan_builtin(
                "shell_run",
                &json!({ "command": "echo a \u{1F468}\u{200d}\u{1F469}" }),
                &roots,
                unsandboxed()
            )
            .unwrap()
            .unwrap()
            .detail()
            .hidden
        );
    }

    #[test]
    fn a_carriage_return_in_a_command_warns_but_not_in_a_files_lines() {
        let (_dir, roots) = roots("carriage-return");
        let plan = |tool: &str, input: Value| {
            plan_builtin(tool, &input, &roots, unsandboxed())
                .unwrap()
                .unwrap()
        };

        assert!(
            plan("shell_run", json!({ "command": "echo a\r\nls" }))
                .detail()
                .hidden
        );
        assert!(
            !plan(
                "fs_write",
                json!({ "path": "w.txt", "content": "a\r\nb\r\n" })
            )
            .detail()
            .hidden
        );
        assert!(
            plan("fs_write", json!({ "path": "w.txt", "content": "a\rb" }))
                .detail()
                .hidden
        );
    }

    #[test]
    fn a_long_file_is_shown_by_its_start_and_its_end_with_the_size_left_out_said() {
        let (_dir, roots) = roots("long-file");
        let content = format!(
            "{}{}{}",
            "a".repeat(1000),
            "m".repeat(2500),
            "z".repeat(1000)
        );
        let action = plan_builtin(
            "fs_write",
            &json!({ "path": "big.txt", "content": content }),
            &roots,
            unsandboxed(),
        )
        .unwrap()
        .unwrap();
        let detail = action.detail().text;

        assert!(detail.contains("(4500 bytes)"), "{detail}");
        assert!(detail.contains(&format!(
            "{}\n[… 2500 bytes left out of 4500 …]\n{}",
            "a".repeat(1000),
            "z".repeat(1000)
        )));
        assert!(!detail.contains(&"m".repeat(10)));

        let short = plan_builtin(
            "fs_write",
            &json!({ "path": "s.txt", "content": "m".repeat(2000) }),
            &roots,
            unsandboxed(),
        )
        .unwrap()
        .unwrap();

        assert!(!short.detail().text.contains("left out"));
    }

    #[test]
    fn a_hidden_character_in_the_part_left_out_still_warns_and_is_counted() {
        let (_dir, roots) = roots("hidden-middle");
        let write = |content: String| {
            plan_builtin(
                "fs_write",
                &json!({ "path": "big.txt", "content": content }),
                &roots,
                unsandboxed(),
            )
            .unwrap()
            .unwrap()
        };
        let middle = |hidden: &str| {
            format!(
                "{}{}{hidden}{}{}",
                "a".repeat(1000),
                "m".repeat(1200),
                "m".repeat(1200),
                "z".repeat(1000)
            )
        };

        let one = write(middle("\r"));

        assert!(one.detail().hidden);
        assert!(
            one.detail()
                .text
                .contains("; 1 hidden character is among them …]"),
            "{}",
            one.detail().text
        );

        let two = write(middle("\u{1b}\u{202e}"));

        assert!(two
            .detail()
            .text
            .contains("; 2 hidden characters are among them …]"));

        // A look-alike space or a private use character there is not a warning.
        let quiet = write(middle("\u{a0}\u{e000}"));

        assert!(!quiet.detail().hidden);
        assert!(!quiet.detail().text.contains("among them"));
        assert!(!write(middle("")).detail().hidden);
    }

    #[test]
    fn a_look_alike_space_is_marked_in_a_command_and_a_path_but_not_in_a_file() {
        let (_dir, roots) = roots("spaces");
        let shell = plan_builtin(
            "shell_run",
            &json!({ "command": "rm\u{a0}-rf x" }),
            &roots,
            unsandboxed(),
        )
        .unwrap()
        .unwrap();

        assert!(shell.detail().text.contains("rm<U+00A0>-rf x"));
        assert!(!shell.detail().hidden);

        let file = plan_builtin(
            "fs_write",
            &json!({ "path": "w.txt", "content": "Prix\u{a0}: 10\u{202f}\u{20ac}" }),
            &roots,
            unsandboxed(),
        )
        .unwrap()
        .unwrap();

        assert!(file
            .detail()
            .text
            .contains("Prix\u{a0}: 10\u{202f}\u{20ac}"));
    }

    #[test]
    fn a_cut_between_a_carriage_return_and_its_line_feed_is_no_hidden_character() {
        let (_dir, roots) = roots("crlf-cut");
        let write = |content: String| {
            plan_builtin(
                "fs_write",
                &json!({ "path": "win.txt", "content": content }),
                &roots,
                unsandboxed(),
            )
            .unwrap()
            .unwrap()
        };
        // The head ends on a carriage return and the tail starts on its line feed.
        let content = format!(
            "{}\r\n{}\r\n{}",
            "a".repeat(999),
            "m".repeat(3000),
            "z".repeat(999)
        );
        let at_head = write(content.clone());

        assert!(!at_head.detail().hidden, "{}", at_head.detail().text);
        assert!(!at_head.detail().text.contains("<U+000D>"));

        let at_tail = write(format!(
            "{}{}\r\n{}",
            "a".repeat(1200),
            "m".repeat(3000),
            "z".repeat(999)
        ));

        assert!(!at_tail.detail().hidden, "{}", at_tail.detail().text);
        assert!(!at_tail.detail().text.contains("among them"));
    }

    #[test]
    fn a_joiner_across_the_cut_is_judged_with_both_its_neighbours() {
        let (_dir, roots) = roots("joiner-cut");
        let content = format!(
            "{}\u{1F468}\u{200d}\u{1F469}{}",
            "a".repeat(995),
            "m".repeat(3000)
        );
        let action = plan_builtin(
            "fs_write",
            &json!({ "path": "joiner.txt", "content": content }),
            &roots,
            unsandboxed(),
        )
        .unwrap()
        .unwrap();

        assert!(!action.detail().hidden, "{}", action.detail().text);
    }

    #[test]
    fn the_preview_is_cut_on_characters() {
        let text = format!("{}é{}é{}", "a".repeat(999), "m".repeat(50), "z".repeat(999));
        let ends = preview_ends(&text, 1000, 1000);

        assert!(ends.head.len() <= 1000 && ends.head.ends_with('a'));
        assert!(ends
            .tail
            .is_some_and(|tail| tail.len() <= 1000 && tail.starts_with('z')));
        assert_eq!(
            ends.head.len() + ends.left_out + ends.tail.map_or(0, str::len),
            text.len()
        );
    }
}
