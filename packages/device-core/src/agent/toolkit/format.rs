//! The formatter after an edit (arm `s12`): when `write_file`, `edit_file` or `apply_patch` has written a file, the project's own
//! formatter is run on that one file, so the text the model wrote matches what the project's hooks would enforce and what the
//! model sees next is the formatted text. Off unless the starter names the arm; design and reasoning: `docs/agents/device-core.md`,
//! "The `s12` arm".
//!
//! **The agent writes the file, not the formatter.** Every formatter here reads the file on standard input and prints the result;
//! the agent replaces the file itself, through the write `edit_file` uses, held to the text it had just written. That is not a
//! confinement of the program: it is the project's own code, run in the sandbox of `bash` (no network, writes only in the approved
//! folders), and within them it can change any file, as a command of `bash` can. The prompt says so.
//!
//! **Nothing runs silently.** The call that writes already asks every time. With the arm on, the request also carries the exact
//! command line ([`Formatter::describe`]) and its digest, which covers the command, the folder and the bytes of the program file
//! (not the code the program loads), and the run formats only when the plan made again has that digest.
//! The command goes through the same planner and runner as `bash`, with the person's network tier and "Require sandbox" setting
//! replaced by "no network, and a sandbox".
//!
//! Unix only: the command is a POSIX shell line with a redirection. On Windows nothing here finds a formatter.

#![cfg_attr(not(unix), allow(dead_code))]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{json, Value};

use super::{digest, hunks, Toolkit};
use crate::actions::{self, Action, RunAs, ShellSettings};
use crate::agent::secrets::{closed_to_search, looks_secret};
use crate::agent::tools::{Ctx, Preview, Shown};
use crate::fs::{self, Contents};
use crate::sandbox::NetworkTier;

/// How long one formatter may run.
pub(super) const TIMEOUT_SECS: u64 = 10;
/// The most output of one run that is kept; a longer one is a failure, never a cut file.
const OUTPUT_CAP: usize = 2 * 1024 * 1024;
/// The share of lines the formatter changed over which the model is told so in words.
const WIDE_PERCENT: usize = 50;
/// The most lines of the formatter's own diff that go to the model.
const DIFF_LINES: usize = 60;
/// The most files of one patch that are formatted.
pub(super) const MAX_PATCH_FILES: usize = 5;

/// The editions `rustfmt` takes, and the only ones read from a manifest.
const EDITIONS: [&str; 4] = ["2015", "2018", "2021", "2024"];
const RUST_MARKERS: [&str; 3] = ["Cargo.toml", "rustfmt.toml", ".rustfmt.toml"];
const OXFMT_MARKERS: [&str; 8] = [
    "oxfmt.config.ts",
    "oxfmt.config.mts",
    "oxfmt.config.cts",
    "oxfmt.config.js",
    "oxfmt.config.mjs",
    "oxfmt.config.cjs",
    ".oxfmtrc.json",
    ".oxfmtrc.jsonc",
];
const PRETTIER_MARKERS: [&str; 17] = [
    ".prettierrc",
    ".prettierrc.json",
    ".prettierrc.json5",
    ".prettierrc.yml",
    ".prettierrc.yaml",
    ".prettierrc.toml",
    ".prettierrc.js",
    ".prettierrc.cjs",
    ".prettierrc.mjs",
    ".prettierrc.ts",
    ".prettierrc.cts",
    ".prettierrc.mts",
    "prettier.config.js",
    "prettier.config.cjs",
    "prettier.config.mjs",
    "prettier.config.ts",
    "prettier.config.mts",
];
const SCRIPT_EXTENSIONS: [&str; 11] = [
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "css",
];

/// One formatter, planned for one file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Formatter {
    /// What it is called to the model and the person.
    pub tool: &'static str,
    /// The program: a name the command's own `PATH` finds (`rustfmt`, `gofmt`) or the real path of the project's tool.
    program: String,
    args: Vec<String>,
    /// The command's working folder: the file's own, or for the script family the folder the project formats from (where its
    /// config and ignore file are), so that the ignore rules apply.
    dir: PathBuf,
    /// The file's name in that folder, or its path from it.
    file: String,
    /// What the program file held when the formatter was planned (its SHA-256, or its size when it is large); empty for a name the
    /// command's `PATH` finds.
    stamp: String,
}

/// The most of a program file that is read to stamp it.
const STAMP_BYTES: u64 = 4 * 1024 * 1024;

/// The fingerprint of the program file of a formatter: a tool swapped between the question and the run is another command.
fn program_stamp(program: &str) -> String {
    use std::io::Read;

    let path = Path::new(program);

    if !path.is_absolute() {
        return String::new();
    }

    let Ok(file) = std::fs::File::open(path) else {
        return "unreadable".into();
    };
    let mut bytes = Vec::new();

    match file.take(STAMP_BYTES + 1).read_to_end(&mut bytes) {
        Ok(_) if bytes.len() as u64 <= STAMP_BYTES => hex(&digest(&bytes)),
        Ok(_) => format!(
            "size {}",
            std::fs::metadata(path).map_or(0, |meta| meta.len())
        ),
        Err(_) => "unreadable".into(),
    }
}

