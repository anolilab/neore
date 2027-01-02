//! The file tools of the toolkit (`read_file`, `write_file`, `edit_file`, `list`) and what the model has read of each file,
//! which decides whether it may replace one whole.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde_json::{json, Value};

use super::format::Approval;
use super::{digest, edit, line_count, notes, number_arg, refuse_in_plan_mode, text_arg, Toolkit};
use crate::actions::{self, Action};
use crate::agent::tools::Ctx;
use crate::fs::{self, Contents};

/// Lines `read_file` shows when the model gives no limit, and the most it ever shows.
const DEFAULT_LINES: usize = 2000;
/// The longest line `read_file` shows whole.
const LINE_CHARS: usize = 2000;

/// What the model has seen of one file, and whether that makes it safe to replace whole.
#[derive(Default)]
pub(super) struct Reading {
    /// The text that was read; a change to the file starts the record over.
    digest: Vec<u8>,
    total_lines: usize,
    /// The inclusive line ranges read, merged.
    covered: Vec<(usize, usize)>,
    /// The file was read at least once (an empty file has no line to cover).
    seen: bool,
    /// What the model was shown is not what is in the file (a line was cut, the file is longer than a read takes, or a
    /// secret was left out): no number of reads makes the file known whole.
    blocked: bool,
}

impl Reading {
    fn cover(&mut self, from: usize, to: usize) {
        self.seen = true;

        if to < from {
            return;
        }

        self.covered.push((from, to));
        self.covered.sort_unstable();

        let mut merged: Vec<(usize, usize)> = Vec::new();

        for (start, end) in std::mem::take(&mut self.covered) {
            match merged.last_mut() {
                Some(last) if start <= last.1 + 1 => last.1 = last.1.max(end),
                _ => merged.push((start, end)),
            }
        }

        self.covered = merged;
    }

    fn whole(&self) -> bool {
        self.seen
            && !self.blocked
            && (self.total_lines == 0 || self.covered == [(1, self.total_lines)])
    }
}

/// Holds a planned write to the text it was made from, not to what the file held when the write was planned a moment later.
/// A text with a replacement character may be a lossy copy of the file, so it proves nothing: the plan's own look stands.
pub(super) fn hold_to(planned: &mut Action, text: &str) {
    if let Action::Write { expected, .. } = planned {
        if !text.contains('\u{FFFD}') {
            *expected = fs::Expected::Holds(fs::Fingerprint::of(text.as_bytes()));
        }
    }
}

impl Toolkit {
    /// Records a read of lines `from` to `to` of a file with `total` lines. `complete` is whether what the model was
    /// shown is what the file holds.
    fn note_read(
        &self,
        ctx: &Ctx,
        path: &Path,
        text: &str,
        (from, to, total): (usize, usize, usize),
        complete: bool,
    ) {
        let digest = digest(text);
        let mut reads = self.reads.lock().unwrap();
        let reading = reads
            .entry((ctx.session.clone(), path.to_path_buf()))
            .or_default();

        if reading.digest != digest {
            *reading = Reading {
                digest,
                total_lines: total,
                ..Reading::default()
            };
        }

        if complete {
            reading.cover(from, to);
        } else {
            reading.seen = true;
            reading.blocked = true;
        }
    }

    /// The file is known whole from here on: the agent wrote this text itself.
    pub(super) fn remember_whole(&self, ctx: &Ctx, path: &Path, text: &str) {
        let mut reading = Reading {
            digest: digest(text),
            total_lines: line_count(text),
            ..Reading::default()
        };

        reading.cover(1, reading.total_lines);
        self.reads
            .lock()
            .unwrap()
            .insert((ctx.session.clone(), path.to_path_buf()), reading);
    }

    pub(super) fn was_read(&self, ctx: &Ctx, path: &Path, text: &str) -> bool {
        self.reads
            .lock()
            .unwrap()
            .get(&(ctx.session.clone(), path.to_path_buf()))
            .is_some_and(|reading| reading.digest == digest(text) && reading.whole())
    }

    /// A file's canonical path and what is in it, for a read inside the approved folders or the agent's scratch folder.
    fn read_contents(&self, cwd: &Path, raw: &str) -> Result<(PathBuf, Contents), String> {
        let active = self.active()?;
        let absolute = Self::absolute(cwd, raw)?;
        let in_scratch = std::fs::canonicalize(&absolute)
            .is_ok_and(|real| real.starts_with(active.scratch.path()));

        if in_scratch {
            let roots = [active.scratch.path().to_path_buf()];
            let path = fs::resolve_existing(&absolute, &roots)?;
            let contents = fs::read_text(&roots, &path)?;

            return Ok((path, contents));
        }

        let Action::Read(path) = self.plan("fs_read", &json!({ "path": absolute }))? else {
            return Err("not a file".into());
        };
        let contents = fs::read_text(&active.roots, &path)?;

        Ok((path, contents))
    }

