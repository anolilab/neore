//! The formatter after an edit (arm `s12`): when `write_file`, `edit_file` or `apply_patch` has written a file, the project's own
//! formatter is run on that one file, so the text the model wrote matches what the project's hooks would enforce and what the
//! model sees next is the formatted text. Off unless the starter names the arm; design and reasoning: `docs/agents/device-core.md`,
//! "The `s12` arm".
//!
//! **No program of the project's ever writes the file.** Every formatter here reads the file on standard input and prints the
//! result; the agent replaces the file itself, through the write `edit_file` uses, held to the text it had just written.
//!
//! **Nothing runs silently.** The call that writes already asks every time. With the arm on, the request also carries the exact
//! command line ([`Formatter::describe`]) and its digest, and the run formats only when the plan made again has that digest.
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
    /// The file's folder, the command's working folder.
    dir: PathBuf,
    /// The file's name in that folder.
    file: String,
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
            "Then formats this file with {}: runs `{}` in {} (it reads the file and prints the result; no network, at most {TIMEOUT_SECS} s, in the sandbox). The file is replaced by the printed text only if it is still what was just written.",
            self.tool,
            self.command().unwrap_or_default(),
            self.dir.display()
        )
    }

    /// What the person's yes is bound to: the tool, the command and the folder.
    pub(super) fn digest(&self) -> String {
        hex(&digest(format!(
            "neore-format-v1\0{}\0{}\0{}",
            self.tool,
            self.dir.display(),
            self.command().unwrap_or_default()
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

/// The edition named by the nearest manifest that names one (a workspace's manifest answers for a member that inherits it).
fn edition(roots: &[PathBuf], dir: &Path, root: &Path) -> Option<&'static str> {
    chain(dir, root).find_map(|folder| {
        let manifest = regular(folder, "Cargo.toml")?;
        let Ok(Contents::Text { text, .. }) = fs::read_text(roots, &manifest) else {
            return None;
        };

        text.lines().find_map(|line| {
            let (name, value) = line.split_once('=')?;

            (name.trim() == "edition")
                .then(|| value.trim().trim_matches('"'))
                .and_then(|value| EDITIONS.iter().find(|edition| **edition == value))
                .copied()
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
    let formatter = |tool, program: String, args: Vec<String>| Formatter {
        tool,
        program,
        args,
        dir: dir.clone(),
        file: file.clone(),
    };

    match extension.as_str() {
        "rs" if has(&RUST_MARKERS) => {
            let edition = edition(roots, &dir, root)?;

            Some(formatter(
                "rustfmt",
                "rustfmt".into(),
                ["--edition", edition, "--emit", "stdout"]
                    .map(str::to_owned)
                    .into(),
            ))
        }
        "go" if has(&["go.mod"]) => Some(formatter("gofmt", "gofmt".into(), Vec::new())),
        extension if SCRIPT_EXTENSIONS.contains(&extension) => {
            let args = vec![format!("--stdin-filepath={file}")];

            [
                ("oxfmt", &OXFMT_MARKERS[..]),
                ("prettier", &PRETTIER_MARKERS[..]),
            ]
            .into_iter()
            .filter(|(_, markers)| has(markers))
            .find_map(|(tool, _)| {
                project_tool(&dir, root, tool).map(|program| {
                    formatter(tool, program.to_string_lossy().into_owned(), args.clone())
                })
            })
        }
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

        find(&self.active().ok()?.roots, path)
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
        let Some(command) = formatter.command() else {
            return kept("the file's name cannot be quoted for a command");
        };
        // The person's network tier and their setting for a shell without a sandbox are not this step's: no network, and a sandbox.
        let planned = self.plan_with(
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
        );
        let planned = match planned {
            Ok(planned) => planned,
            Err(_) => return kept("there is no sandbox to run it in"),
        };

        match &planned {
            Action::Shell {
                sandbox: Some(policy),
                ..
            } if policy.network == NetworkTier::Off && policy.network_gap.is_none() => {}
            _ => return kept("the network cannot be blocked for it here"),
        }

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

        super::files::hold_to(&mut write, written);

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
        put(&dir, "src/Cargo.toml", "edition = \"1999\"\n");
        assert!(find(&roots, &file)
            .unwrap()
            .command()
            .unwrap()
            .contains("'2021'"));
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
        assert!(found.command().unwrap().contains("'--stdin-filepath=a.ts'"));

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