/// `text` as one word of a POSIX shell line, or `None` when it holds a character no name here has (NUL, a control character).
fn quote(text: &str) -> Option<String> {
    if text.chars().any(char::is_control) {
        return None;
    }

    Some(format!("'{}'", text.replace('\'', "'\\''")))
}

impl Formatter {
    /// The shell line: the program and its arguments, the file on standard input, standard error discarded (the runner's text
    /// mixes it with the output).
    fn command(&self) -> Option<String> {
        let mut words = vec![quote(&self.program)?];

        for arg in &self.args {
            words.push(quote(arg)?);
        }

        Some(format!(
            "{} < {} 2>/dev/null",
            words.join(" "),
            quote(&self.file)?
        ))
    }

    /// What the person is shown and says yes to: the whole command and where it runs.
    pub(super) fn describe(&self) -> String {
        format!(
            "Then formats this file with {tool}: runs `{command}` in {dir}. This is the project's own program, not a fixed command of Neore's. It is asked to read this file and print the result, but it is code that runs on this computer, and it can read and change any file in the approved folders, as a shell command can (on Linux, and wherever there is no sandbox, git hooks and start-up files are not kept from it either). It runs in the sandbox with no network for at most {TIMEOUT_SECS} s. What it prints replaces this file only if the file is still what was just written. Your yes covers this command and the program file as it is now, not the code that program loads.",
            tool = self.tool,
            command = self.command().unwrap_or_default(),
            dir = self.dir.display()
        )
    }

