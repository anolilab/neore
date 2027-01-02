//! `apply_patch`: changes to several files that are checked together and written all or none.
//!
//! A patch is a list of changes. A change names a path and either `content` (a new file, which must not exist) or
//! `edits`, replacements that are applied to that file in order, each matched as `edit_file` matches ([`super::edit`]:
//! exact, or a unique match that differs only in quote style, dashes or trailing whitespace; CRLF and a byte order mark
//! are kept). Every file is planned first against the same rules as `write_file` and `edit_file` (approved folders,
//! protected paths, links, size, UTF-8, the sandbox requirement on Windows) and the checks of the writer itself
//! ([`crate::fs::batch::check`]: a file that cannot be written, a hard link); one failure refuses the whole patch and the
//! reply says what happened to each file. Only then are the files written ([`crate::fs::batch`]).
//!
//! The plan is also what the person is shown: [`Toolkit::patch_preview`] builds every changed place of every file, with a
//! digest, and the run applies only a plan that still has that digest.

use std::path::Path;

use serde_json::{json, Value};

use super::{digest, edit, hunks, Toolkit};
use crate::agent::locks;
use crate::agent::tools::{Ctx, Preview, Shown};
use crate::fs::{self, batch::Change};
use crate::hmac::to_hex;
use crate::winpath::plain;

/// The most files and the most edits of one file a patch may have.
const MAX_CHANGES: usize = 50;
const MAX_EDITS: usize = 100;
/// A file whose old and new text are both within this is shown to the person whole, as an ACP `diff`; a larger one as the
/// hunks that change (a `diff` entry is taken for the whole file by the desktop's summary of what a turn changed).
const WHOLE_BYTES: usize = 4 * 1024;
/// The most of a new file's text shown when it is too large to show whole.
const NEW_FILE_SHOWN_BYTES: usize = 4 * 1024;

/// What the model is offered: the tool's name, what it says of itself and its arguments. The limits in the schema are the
/// ones the planner enforces.
pub(super) fn spec_parts() -> (&'static str, &'static str, Value) {
    (
        "apply_patch",
        "Changes several files in one call, all or none: if any part cannot be applied nothing is written, and the reply says what happened to each file. A change names a path and gives either content (a new file, which must not exist yet) or edits, a list of old_string/new_string replacements applied in order and matched as edit_file matches them (exactly one place, exact or differing only in quote style, dashes or trailing whitespace). It does not need the files to have been read first. The person is shown every change before it is made: a patch too large for that is refused, and is to be split into smaller calls.",
        json!({ "type": "object", "properties": {
            "changes": { "type": "array", "minItems": 1, "maxItems": MAX_CHANGES, "items": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" },
                    "edits": { "type": "array", "minItems": 1, "maxItems": MAX_EDITS, "items": {
                        "type": "object",
                        "properties": {
                            "old_string": { "type": "string" },
                            "new_string": { "type": "string" },
                            "replace_all": { "type": "boolean" },
                        },
                        "required": ["old_string", "new_string"],
                    } },
                },
                "required": ["path"],
            } },
        }, "required": ["changes"] }),
    )
}