    pub(super) fn read_file(
        &self,
        ctx: &Ctx,
        input: &Value,
        facts: &mut Vec<notes::Fact>,
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        let cwd = self.working(ctx)?;
        let (path, contents) = self.read_contents(&cwd, text_arg(input, "path")?)?;
        let (text, size) = match contents {
            Contents::Binary(size) => return Ok(format!("[binary file, {size} bytes]")),
            Contents::Text { text, size } => (text, size),
        };
        let too_long = size > fs::MAX_FILE_BYTES;
        // The first MiB of a longer file ends wherever it ends, perhaps inside a held key that no scrub can then see: what is shown
        // is without it. `text` stays what was read, for the digest of the read.
        let shown = if too_long {
            self.scrubber.without_cut_value(&text)
        } else {
            &text
        };
        let lines: Vec<&str> = shown
            .strip_suffix('\n')
            .unwrap_or(shown)
            .split('\n')
            .collect();
        let total = line_count(shown);
        let from = number_arg(input, "offset").unwrap_or(1).max(1);
        let limit = number_arg(input, "limit")
            .unwrap_or(DEFAULT_LINES)
            .clamp(1, DEFAULT_LINES);
        let end = (from - 1 + limit).min(total);
        let mut cut_line = false;
        let body: Vec<String> = lines
            .iter()
            .enumerate()
            .skip(from - 1)
            .take(end.saturating_sub(from - 1))
            .map(|(index, line)| {
                // Scrubbed before it is cut, so a key that straddles the cut is not left half in the line.
                let line = self.scrubber.scrub(line.trim_end_matches('\r'));

                if line.chars().count() > LINE_CHARS {
                    cut_line = true;

                    format!(
                        "{:>6}\t{}… [line cut at {LINE_CHARS} characters]",
                        index + 1,
                        line.chars().take(LINE_CHARS).collect::<String>()
                    )
                } else {
                    format!("{:>6}\t{line}", index + 1)
                }
            })
            .collect();
        // The model is shown the scrubbed text, so a file it sees with a secret left out is not one it may write back.
        let hides_secrets = self.scrubber.scrub(&text) != text;
        let mut out = body.join("\n");

        if too_long {
            out.push_str("\n[the file is larger than 1 MiB; only the first 1 MiB can be read]");
        }

        if end < total {
            out.push_str(&format!(
                "\n[lines {from} to {end} of {total}; call read_file again with offset {} for the rest]",
                end + 1
            ));
        } else if total == 0 {
            out.push_str("[the file is empty]");
        }

        let complete = !cut_line && !hides_secrets && !too_long;

        if !complete {
            out.push_str(
                "\n[this file cannot be known whole from what is shown here (a long line, a file over 1 MiB, or text the agent hides): change it with edit_file, not write_file]",
            );
        }

        // A kept result is read in parts: its own read is cut without a second copy (`spill.rs`).
        let (shown, cut) = self.cap_result(
            ctx,
            out,
            !path.starts_with(self.active()?.scratch.path()),
            cancel,
        );

        // A read the result cap cut (arm `s3a`) shows the model only a head and a tail: it covers nothing and blocks nothing,
        // since the lines can still be read in parts that fit. Reads that together cover the file whole make it known whole,
        // in as many calls as it takes.
        if !(cut && complete) {
            self.note_read(ctx, &path, &text, (from, end, total), complete);
        }

        if self.notes.is_some() {
            facts.push(notes::Fact::read(
                &path,
                &text,
                size,
                from == 1 && end == total && !cut,
            ));
        }

        Ok(shown)
    }

    pub(super) fn write_file(
        &self,
        ctx: &Ctx,
        input: &Value,
        facts: &mut Vec<notes::Fact>,
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        refuse_in_plan_mode(ctx)?;

        let active = self.active()?;
        let cwd = self.working(ctx)?;
        let content = text_arg(input, "content")?;

        self.refuse_writes_without_a_sandbox()?;

        // Before anything is said about what was read: a protected path is refused as such.
        let path = self.write_target(&cwd, text_arg(input, "path")?)?;
        let exists = std::fs::symlink_metadata(&path).is_ok();
        let mut replaced = None;

        if exists {
            let current = fs::read_text(&active.roots, &path).map_err(|error| {
                format!(
                    "{}: cannot be compared with what is there ({error})",
                    path.display()
                )
            })?;
            let empty = matches!(&current, Contents::Text { size: 0, .. });
            let known = matches!(&current, Contents::Text { text, size } if *size <= fs::MAX_FILE_BYTES && self.was_read(ctx, &path, text));

            if !empty && !known {
                return Err(format!(
                    "{} already has content that was not read whole with read_file in this session (a file printed by a shell command does not count), or has changed since; read it with read_file first and write it again, or change part of it with edit_file",
                    path.display()
                ));
            }

            replaced = Some(current);
        }

        let mut planned = self.plan(
            "fs_write",
            &json!({ "path": path.to_string_lossy(), "content": content, "overwrite": exists }),
        )?;

        if let Some(Contents::Text { text, .. }) = &replaced {
            hold_to(&mut planned, text);
        }

        let outcome = actions::run(
            planned,
            &active.roots,
            std::time::Duration::from_secs(60),
            None,
        );

        if let Some(error) = outcome.error {
            return Err(error);
        }

        // The project's formatter, with the arm `s12`: the file is the formatted text from here on.
        let formatted = self.format_after(cancel, &path, content, |formatter| {
            Approval::of(ctx.approved.as_deref(), formatter)
        });
        let changed = formatted
            .as_ref()
            .is_some_and(|formatted| formatted.changed);

        // A file the formatter changed is not one the agent wrote itself: the model has not seen that text.
        if !changed {
            self.remember_whole(ctx, &path, content);
        }

        self.wrote(
            facts,
            &path,
            match &replaced {
                Some(Contents::Text { text, .. }) => Some(text),
                _ => None,
            }
            .map(String::as_str),
            formatted
                .as_ref()
                .map_or(content, |formatted| formatted.text.as_str()),
        );

        let output = outcome.output.unwrap_or_default();

        Ok(match formatted {
            Some(formatted) => format!("{output}\n{}", formatted.note),
            None => output,
        })
    }