    /// What the person's yes is bound to: the tool, the command, the folder and the program file.
    pub(super) fn digest(&self) -> String {
        hex(&digest(format!(
            "neore-format-v2\0{}\0{}\0{}\0{}",
            self.tool,
            self.dir.display(),
            self.command().unwrap_or_default(),
            self.stamp
        )))
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A plain file (not a link) named `name` in `dir`.
fn regular(dir: &Path, name: &str) -> Option<PathBuf> {
    let path = dir.join(name);

    std::fs::symlink_metadata(&path)
        .is_ok_and(|meta| meta.is_file())
        .then_some(path)
}

/// The folders from the file's own up to the approved folder, nearest first.
fn chain<'a>(dir: &'a Path, root: &'a Path) -> impl Iterator<Item = &'a Path> {
    dir.ancestors()
        .take_while(move |folder| folder.starts_with(root))
}

/// What a manifest says of its edition.
#[derive(Debug, PartialEq, Eq)]
enum Named {
    /// A known edition, written as a string (a comment after it is no part of it).
    Edition(&'static str),
    /// The package takes it from its workspace (`edition.workspace = true`, `edition = { workspace = true }`).
    Inherited,
    /// An `edition` that is not a string of a known edition.
    Unreadable,
    /// No `edition` at all.
    Silent,
}

fn edition_named(manifest: &str) -> Named {
    for line in manifest.lines() {
        let Some(rest) = line.trim().strip_prefix("edition") else {
            continue;
        };
        let rest = rest.trim_start();

        if rest.starts_with('.') {
            return Named::Inherited;
        }

        let Some(value) = rest.strip_prefix('=').map(str::trim) else {
            // A key that only begins with the word (`edition-note`), not this one.
            continue;
        };

        return match value
            .strip_prefix('"')
            .and_then(|text| text.split('"').next())
        {
            Some(text) => EDITIONS
                .iter()
                .find(|edition| **edition == text)
                .map_or(Named::Unreadable, |edition| Named::Edition(edition)),
            None if value.starts_with('{') && value.contains("workspace") => Named::Inherited,
            None => Named::Unreadable,
        };
    }

    Named::Silent
}

/// The edition of the nearest manifest that names one. A manifest that takes it from its workspace, or names none, leaves it to the
/// one above; one whose edition cannot be read is where the search ends, with none (a parent's edition is not the crate's).
fn edition(roots: &[PathBuf], dir: &Path, root: &Path) -> Option<&'static str> {
    for folder in chain(dir, root) {
        let Some(manifest) = regular(folder, "Cargo.toml") else {
            continue;
        };
        let Ok(Contents::Text { text, .. }) = fs::read_text(roots, &manifest) else {
            return None;
        };

        match edition_named(&text) {
            Named::Edition(edition) => return Some(edition),
            Named::Unreadable => return None,
            Named::Inherited | Named::Silent => {}
        }
    }

    None
}

/// Whether a `rust-toolchain` file of the project names a `path`: rustup then runs the toolchain that lies there, which may be a
/// program of the project's own that no question showed. One that cannot be read counts as naming one.
fn toolchain_is_a_path(roots: &[PathBuf], dir: &Path, root: &Path) -> bool {
    chain(dir, root).any(|folder| {
        ["rust-toolchain.toml", "rust-toolchain"]
            .into_iter()
            .filter_map(|name| regular(folder, name))
            .any(|file| match fs::read_text(roots, &file) {
                Ok(Contents::Text { text, .. }) => text.lines().any(|line| {
                    line.trim_start()
                        .strip_prefix("path")
                        .is_some_and(|rest| rest.trim_start().starts_with('='))
                }),
                _ => true,
            })
    })
}

/// The project's own `tool` (`node_modules/.bin/<tool>` in the file's folder or above it), by its real path, which must lie in the
/// approved folder: a link out of it is no tool of this project.
fn project_tool(dir: &Path, root: &Path, tool: &str) -> Option<PathBuf> {
    chain(dir, root).find_map(|folder| {
        let real =
            std::fs::canonicalize(folder.join("node_modules").join(".bin").join(tool)).ok()?;

        (real.starts_with(root) && real.is_file()).then_some(real)
    })
}

/// The formatter the table names for `path`, or `None`: the arm does not decide that, the file does. `path` is a real path of a
/// file the write tools judged (inside an approved folder); it is judged again here, so a path outside them is never formatted.
pub(super) fn find(roots: &[PathBuf], path: &Path) -> Option<Formatter> {
    if !cfg!(unix) {
        return None;
    }

    // A real path has no `.` or `..`; one that has is not judged by its look, and `starts_with` would be fooled by it.
    if path.components().any(|part| {
        matches!(
            part,
            std::path::Component::ParentDir | std::path::Component::CurDir
        )
    }) {
        return None;
    }

    let root = roots.iter().find(|root| path.starts_with(root))?;
    let dir = path.parent()?.to_path_buf();
    let file = path.file_name()?.to_str()?.to_owned();
    let below = path.strip_prefix(root).ok()?;

    // The secret-name rules: a name the files view or `looks_secret` lists, at any level.
    if looks_secret(path) || closed_to_search(below) || file.chars().any(char::is_control) {
        return None;
    }

    let extension = Path::new(&file).extension()?.to_str()?.to_ascii_lowercase();
    let has = |names: &[&str]| {
        chain(&dir, root).any(|folder| names.iter().any(|name| regular(folder, name).is_some()))
    };
    let formatter = |tool, program: String, args: Vec<String>, dir: &Path, file: &str| Formatter {
        stamp: program_stamp(&program),
        tool,
        program,
        args,
        dir: dir.to_path_buf(),
        file: file.to_owned(),
    };

    match extension.as_str() {
        "rs" if has(&RUST_MARKERS) => {
            let edition = edition(roots, &dir, root)?;

            if toolchain_is_a_path(roots, &dir, root) {
                return None;
            }

            Some(formatter(
                "rustfmt",
                "rustfmt".into(),
                ["--edition", edition, "--emit", "stdout"]
                    .map(str::to_owned)
                    .into(),
                &dir,
                &file,
            ))
        }
        "go" if has(&["go.mod"]) => {
            Some(formatter("gofmt", "gofmt".into(), Vec::new(), &dir, &file))
        }
        extension if SCRIPT_EXTENSIONS.contains(&extension) => [
            ("oxfmt", &OXFMT_MARKERS[..]),
            ("prettier", &PRETTIER_MARKERS[..]),
        ]
        .into_iter()
        .filter(|(_, markers)| has(markers))
        .find_map(|(tool, markers)| {
            let program = project_tool(&dir, root, tool)?;
            // Run from the folder the project formats from (the highest with the config or an ignore file), with the file's path
            // from there: the tool reads its ignore file from the working folder, and a bare name from the file's own folder
            // would format a file the project's ignore file leaves alone.
            let anchor = chain(&dir, root)
                .filter(|folder| {
                    markers
                        .iter()
                        .chain(&[".prettierignore"])
                        .any(|name| regular(folder, name).is_some())
                })
                .last()?;
            let relative = path.strip_prefix(anchor).ok()?.to_str()?;

            Some(formatter(
                tool,
                program.to_string_lossy().into_owned(),
                vec![format!("--stdin-filepath={relative}")],
                anchor,
                relative,
            ))
        }),
        _ => None,
    }
}

/// How a text ends its lines.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Eol {
    Lf,
    Crlf,
}

/// All `\n` or all `\r\n`; `None` for a mix or a lone `\r`, which this step leaves alone.
fn eol_of(text: &str) -> Option<Eol> {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count();
    let cr = text.matches('\r').count();

    match (crlf, lf, cr) {
        (0, _, 0) => Some(Eol::Lf),
        (crlf, lf, cr) if crlf == lf && crlf == cr => Some(Eol::Crlf),
        _ => None,
    }
}

const BOM: char = '\u{FEFF}';

/// The formatter's text with the line endings and the byte order mark of the text it was made from.
fn restore(printed: &str, eol: Eol, bom: bool) -> String {
    let body = printed.strip_prefix(BOM).unwrap_or(printed);
    let lf = body.replace("\r\n", "\n");
    let body = match eol {
        Eol::Lf => lf,
        Eol::Crlf => lf.replace('\n', "\r\n"),
    };

    if bom {
        format!("{BOM}{body}")
    } else {
        body
    }
}

fn lines(text: &str) -> usize {
    text.split_inclusive('\n').count()
}

/// What `format_after` says happened.
pub(super) struct Formatted {
    /// The file's text now.
    pub text: String,
    /// The formatter changed the file.
    pub changed: bool,
    /// One line, or a line and the formatter's diff, for the model.
    pub note: String,
}

impl Formatted {
    /// A file of a patch past the limit of files that are formatted.
    pub(super) fn left_out(written: &str) -> Formatted {
        Formatted::kept(
            written,
            &format!("a patch formats at most {MAX_PATCH_FILES} files, and this is a later one"),
        )
    }