/// What the person is told the call is: the files, the first few by name.
pub(super) fn title(input: &Value) -> String {
    let paths: Vec<&str> = input
        .get("changes")
        .and_then(Value::as_array)
        .map(|changes| {
            changes
                .iter()
                .filter_map(|change| change.get("path").and_then(Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    let shown = paths.iter().take(3).copied().collect::<Vec<_>>().join(", ");

    match (paths.len(), paths.len().saturating_sub(3)) {
        (0, _) => "Patch".to_owned(),
        (count, 0) => format!("Patch {count} file(s): {shown}"),
        (count, more) => format!("Patch {count} files: {shown} and {more} more"),
    }
}

/// One file of a patch, planned.
#[derive(Debug)]
pub(super) struct Planned {
    pub change: Change,
    /// The model had read the file whole before, so it stays known whole as the new text.
    pub was_read: bool,
    /// What the reply says of this file.
    pub summary: String,
}

#[derive(Debug)]
pub(super) struct Plan {
    pub files: Vec<Planned>,
    /// Over every file's path and new text, and (arm `s12`) the formatter each is followed by: what the person's yes is bound to.
    pub digest: String,
    /// The formatter planned for each file, in the order of `files`; all `None` with the arm off.
    pub formatters: Vec<Option<super::format::Formatter>>,
}

enum Body<'a> {
    Create(&'a str),
    Edits(&'a [Value]),
}

/// Reads `changes` of `input` into `(path, body)` pairs: the shape is checked here, the files later.
fn parse(input: &Value) -> Result<Vec<(&str, Body<'_>)>, String> {
    let changes = input
        .get("changes")
        .and_then(Value::as_array)
        .ok_or("changes is required (a list of {path, content} or {path, edits})")?;

    if changes.is_empty() || changes.len() > MAX_CHANGES {
        return Err(format!("changes holds 1 to {MAX_CHANGES} files"));
    }

    changes
        .iter()
        .enumerate()
        .map(|(index, change)| {
            let at = |reason: &str| format!("changes[{index}]: {reason}");
            let object = change
                .as_object()
                .ok_or_else(|| at("must be an object with a path"))?;

            if let Some(unknown) = object
                .keys()
                .find(|key| !["path", "content", "edits"].contains(&key.as_str()))
            {
                return Err(at(&format!(
                    "unknown field {unknown}; a change has path and either content or edits"
                )));
            }

            let path = object
                .get("path")
                .and_then(Value::as_str)
                .filter(|path| !path.trim().is_empty())
                .ok_or_else(|| at("path is required (a string)"))?;

            match (object.get("content"), object.get("edits")) {
                (Some(Value::String(content)), None) => Ok((path, Body::Create(content))),
                (None, Some(Value::Array(edits)))
                    if !edits.is_empty() && edits.len() <= MAX_EDITS =>
                {
                    Ok((path, Body::Edits(edits)))
                }
                (None, Some(Value::Array(_))) => {
                    Err(at(&format!("edits holds 1 to {MAX_EDITS} replacements")))
                }
                _ => Err(at(
                    "give exactly one of content (a new file) or edits (a list)",
                )),
            }
        })
        .collect()
}

/// The paths a patch names, as written, or `None` when its shape is wrong (it will refuse, so it touches nothing).
pub(super) fn raw_paths(input: &Value) -> Option<Vec<&str>> {
    parse(input)
        .ok()
        .map(|changes| changes.into_iter().map(|(path, _)| path).collect())
}

/// `text` with the replacements of `edits` applied in order. The summary says how many places changed. A text may pass the
/// file limit between two edits and come back under it ([`edit::apply`] stops one that grows far past it); the limit of the
/// file itself is judged on the result.
fn apply_edits(text: &str, edits: &[Value]) -> Result<(String, String), String> {
    let mut current = text.to_owned();
    let (mut replaced, mut notes) = (0, Vec::new());

    for (index, edit) in edits.iter().enumerate() {
        let string = |key: &str| {
            edit.get(key)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("edits[{index}]: {key} is required (a string)"))
        };
        let all = edit
            .get("replace_all")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let done = edit::apply(&current, string("old_string")?, string("new_string")?, all)
            .map_err(|error| format!("edits[{index}]: {error}"))?;

        current = done.text;
        replaced += done.replaced;
        notes.extend(done.note);
    }

    let mut summary = format!("{replaced} replaced");

    for note in notes {
        summary.push_str("; ");
        summary.push_str(&note);
    }

    Ok((current, summary))
}

impl Toolkit {
    /// Every file of the patch checked and its new text made, or the report of why not: a line per file, the failed
    /// ones with their reason and the others as not applied.
    pub(super) fn plan_patch(&self, ctx: &Ctx, input: &Value) -> Result<Plan, String> {
        let cwd = self.working(ctx)?;

        self.refuse_writes_without_a_sandbox()?;

        let mut seen: Vec<String> = Vec::new();
        let planned: Vec<(&str, Result<Planned, String>)> = parse(input)?
            .into_iter()
            .map(|(raw, body)| {
                let file = self.plan_one(ctx, &cwd, raw, &body).and_then(|file| {
                    // Two names for one file would make the second change start from text the first has not written.
                    let key = locks::key(&file.change.path, fs::FOLDS_CASE);

                    if seen.contains(&key) {
                        return Err(format!(
                            "{}: named twice in this patch",
                            file.change.path.display()
                        ));
                    }

                    seen.push(key);

                    Ok(file)
                });

                (raw, file)
            })
            .collect();

        if planned.iter().any(|(_, file)| file.is_err()) {
            return Err(report_failure(planned));
        }

        let files: Vec<Planned> = planned
            .into_iter()
            .filter_map(|(_, file)| file.ok())
            .collect();
        let mut hash = String::new();
        // A patch that touches a config of a tool is not formatted at all: the tool would load the text the patch just wrote.
        let touches_a_config = files
            .iter()
            .any(|file| super::format::names_a_config(&file.change.path));
        let formatters: Vec<_> = files
            .iter()
            .map(|file| {
                (!touches_a_config)
                    .then(|| self.formatter_for(&file.change.path))
                    .flatten()
            })
            .collect();

        for (file, formatter) in files.iter().zip(&formatters) {
            hash.push_str(&file.change.path.to_string_lossy());
            hash.push('\0');
            hash.push_str(&file.change.after);
            hash.push('\0');

            // Only a file with a formatter adds to it, so with the arm off the digest is what it always was.
            if let Some(formatter) = formatter {
                hash.push_str(&formatter.digest());
                hash.push('\0');
            }
        }

        Ok(Plan {
            files,
            digest: to_hex(&digest(&hash)),
            formatters,
        })
    }

    /// One change of a patch: its file judged as the file tools judge one, its new text made, and the writer's own checks.
    fn plan_one(&self, ctx: &Ctx, cwd: &Path, raw: &str, body: &Body) -> Result<Planned, String> {
        let active = self.active()?;
        let path = self.write_target(cwd, raw)?;
        let exists = std::fs::symlink_metadata(&path).is_ok();
        let (before, after, summary) = match body {
            Body::Create(content) => {
                if exists {
                    return Err(format!(
                        "{}: already exists; change it with edits",
                        path.display()
                    ));
                }

                (
                    None,
                    (*content).to_owned(),
                    format!("created, {} bytes", content.len()),
                )
            }
            Body::Edits(edits) => {
                if !exists {
                    return Err(format!(
                        "{}: does not exist; give content to create it",
                        path.display()
                    ));
                }

                let before = self.editable_text("apply_patch", &path)?;
                let (after, summary) = apply_edits(&before, edits)
                    .map_err(|error| format!("{}: {error}", path.display()))?;

                (Some(before), after, summary)
            }
        };
        let was_read = before
            .as_deref()
            .is_some_and(|text| self.was_read(ctx, &path, text));
        let change = Change {
            after,
            before,
            path,
        };

        fs::batch::check(
            &active.roots,
            &change,
            &active.confinement.write_rules(&active.roots),
        )?;

        Ok(Planned {
            change,
            was_read,
            summary,
        })
    }

    /// What the person is asked about: every file the patch names and every place that changes in it. `Err` when the patch
    /// cannot be applied, with the reasons, so that nobody is asked about it.
    pub(super) fn patch_preview(
        &self,
        ctx: &Ctx,
        input: &Value,
    ) -> Result<Option<Preview>, String> {
        let plan = self.plan_patch(ctx, input)?;

        let mut content: Vec<Shown> = plan.files.iter().map(|file| shown(&file.change)).collect();

        // The command of each formatter, after the files: what the person is also saying yes to.
        // The files that have a formatter come first and the limit is applied to them, as `apply_patch` applies it, so what runs is
        // what is shown.
        content.extend(
            plan.files
                .iter()
                .zip(&plan.formatters)
                .filter_map(|(file, formatter)| {
                    formatter.as_ref().map(|formatter| (file, formatter))
                })
                .take(super::format::MAX_PATCH_FILES)
                .map(|(file, formatter)| {
                    Shown::Text(format!(
                        "{}: {}",
                        plain(&file.change.path).display(),
                        formatter.describe()
                    ))
                }),
        );

        Ok(Some(Preview {
            content,
            digest: plan.digest,
            locations: plan
                .files
                .iter()
                .map(|file| plain(&file.change.path).to_string_lossy().into_owned())
                .collect(),
        }))
    }

    pub(super) fn apply_patch(
        &self,
        ctx: &Ctx,
        input: &Value,
        facts: &mut Vec<super::notes::Fact>,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<String, String> {
        super::refuse_in_plan_mode(ctx)?;

        let active = self.active()?;
        let plan = self.plan_patch(ctx, input)?;

        // What the person said yes to was made from the files as they were then.
        if ctx
            .approved
            .as_ref()
            .is_some_and(|approved| *approved != plan.digest)
        {
            return Err("the files changed after the patch was shown to the person; nothing was written. Read the files again and send the patch again".into());
        }

        let changes: Vec<Change> = plan.files.iter().map(|file| file.change.clone()).collect();

        fs::batch::write_all(
            &active.roots,
            &changes,
            &active.confinement.write_rules(&active.roots),
        )?;

        let mut lines = vec![format!("applied {} file(s)", plan.files.len())];
        // The person said yes to the whole plan, formatters included (`plan.digest` covers them).
        let approved = ctx.approved.as_deref() == Some(plan.digest.as_str());
        let mut formatted_files = 0;

        for (file, formatter) in plan.files.iter().zip(&plan.formatters) {
            let formatted = match formatter {
                Some(_) if formatted_files >= super::format::MAX_PATCH_FILES => {
                    Some(super::format::Formatted::left_out(&file.change.after))
                }
                // The formatter the person was shown, and no other: the patch may itself have written a config or a tool that
                // makes the table answer differently now.
                Some(planned) => {
                    formatted_files += 1;

                    self.format_after(cancel, &file.change.path, &file.change.after, |now| {
                        if approved && now.digest() == planned.digest() {
                            super::format::Approval::Shown
                        } else {
                            super::format::Approval::NotShown
                        }
                    })
                }
                None => None,
            };
            let changed = formatted
                .as_ref()
                .is_some_and(|formatted| formatted.changed);

            // A file stays known whole only if it was; one the agent made is known, as `write_file` leaves it. One the
            // formatter changed is not the text the model wrote.
            if (file.was_read || file.change.before.is_none()) && !changed {
                self.remember_whole(ctx, &file.change.path, &file.change.after);
            }

            self.wrote(
                facts,
                &file.change.path,
                file.change.before.as_deref(),
                formatted
                    .as_ref()
                    .map_or(file.change.after.as_str(), |formatted| {
                        formatted.text.as_str()
                    }),
            );
            lines.push(format!("{}: {}", file.change.path.display(), file.summary));

            if let Some(formatted) = formatted {
                lines.push(formatted.note);
            }
        }

        Ok(lines.join("\n"))
    }
}

/// A line per file: the reason for those that failed, "not applied" for the rest, and that nothing was written.
fn report_failure(files: Vec<(&str, Result<Planned, String>)>) -> String {
    let mut lines = vec![
        "the patch was not applied, and no file was changed (a patch is all or none):".to_owned(),
    ];

    for (path, file) in files {
        lines.push(match file {
            Ok(_) => format!("{path}: would apply, but not applied because of the others"),
            Err(reason) => format!("{path}: FAILED, {reason}"),
        });
    }

    lines.join("\n")
}

/// One file as the person reads it: whole, as a diff, when it is small; else the places that change.
fn shown(change: &Change) -> Shown {
    let path = plain(&change.path).to_string_lossy().into_owned();
    let small = |text: &str| text.len() <= WHOLE_BYTES;

    match &change.before {
        Some(before) if small(before) && small(&change.after) => Shown::Diff {
            new: change.after.clone(),
            old: Some(before.clone()),
            path,
        },
        Some(before) => Shown::Text(format!("{path}\n{}", hunks::unified(before, &change.after))),
        None if small(&change.after) => Shown::Diff {
            new: change.after.clone(),
            old: None,
            path,
        },
        None => {
            let (head, cut) = crate::actions::cap_utf8(&change.after, NEW_FILE_SHOWN_BYTES);

            Shown::Text(format!(
                "{path} (new file, {} bytes{})\n{head}",
                change.after.len(),
                if cut { ", the start of it" } else { "" }
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use serde_json::json;

    use super::*;

    fn change(before: Option<&str>, after: &str) -> Change {
        Change {
            path: PathBuf::from("/work/f.txt"),
            before: before.map(str::to_owned),
            after: after.to_owned(),
        }
    }

    #[test]
    fn edits_are_applied_in_order_each_to_what_the_one_before_left() {
        let edits = [
            json!({ "old_string": "one", "new_string": "two" }),
            json!({ "old_string": "two", "new_string": "three" }),
        ];
        let (text, summary) = apply_edits("one\n", &edits).unwrap();

        assert_eq!((text.as_str(), summary.as_str()), ("three\n", "2 replaced"));
    }

    #[test]
    fn crlf_and_a_byte_order_mark_survive_an_edit() {
        let edits = [json!({ "old_string": "b\nc", "new_string": "B\nC" })];
        let (text, _) = apply_edits("\u{feff}a\r\nb\r\nc\r\n", &edits).unwrap();

        assert_eq!(text, "\u{feff}a\r\nB\r\nC\r\n");
    }

    #[test]
    fn a_text_may_pass_the_file_limit_between_two_edits_and_come_back_under_it() {
        let long = "b".repeat(2 * 1024 * 1024);
        let edits = [
            json!({ "old_string": "a", "new_string": long }),
            json!({ "old_string": "b", "new_string": "", "replace_all": true }),
        ];
        let (text, _) = apply_edits("a\n", &edits).unwrap();

        assert_eq!(text, "\n");
    }

    #[test]
    fn doubling_edits_are_stopped_long_before_they_use_the_memory() {
        let edits: Vec<Value> = (0..40)
            .map(|_| json!({ "old_string": "a", "new_string": "aa", "replace_all": true }))
            .collect();
        let started = std::time::Instant::now();
        let error = apply_edits("a", &edits).unwrap_err();

        assert!(error.contains("larger than 4 MiB"), "{error}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn a_change_must_have_a_path_and_exactly_one_of_content_and_edits() {
        for bad in [
            json!({}),
            json!({ "changes": [] }),
            json!({ "changes": [{ "content": "x" }] }),
            json!({ "changes": [{ "path": "a", "content": "x", "edits": [{}] }] }),
            json!({ "changes": [{ "path": "a" }] }),
            json!({ "changes": [{ "path": "a", "edits": [] }] }),
            json!({ "changes": [{ "path": "a", "old_string": "x", "new_string": "y" }] }),
            json!({ "changes": [{ "path": " ", "content": "x" }] }),
        ] {
            assert!(parse(&bad).is_err(), "{bad}");
        }

        assert!(parse(&json!({ "changes": [{ "path": "a", "content": "" }] })).is_ok());
    }

    #[test]
    fn the_schema_offered_to_the_model_carries_the_limits_the_planner_enforces() {
        let (name, _, schema) = spec_parts();
        let changes = &schema["properties"]["changes"];

        assert_eq!(name, "apply_patch");
        assert_eq!(changes["maxItems"], json!(MAX_CHANGES));
        assert_eq!(
            changes["items"]["properties"]["edits"]["maxItems"],
            json!(MAX_EDITS)
        );

        let too_many: Vec<Value> = (0..=MAX_CHANGES)
            .map(|n| json!({ "path": format!("f{n}"), "content": "" }))
            .collect();

        assert!(parse(&json!({ "changes": too_many })).is_err());
    }

    #[test]
    fn the_title_names_the_first_files() {
        let paths = |count: usize| json!({ "changes": (0..count).map(|n| json!({ "path": format!("f{n}") })).collect::<Vec<_>>() });

        assert_eq!(title(&json!({})), "Patch");
        assert_eq!(title(&paths(2)), "Patch 2 file(s): f0, f1");
        assert_eq!(title(&paths(5)), "Patch 5 files: f0, f1, f2 and 2 more");
    }

    #[test]
    fn a_small_file_is_shown_whole_and_a_large_one_as_the_places_that_change() {
        let Shown::Diff { old, new, .. } = shown(&change(Some("a\nb\n"), "a\nB\n")) else {
            panic!("a small file is shown whole");
        };

        assert_eq!((old.as_deref(), new.as_str()), (Some("a\nb\n"), "a\nB\n"));

        let before: String = (1..=1000).map(|n| format!("line {n}\n")).collect();
        let after = before
            .replace("line 100\n", "FIRST\n")
            .replace("line 900\n", "SECOND\n");
        let Shown::Text(text) = shown(&change(Some(&before), &after)) else {
            panic!("a large file is shown as hunks");
        };

        assert!(
            text.starts_with("/work/f.txt\n")
                && text.contains("+FIRST")
                && text.contains("+SECOND"),
            "{text}"
        );
    }

    #[test]
    fn a_new_file_has_no_old_text_and_a_long_one_is_cut() {
        let Shown::Diff { old, .. } = shown(&change(None, "hi\n")) else {
            panic!("a small new file is shown whole");
        };

        assert_eq!(old, None);

        let Shown::Text(text) = shown(&change(None, &"x".repeat(WHOLE_BYTES * 3))) else {
            panic!("a large new file is shown as text");
        };

        assert!(
            text.contains("new file, 12288 bytes, the start of it"),
            "{text}"
        );
        assert!(text.len() < NEW_FILE_SHOWN_BYTES + 100);
    }

    #[test]
    fn a_failure_names_every_file() {
        let report = report_failure(vec![
            (
                "a",
                Ok(Planned {
                    change: change(None, ""),
                    was_read: false,
                    summary: String::new(),
                }),
            ),
            ("b", Err("not found".into())),
        ]);

        assert!(report.contains("no file was changed"), "{report}");
        assert!(
            report.contains("a: would apply, but not applied"),
            "{report}"
        );
        assert!(report.contains("b: FAILED, not found"), "{report}");
    }
}