    pub(super) fn edit_file(
        &self,
        ctx: &Ctx,
        input: &Value,
        facts: &mut Vec<notes::Fact>,
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        refuse_in_plan_mode(ctx)?;

        let active = self.active()?;
        let cwd = self.working(ctx)?;
        let (old, new) = (
            text_arg(input, "old_string")?,
            text_arg(input, "new_string")?,
        );
        let all = input
            .get("replace_all")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        self.refuse_writes_without_a_sandbox()?;

        let path = self.write_target(&cwd, text_arg(input, "path")?)?;
        let current = self.editable_text("edit_file", &path)?;
        let was_read = self.was_read(ctx, &path, &current);
        let edited = edit::apply(&current, old, new, all)?;
        let mut planned = self.plan(
            "fs_write",
            &json!({ "path": path.to_string_lossy(), "content": edited.text, "overwrite": true }),
        )?;

        hold_to(&mut planned, &current);

        let outcome = actions::run(
            planned,
            &active.roots,
            std::time::Duration::from_secs(60),
            None,
        );

        if let Some(error) = outcome.error {
            return Err(error);
        }

        // The project's formatter, with the arm `s12`: the file is the formatted text from here on.
        let formatted = self.format_after(cancel, &path, &edited.text, |formatter| {
            Approval::of(ctx.approved.as_deref(), formatter)
        });
        let changed = formatted
            .as_ref()
            .is_some_and(|formatted| formatted.changed);

        // An edit does not make a file the model has not read whole into one it has: only a file that was known whole
        // stays known, as the new text; one the formatter changed is not the text the model wrote.
        if was_read && !changed {
            self.remember_whole(ctx, &path, &edited.text);
        }

        self.wrote(
            facts,
            &path,
            Some(&current),
            formatted
                .as_ref()
                .map_or(edited.text.as_str(), |formatted| formatted.text.as_str()),
        );

        let said = format!(
            "edited {} ({} replaced){}",
            path.display(),
            edited.replaced,
            edited
                .note
                .map(|note| format!("; {note}"))
                .unwrap_or_default()
        );

        Ok(match formatted {
            Some(formatted) => format!("{said}\n{}", formatted.note),
            None => said,
        })
    }

    pub(super) fn list(&self, ctx: &Ctx, input: &Value) -> Result<String, String> {
        let active = self.active()?;
        let cwd = self.working(ctx)?;
        let raw = input.get("path").and_then(Value::as_str).unwrap_or("");
        let planned = self.plan("fs_list", &json!({ "path": Self::absolute(&cwd, raw)? }))?;
        let outcome = actions::run(
            planned,
            &active.roots,
            std::time::Duration::from_secs(60),
            None,
        );

        if let Some(error) = outcome.error {
            return Err(error);
        }

        let listing: Value = serde_json::from_str(&outcome.output.unwrap_or_default())
            .map_err(|_| "the listing could not be read".to_owned())?;
        let entries = listing["entries"].as_array().cloned().unwrap_or_default();
        let mut out = vec![format!("{}:", listing["path"].as_str().unwrap_or(""))];

        for entry in &entries {
            let name = entry["name"].as_str().unwrap_or("");

            out.push(match entry["type"].as_str() {
                Some("dir") => format!("{name}/"),
                Some("symlink") => format!("{name} (link)"),
                _ => format!("{name}  {} bytes", entry["size"]),
            });
        }

        if entries.is_empty() {
            out.push("(empty)".into());
        }

        if listing["truncated"] == json!(true) {
            out.push("[the folder has more entries than are listed]".into());
        }

        Ok(out.join("\n"))
    }
}