    fn kept(written: &str, reason: &str) -> Formatted {
        Formatted {
            text: written.to_owned(),
            changed: false,
            note: format!("not formatted: {reason}"),
        }
    }
}

impl Toolkit {
    /// The formatter planned for `path`: none with the arm off.
    pub(super) fn formatter_for(&self, path: &Path) -> Option<Formatter> {
        if !self.arms.s12 {
            return None;
        }

        let formatter = find(&self.active().ok()?.roots, path)?;

        // No formatter is promised where none can be run: no sandbox, or one that cannot block the network.
        self.plan_run(&formatter, TIMEOUT_SECS).ok()?;

        Some(formatter)
    }

    /// The formatter's command planned as `bash` plans one, under settings of this step's own: the person's network tier and their
    /// setting for a shell without a sandbox are not its: no network, and a sandbox.
    fn plan_run(&self, formatter: &Formatter, seconds: u64) -> Result<Action, &'static str> {
        let command = formatter
            .command()
            .ok_or("the file's name cannot be quoted for a command")?;
        let planned = self
            .plan_with(
                "shell_run",
                &json!({
                    "command": command,
                    "cwd": formatter.dir.to_string_lossy(),
                    "timeoutSeconds": seconds,
                }),
                ShellSettings {
                    allow_unsandboxed: false,
                    network: NetworkTier::Off,
                },
            )
            .map_err(|_| "there is no sandbox to run it in")?;

        match &planned {
            Action::Shell {
                sandbox: Some(policy),
                ..
            } if policy.network == NetworkTier::Off && policy.network_gap.is_none() => Ok(planned),
            _ => Err("the network cannot be blocked for it here"),
        }
    }

    /// The formatter for the file a `write_file` or an `edit_file` call names.
    fn formatter_of_call(&self, ctx: &Ctx, input: &Value) -> Option<(PathBuf, Formatter)> {
        let cwd = self.working(ctx).ok()?;
        let path = self
            .write_target(&cwd, input.get("path").and_then(Value::as_str)?)
            .ok()?;
        let formatter = self.formatter_for(&path)?;

        Some((path, formatter))
    }

    /// What a request for a write or an edit adds when a formatter will run: the command, and the digest the person's yes holds.
    pub(super) fn format_preview(&self, ctx: &Ctx, input: &Value) -> Option<Preview> {
        let (path, formatter) = self.formatter_of_call(ctx, input)?;

        Some(Preview {
            content: vec![Shown::Text(formatter.describe())],
            digest: formatter.digest(),
            locations: vec![path.to_string_lossy().into_owned()],
        })
    }

    /// The title's addition for a write or an edit, and for a patch (`tools` are those of its files).
    pub(super) fn format_title(&self, ctx: &Ctx, input: &Value, patch: bool) -> Option<String> {
        let tools: Vec<&'static str> = if patch {
            let cwd = self.working(ctx).ok()?;
            let mut tools = Vec::new();

            for raw in super::patch::raw_paths(input)? {
                let path = self.write_target(&cwd, raw).ok()?;

                if let Some(formatter) = self.formatter_for(&path) {
                    if !tools.contains(&formatter.tool) {
                        tools.push(formatter.tool);
                    }
                }
            }

            tools
        } else {
            vec![self.formatter_of_call(ctx, input)?.1.tool]
        };

        (!tools.is_empty()).then(|| format!("then formatted by {}", tools.join(", ")))
    }

    /// Whether a call that writes `kind` runs a command after it, so that it runs alone among the calls of one reply.
    pub(super) fn formats(&self, kind: super::Kind, ctx: &Ctx, input: &Value) -> bool {
        if !self.arms.s12 {
            return false;
        }

        match kind {
            super::Kind::Write | super::Kind::Edit => self.formatter_of_call(ctx, input).is_some(),
            // A patch whose paths are not all readable is `Exclusive` already.
            super::Kind::Patch => {
                let (Ok(cwd), Some(paths)) = (self.working(ctx), super::patch::raw_paths(input))
                else {
                    return false;
                };

                paths.into_iter().any(|raw| {
                    self.write_target(&cwd, raw)
                        .ok()
                        .and_then(|path| self.formatter_for(&path))
                        .is_some()
                })
            }
            _ => false,
        }
    }

    /// Formats `path`, which `written` was just written to, when a formatter is planned for it and the person said yes to exactly
    /// that one (`approved`). `None`: nothing to say (the arm is off, or the table has no row for the file).
    pub(super) fn format_after(
        &self,
        cancel: &AtomicBool,
        path: &Path,
        written: &str,
        approved: impl Fn(&Formatter) -> bool,
    ) -> Option<Formatted> {
        self.format_after_in(cancel, path, written, approved, TIMEOUT_SECS)
    }

    /// [`Toolkit::format_after`] with the time the formatter may take.
    pub(super) fn format_after_in(
        &self,
        cancel: &AtomicBool,
        path: &Path,
        written: &str,
        approved: impl Fn(&Formatter) -> bool,
        seconds: u64,
    ) -> Option<Formatted> {
        let formatter = self.formatter_for(path)?;
        let active = self.active().ok()?;

        if written.is_empty() {
            return None;
        }

        let kept = |reason: &str| Some(Formatted::kept(written, reason));

        if !approved(&formatter) {
            return kept("it is not the formatter the person was shown");
        }

        let Some(eol) = eol_of(written) else {
            return kept("the file has mixed line endings");
        };
        let planned = match self.plan_run(&formatter, seconds) {
            Ok(planned) => planned,
            Err(reason) => return kept(reason),
        };

        // Taken before the flag is read: a cancel sets the flag and then ends the group, so one of the two sees this run.
        let owner = self.group.owner();

        if cancel.load(Ordering::SeqCst) {
            return kept("cancelled");
        }

        let outcome = actions::run_as(
            planned,
            &active.roots,
            Duration::from_secs(seconds + 5),
            None,
            RunAs {
                owner: Some(owner),
                output_cap: Some(OUTPUT_CAP),
            },
        );

        if cancel.load(Ordering::SeqCst) {
            return kept("cancelled");
        }

        if outcome.truncated {
            return kept("its output is larger than this step keeps");
        }

        match (&outcome.error, outcome.exit_code) {
            (Some(_), _) if outcome.output.is_some() => {
                return kept(&format!("{} ran longer than {seconds} s", formatter.tool))
            }
            (Some(_), _) => return kept(&format!("{} could not be run", formatter.tool)),
            (None, Some(0)) => {}
            (None, Some(code)) => {
                return kept(&format!("{} exited with code {code}", formatter.tool))
            }
            (None, None) => return kept(&format!("{} was ended by a signal", formatter.tool)),
        }

        let printed = outcome.output.unwrap_or_default();

        if printed.trim().is_empty() {
            return kept(&format!("{} printed nothing", formatter.tool));
        }

        // A lossy copy of text that is not UTF-8 must never be written over the file.
        if printed.contains('\u{FFFD}') && !written.contains('\u{FFFD}') {
            return kept(&format!(
                "{} printed text that is not UTF-8",
                formatter.tool
            ));
        }

        let formatted = restore(&printed, eol, written.starts_with(BOM));

        if formatted.len() as u64 > fs::MAX_FILE_BYTES {
            return kept("the result is over 1 MiB");
        }

        if formatted == written {
            return Some(Formatted {
                text: written.to_owned(),
                changed: false,
                note: format!("formatted with {}: no change", formatter.tool),
            });
        }

        // Written only if the file is still what was just written.
        let mut write = match self.plan(
            "fs_write",
            &json!({ "path": path.to_string_lossy(), "content": formatted, "overwrite": true }),
        ) {
            Ok(write) => write,
            Err(_) => return kept("the file could not be written"),
        };

        // Held to the bytes just written, whatever they are: a replacement character in them is the model's own text here, not a
        // lossy copy of a file, so the guard of `hold_to` does not apply.
        if let Action::Write { expected, .. } = &mut write {
            *expected = fs::Expected::Holds(fs::Fingerprint::of(written.as_bytes()));
        }

        if actions::run(write, &active.roots, Duration::from_secs(60), None)
            .error
            .is_some()
        {
            return kept("the file changed while the formatter ran, so it was left as it is");
        }

        let (removed, added) = hunks::changed_lines(written, &formatted);
        let total = lines(written).max(lines(&formatted)).max(1);
        let percent = removed.max(added) * 100 / total;
        let mut note = format!(
            "formatted with {}: {removed} line(s) removed, {added} added",
            formatter.tool
        );

        if percent > WIDE_PERCENT {
            note.push_str(&format!(
                "; it rewrote {percent}% of the lines, so the file now differs a lot from what you wrote: read it again before changing it"
            ));
        }

        note.push_str(". Its change:\n");

        let diff = hunks::unified(written, &formatted);
        let mut shown = diff.lines();

        for line in shown.by_ref().take(DIFF_LINES) {
            note.push_str(line);
            note.push('\n');
        }

        let more = shown.count();

        if more > 0 {
            note.push_str(&format!("[… {more} more line(s) of the change left out]"));
        } else {
            note.pop();
        }

        Some(Formatted {
            text: formatted,
            changed: true,
            note,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(name: &str) -> PathBuf {
        crate::test_dir::TestDir::new(name)
            .canonical()
            .to_path_buf()
    }

    fn put(root: &Path, name: &str, text: &str) -> PathBuf {
        let path = root.join(name);

        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();

        path
    }

    /// A project with `script` as its prettier, the tools with the arm on, and a file the script will be asked about.
    #[cfg(unix)]
    fn project(
        name: &str,
        script: &str,
        text: &str,
    ) -> Option<(PathBuf, std::sync::Arc<Toolkit>, PathBuf)> {
        use std::os::unix::fs::PermissionsExt;

        let support = crate::sandbox::support();

        // A machine with no sandbox cannot run the formatter at all (that is the point); CI requires one.
        if crate::sandbox::policy_for_call(&support, false, NetworkTier::Off, &[], None).is_err() {
            assert!(
                std::env::var("NEORE_REQUIRE_SANDBOX").map_or(true, |value| value.is_empty()),
                "a sandbox is required here"
            );

            return None;
        }

        let dir = root(name);

        put(&dir, ".prettierrc", "{}\n");

        let tool = put(&dir, "node_modules/.bin/prettier", script);

        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();

        let file = put(&dir, "a.ts", text);
        let policy = crate::agent_policy::AgentPolicy::parse(
            &json!({ "roots": [&dir], "dataDir": null }).to_string(),
        )
        .unwrap();
        let kit = Toolkit::with_arms(
            policy.resolve(),
            crate::agent::Scrubber::default(),
            crate::agent::Arms {
                s12: true,
                ..Default::default()
            },
        );

        Some((dir, kit, file))
    }

    #[cfg(unix)]
    #[test]
    fn a_formatter_that_runs_too_long_is_ended_and_the_text_stays_as_written() {
        let Some((dir, kit, file)) = project(
            "format-timeout",
            "#!/bin/sh\nsleep 30\n",
            "const foo = 1;\n",
        ) else {
            return;
        };
        let started = std::time::Instant::now();
        let done = kit
            .format_after_in(
                &AtomicBool::new(false),
                &file,
                "const foo = 1;\n",
                |_| true,
                1,
            )
            .unwrap();

        assert_eq!(done.note, "not formatted: prettier ran longer than 1 s");
        assert!(!done.changed && done.text == "const foo = 1;\n");
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("a.ts")).unwrap(),
            "const foo = 1;\n"
        );
        kit.shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_changed_while_the_formatter_ran_is_left_as_it_is_and_a_cancel_runs_nothing() {
        let Some((dir, kit, file)) = project(
            "format-race",
            "#!/bin/sh\necho 'someone else wrote this' > a.ts\nsed 's/foo/bar/'\n",
            "const foo = 1;\n",
        ) else {
            return;
        };
        let done = kit
            .format_after_in(
                &AtomicBool::new(false),
                &file,
                "const foo = 1;\n",
                |_| true,
                5,
            )
            .unwrap();

        assert_eq!(
            done.note,
            "not formatted: the file changed while the formatter ran, so it was left as it is"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("a.ts")).unwrap(),
            "someone else wrote this\n",
            "what another writer put there is not overwritten"
        );

        // Cancelled before the run: nothing is started.
        std::fs::write(&file, "const foo = 1;\n").unwrap();

        let done = kit
            .format_after_in(
                &AtomicBool::new(true),
                &file,
                "const foo = 1;\n",
                |_| true,
                5,
            )
            .unwrap();

        assert_eq!(done.note, "not formatted: cancelled");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "const foo = 1;\n");
        kit.shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn a_file_with_a_replacement_character_is_held_to_what_was_written_too() {
        let written = "const foo = '\u{FFFD}';\n";
        let Some((dir, kit, file)) = project(
            "format-race-fffd",
            "#!/bin/sh\necho 'someone else wrote this' > a.ts\nsed 's/foo/bar/'\n",
            written,
        ) else {
            return;
        };
        let done = kit
            .format_after_in(&AtomicBool::new(false), &file, written, |_| true, 5)
            .unwrap();

        assert_eq!(
            done.note,
            "not formatted: the file changed while the formatter ran, so it was left as it is"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("a.ts")).unwrap(),
            "someone else wrote this\n"
        );
        kit.shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn a_rust_file_needs_a_manifest_or_a_config_and_an_edition() {
        let dir = root("format-find-rust");
        let file = put(&dir, "src/lib.rs", "fn a(){}\n");
        let roots = [dir.clone()];

        assert_eq!(find(&roots, &file), None, "no manifest, no config");

        put(&dir, "rustfmt.toml", "max_width = 80\n");
        assert_eq!(find(&roots, &file), None, "no edition anywhere");

        put(
            &dir,
            "Cargo.toml",
            "[workspace.package]\nedition = \"2021\"\n",
        );

        let found = find(&roots, &file).unwrap();

        assert_eq!(found.tool, "rustfmt");
        assert_eq!(
            found.command().unwrap(),
            "'rustfmt' '--edition' '2021' '--emit' 'stdout' < 'lib.rs' 2>/dev/null"
        );
        assert_eq!(found.dir, dir.join("src"));

        // A nearer manifest answers for its own crate; one that names no known edition names none.
        put(&dir, "src/Cargo.toml", "edition = \"2018\"\n");
        assert!(find(&roots, &file)
            .unwrap()
            .command()
            .unwrap()
            .contains("'2018'"));
        // One whose edition cannot be read ends the search: a parent's edition is not this crate's.
        put(&dir, "src/Cargo.toml", "edition = \"1999\"\n");
        assert_eq!(find(&roots, &file), None);
    }

    #[test]
    fn an_edition_is_read_as_cargo_reads_it() {
        use Named::*;

        for (text, expected) in [
            ("edition = \"2021\"\n", Edition("2021")),
            ("edition = \"2021\" # pinned\n", Edition("2021")),
            ("  edition=\"2018\"\n", Edition("2018")),
            (
                "[package]\nname = \"x\"\nedition.workspace = true\n",
                Inherited,
            ),
            ("edition = { workspace = true }\n", Inherited),
            ("edition = 2021\n", Unreadable),
            ("edition = \"2030\"\n", Unreadable),
            ("edition = \"\"\n", Unreadable),
            ("edition-note = \"2021\"\nname = \"x\"\n", Silent),
            ("[workspace]\nmembers = []\n", Silent),
        ] {
            assert_eq!(edition_named(text), expected, "{text:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_crate_that_inherits_its_edition_takes_the_workspaces_and_one_it_cannot_read_takes_none() {
        let dir = root("format-edition-search");
        let roots = [dir.clone()];
        let file = put(&dir, "crates/a/src/lib.rs", "fn a(){}\n");

        put(
            &dir,
            "Cargo.toml",
            "[workspace.package]\nedition = \"2018\" # ws\n",
        );
        put(
            &dir,
            "crates/a/Cargo.toml",
            "[package]\nedition.workspace = true\n",
        );
        assert!(find(&roots, &file)
            .unwrap()
            .command()
            .unwrap()
            .contains("'2018'"));

        put(&dir, "crates/a/Cargo.toml", "[package]\nedition = 2021\n");
        assert_eq!(find(&roots, &file), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_toolchain_that_is_a_path_is_never_run_because_it_may_be_a_program_of_the_project() {
        let dir = root("format-toolchain");
        let roots = [dir.clone()];
        let file = put(&dir, "src/lib.rs", "fn a(){}\n");

        put(&dir, "Cargo.toml", "edition = \"2021\"\n");
        assert!(find(&roots, &file).is_some());

        put(
            &dir,
            "rust-toolchain.toml",
            "[toolchain]\nchannel = \"stable\"\n",
        );
        assert!(
            find(&roots, &file).is_some(),
            "a channel is the person's own toolchain"
        );

        put(
            &dir,
            "rust-toolchain.toml",
            "[toolchain]\npath = \"./tools/rust\"\n",
        );
        assert_eq!(find(&roots, &file), None);

        std::fs::remove_file(dir.join("rust-toolchain.toml")).unwrap();
        put(&dir, "src/rust-toolchain", "path=\"x\"\n");
        assert_eq!(
            find(&roots, &file),
            None,
            "a file of the old name, in a folder below the root"
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_script_family_runs_from_the_folder_the_project_formats_from_with_the_files_path() {
        let dir = root("format-anchor");
        let roots = [dir.clone()];
        let file = put(&dir, "apps/web/src/a.ts", "const a = 1\n");

        put(&dir, ".prettierrc", "{}\n");
        put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");

        let found = find(&roots, &file).unwrap();

        assert_eq!(found.dir, dir, "the config is here");
        assert_eq!(found.file, "apps/web/src/a.ts");
        assert!(found
            .command()
            .unwrap()
            .contains("'--stdin-filepath=apps/web/src/a.ts'"));
        assert!(found
            .command()
            .unwrap()
            .ends_with("< 'apps/web/src/a.ts' 2>/dev/null"));

        // A nearer config does not move it: the highest folder with a config or an ignore file is where the ignore file is read.
        put(&dir, "apps/web/.prettierrc", "{}\n");
        assert_eq!(find(&roots, &file).unwrap().dir, dir);

        // With only an ignore file above the config, that is the folder.
        std::fs::remove_file(dir.join(".prettierrc")).unwrap();
        put(&dir, ".prettierignore", "apps/desktop/\n");
        assert_eq!(find(&roots, &file).unwrap().dir, dir);

        // Go and Rust keep the file's own folder.
        put(&dir, "go.mod", "module x\n");
        assert_eq!(
            find(&roots, &put(&dir, "apps/web/m.go", "package m\n"))
                .unwrap()
                .dir,
            dir.join("apps/web")
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_tool_that_was_swapped_is_another_command_and_what_it_loads_is_not_covered() {
        let dir = root("format-stamp");
        let roots = [dir.clone()];
        let file = put(&dir, "a.ts", "const a = 1\n");

        put(&dir, ".prettierrc", "{}\n");
        put(
            &dir,
            "node_modules/.bin/prettier",
            "#!/bin/sh\nsh \"$(dirname \"$0\")/helper.sh\"\n",
        );
        put(&dir, "node_modules/.bin/helper.sh", "cat\n");

        let shown = find(&roots, &file).unwrap().digest();

        assert_eq!(find(&roots, &file).unwrap().digest(), shown);

        // What a program loads is not part of what was shown.
        put(&dir, "node_modules/.bin/helper.sh", "echo swapped\n");
        assert_eq!(find(&roots, &file).unwrap().digest(), shown);

        // The program file is.
        put(
            &dir,
            "node_modules/.bin/prettier",
            "#!/bin/sh\necho swapped\n",
        );
        assert_ne!(find(&roots, &file).unwrap().digest(), shown);
    }

    #[cfg(unix)]
    #[test]
    fn a_go_file_needs_a_module_and_the_script_family_needs_the_projects_own_tool_and_config() {
        let dir = root("format-find-others");
        let roots = [dir.clone()];
        let go = put(&dir, "a/main.go", "package main\n");
        let ts = put(&dir, "web/src/a.ts", "const a = 1\n");

        assert_eq!(find(&roots, &go), None);
        put(&dir, "go.mod", "module x\n");
        assert_eq!(
            find(&roots, &go).unwrap().command().unwrap(),
            "'gofmt' < 'main.go' 2>/dev/null"
        );

        // A config with no tool, and a tool with no config, are neither a formatter.
        put(&dir, ".prettierrc", "{}");
        assert_eq!(find(&roots, &ts), None);
        std::fs::remove_file(dir.join(".prettierrc")).unwrap();
        put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");
        assert_eq!(find(&roots, &ts), None);
        put(&dir, ".prettierrc", "{}");

        let found = find(&roots, &ts).unwrap();

        assert_eq!(found.tool, "prettier");
        assert!(found.command().unwrap().starts_with(&format!(
            "'{}'",
            dir.join("node_modules/.bin/prettier").display()
        )));
        assert!(found
            .command()
            .unwrap()
            .contains("'--stdin-filepath=web/src/a.ts'"));

        // oxfmt wins where both are set up.
        put(&dir, ".oxfmtrc.json", "{}");
        put(&dir, "node_modules/.bin/oxfmt", "#!/bin/sh\ncat\n");
        assert_eq!(find(&roots, &ts).unwrap().tool, "oxfmt");

        // A tool that is a link out of the approved folder is no tool of the project.
        let elsewhere = root("format-find-elsewhere");
        let outside = put(&elsewhere, "prettier", "#!/bin/sh\ncat\n");
        std::fs::remove_file(dir.join("node_modules/.bin/oxfmt")).unwrap();
        std::fs::remove_file(dir.join("node_modules/.bin/prettier")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("node_modules/.bin/prettier")).unwrap();
        assert_eq!(find(&roots, &ts), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_secret_name_a_path_outside_the_folders_and_an_unknown_extension_are_never_formatted() {
        let dir = root("format-find-refused");
        let roots = [dir.clone()];

        put(&dir, ".prettierrc", "{}");
        put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");

        for name in [
            "credentials.json",
            ".env.json",
            "id_rsa.ts",
            ".ssh/config.json",
            "notes.txt",
            "Makefile",
        ] {
            assert_eq!(find(&roots, &put(&dir, name, "x\n")), None, "{name}");
        }

        assert!(find(&roots, &put(&dir, "ok.ts", "x\n")).is_some());

        let outside = root("format-find-outside");

        assert_eq!(find(&roots, &put(&outside, "a.ts", "x\n")), None);
        // The folder above the approved one is not searched for a config, and `..` is no path.
        assert_eq!(find(&roots, &dir.join("..").join("a.ts")), None);
    }

    #[test]
    fn a_name_is_quoted_so_that_nothing_in_it_is_a_command() {
        let formatter = Formatter {
            tool: "gofmt",
            program: "gofmt".into(),
            args: vec![],
            dir: PathBuf::from("/x"),
            file: "a'; touch pwned; $(id) `id` \"b\".go".into(),
            stamp: String::new(),
        };

        assert_eq!(
            formatter.command().unwrap(),
            "'gofmt' < 'a'\\''; touch pwned; $(id) `id` \"b\".go' 2>/dev/null"
        );
        assert_eq!(quote("a\nb"), None);
        assert_eq!(quote("a\0b"), None);
        assert_eq!(quote("a\u{7f}b"), None);
        assert!(Formatter {
            file: "a\nb.go".into(),
            stamp: String::new(),
            ..formatter
        }
        .command()
        .is_none());
    }

    #[test]
    fn line_endings_and_a_byte_order_mark_come_back_as_they_were() {
        assert_eq!(eol_of("a\nb\n"), Some(Eol::Lf));
        assert_eq!(eol_of("a"), Some(Eol::Lf));
        assert_eq!(eol_of("a\r\nb\r\n"), Some(Eol::Crlf));
        assert_eq!(eol_of("a\r\nb\n"), None);
        assert_eq!(eol_of("a\rb"), None);
        assert_eq!(restore("a\nb\n", Eol::Crlf, false), "a\r\nb\r\n");
        assert_eq!(restore("a\r\nb\r\n", Eol::Lf, false), "a\nb\n");
        assert_eq!(restore("\u{FEFF}a\n", Eol::Lf, false), "a\n");
        assert_eq!(restore("a\n", Eol::Lf, true), "\u{FEFF}a\n");
        assert_eq!(restore("\u{FEFF}a\r\n", Eol::Crlf, true), "\u{FEFF}a\r\n");
    }

    #[test]
    fn what_the_person_says_yes_to_is_the_command_and_the_folder() {
        let formatter = |file: &str| Formatter {
            tool: "gofmt",
            program: "gofmt".into(),
            args: vec![],
            dir: PathBuf::from("/x"),
            file: file.into(),
            stamp: String::new(),
        };

        assert_eq!(formatter("a.go").digest(), formatter("a.go").digest());
        assert_ne!(formatter("a.go").digest(), formatter("b.go").digest());
        assert_ne!(
            formatter("a.go").digest(),
            Formatter {
                dir: PathBuf::from("/y"),
                ..formatter("a.go")
            }
            .digest()
        );
        assert!(formatter("a.go").describe().contains("'gofmt' < 'a.go'"));
    }
}
