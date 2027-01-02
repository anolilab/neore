//! The formatter after an edit (arm `s12`): when `write_file`, `edit_file` or `apply_patch` has written a file, the project's own
//! formatter is run on that one file, so the text the model wrote matches what the project's hooks would enforce and what the
//! model sees next is the formatted text. Off unless the starter names the arm; design and reasoning: `docs/agents/device-core.md`,
//! "The `s12` arm".
//!
//! **Only formatters that are a program file of the project itself**: the project's own `node_modules/.bin/oxfmt` or `prettier`, where
//! its config is. Rust and Go are left out on purpose: `rustfmt` and `gofmt` are found by name on a `PATH`, and what `rustfmt` then
//! runs is decided by rustup (the person's toolchain, or a `rust-toolchain` of the project that may name a path) and by an edition
//! read from a manifest; none of that is a program file that a question can show and a digest can cover.
//!
//! **The agent writes the file, not the formatter.** Every formatter here reads the file on standard input and prints the result;
//! the agent replaces the file itself, through the write `edit_file` uses, held to the text it had just written. That is not a
//! confinement of the program: it is the project's own code, run in the sandbox of `bash` (no network, writes only in the approved
//! folders), and within them it can change any file, as a command of `bash` can. The prompt says so.
//!
//! **Nothing runs silently.** The call that writes already asks every time. With the arm on, the request also carries the exact
//! command line ([`Formatter::describe`]) and its digest, which covers the command, the folder and the whole program file (not the
//! code the program loads), and the run formats only when the plan made again has that digest.
//! The command goes through the same planner and runner as `bash`, with the person's network tier and "Require sandbox" setting
//! replaced by "no network, and a sandbox".
//!
//! Unix only: the command is a POSIX shell line with a redirection. On Windows nothing here finds a formatter.

#![cfg_attr(not(unix), allow(dead_code))]

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{json, Value};

use super::{digest, hunks, Toolkit};
use crate::actions::{self, Action, RunAs, ShellSettings};
use crate::agent::secrets::{closed_to_search, looks_secret};
use crate::agent::tools::{Ctx, Preview, Shown, PREVIEW_DROPPED};
use crate::fs;
use crate::sandbox::{self, NetworkTier};
use sha2::{Digest, Sha256};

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
const PRETTIER_MARKERS: [&str; 18] = [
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
    "prettier.config.cts",
    "prettier.config.ts",
    "prettier.config.mts",
];
/// What a tool reads its ignore rules from in the folder it is run in, and nowhere else: one nearer the file than that folder is not read.
const IGNORE_FILES: [&str; 2] = [".prettierignore", ".gitignore"];
const SCRIPT_EXTENSIONS: [&str; 11] = [
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "css",
];

/// One formatter, planned for one file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Formatter {
    /// What it is called to the model and the person.
    pub tool: &'static str,
    /// The real path of the project's program file.
    program: String,
    args: Vec<String>,
    /// The command's working folder: the folder the project formats from (where its config and ignore file are), so that the ignore
    /// rules apply.
    dir: PathBuf,
    /// The file's path from that folder.
    file: String,
    /// The SHA-256 of the whole program file when the formatter was planned.
    stamp: String,
}

/// The largest program file that is stamped; a larger one is no formatter.
const STAMP_LIMIT: u64 = 64 * 1024 * 1024;

/// The SHA-256 of the whole program file of a formatter, read as a stream: a tool swapped between the question and the run is another
/// command. `None` for a file that cannot be read or is over [`STAMP_LIMIT`]: no formatter is planned then.
fn program_stamp(program: &Path) -> Option<String> {
    program_stamp_within(program, STAMP_LIMIT)
}

/// [`program_stamp`] for a file of at most `limit` bytes.
fn program_stamp_within(program: &Path, limit: u64) -> Option<String> {
    use std::io::Read;

    let mut file = std::fs::File::open(program).ok()?;
    let mut hash = Sha256::new();
    let mut chunk = vec![0u8; 64 * 1024];
    let mut read = 0u64;

    loop {
        let n = file.read(&mut chunk).ok()?;

        if n == 0 {
            return Some(hex(&hash.finalize()));
        }

        read += n as u64;

        if read > limit {
            return None;
        }

        hash.update(&chunk[..n]);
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
            "Then formats this file with {tool}: runs `{command}` in {dir}. This is a program file of the project ({program}), not a fixed command of Neore's. It is asked to read this file and print the result, but it is code that runs on this computer, and it can read and change any file in the approved folders, as a shell command can (on Linux, and wherever there is no sandbox, git hooks and start-up files are not kept from it either). It runs in the sandbox with no network for at most {TIMEOUT_SECS} s. What it prints replaces this file only if the file is still what was just written. Your yes covers this command and the whole program file as it is now, not the code that program loads.",
            program = self.program,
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

/// The project's own `tool` (`node_modules/.bin/<tool>` in the file's folder or above it), by its real path, which must lie in the
/// approved folder: a link out of it is no tool of this project.
fn project_tool(dir: &Path, root: &Path, tool: &str) -> Option<PathBuf> {
    chain(dir, root).find_map(|folder| {
        let real =
            std::fs::canonicalize(folder.join("node_modules").join(".bin").join(tool)).ok()?;

        (real.starts_with(root) && real.is_file()).then_some(real)
    })
}

/// Whether the `PATH` the command gets (the agent's own, kept by the cleared environment) names only folders that are absolute and
/// outside the approved ones. The project's tool is a script that finds `node` or `sh` on it: a relative entry (an empty one is the
/// working folder) or one inside the project would let the project's own file stand in for them, and no question shows that. No
/// formatter is planned with such a `PATH`, nor with none at all (a shell then has a default of its own, which on some systems
/// holds the working folder).
///
/// **Not covered, and not refused:** a shim that a package manager writes into `node_modules/.bin` (pnpm's) starts `$basedir/node`,
/// the file next to it, before it looks at the `PATH`, so an executable `node_modules/.bin/node` of the project stands in for
/// `node`. It is the project's own file like the tool, the prompt says the program is the project's own code, and the digest
/// covers the tool and not that file.
fn path_is_plain(path: Option<&OsStr>, roots: &[PathBuf]) -> bool {
    path.is_some_and(|path| {
        std::env::split_paths(path).all(|entry| {
            let real = std::fs::canonicalize(&entry).unwrap_or_else(|_| entry.clone());

            entry.is_absolute() && !roots.iter().any(|root| real.starts_with(root))
        })
    })
}

/// Whether `path` is named like a config of either tool. The tool loads the nearest config, and a config file is itself a file the
/// tool formats (`.prettierrc.mjs`, `oxfmt.config.ts`): the text that was just written would be executed by the run that formats it.
/// No formatter is planned for such a file, nor for a patch that touches one.
pub(super) fn names_a_config(path: &Path) -> bool {
    path.file_name()
        .and_then(OsStr::to_str)
        .is_some_and(|name| OXFMT_MARKERS.contains(&name) || PRETTIER_MARKERS.contains(&name))
}

/// Whether the policy of a run denies the network and can enforce it (a policy with a `network_gap` says the opposite in its prompt).
fn blocks_the_network(policy: &sandbox::Policy) -> bool {
    policy.network == NetworkTier::Off && policy.network_gap.is_none()
}

/// The formatter the table names for `path`, or `None`: the arm does not decide that, the file does. `path` is a real path of a
/// file the write tools judged (inside an approved folder); it is judged again here, so a path outside them is never formatted.
pub(super) fn find(roots: &[PathBuf], path: &Path) -> Option<Formatter> {
    find_with(roots, path, std::env::var_os("PATH").as_deref())
}

/// [`find`] with the `PATH` the command will have.
fn find_with(roots: &[PathBuf], path: &Path, search_path: Option<&OsStr>) -> Option<Formatter> {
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
    let dir = path.parent()?;
    let file = path.file_name()?.to_str()?;
    let below = path.strip_prefix(root).ok()?;

    // The secret-name rules: a name the files view or `looks_secret` lists, at any level.
    if looks_secret(path) || closed_to_search(below) || file.chars().any(char::is_control) {
        return None;
    }

    let extension = Path::new(file).extension()?.to_str()?.to_ascii_lowercase();

    if !SCRIPT_EXTENSIONS.contains(&extension.as_str())
        || names_a_config(path)
        || !path_is_plain(search_path, roots)
    {
        return None;
    }

    [
        ("oxfmt", &OXFMT_MARKERS[..]),
        ("prettier", &PRETTIER_MARKERS[..]),
    ]
    .into_iter()
    .filter(|(_, markers)| {
        chain(dir, root).any(|folder| markers.iter().any(|name| regular(folder, name).is_some()))
    })
    .find_map(|(tool, markers)| {
        let program = project_tool(dir, root, tool)?;
        // Run from the folder the project formats from (the highest with the config or an ignore file), with the file's path from
        // there: the tool reads its ignore file from the working folder, and a bare name from the file's own folder would format a
        // file the project's ignore file leaves alone.
        let anchor = chain(dir, root)
            .filter(|folder| {
                markers
                    .iter()
                    .chain(&IGNORE_FILES)
                    .any(|name| regular(folder, name).is_some())
            })
            .last()?;

        // An ignore file nearer the file than that folder is not read by the tool either, so what it leaves out cannot be judged
        // here: no formatter for a file below one. (Not judged by its patterns: a name that exists, a link included, is enough.)
        let nearer = chain(dir, root)
            .take_while(|folder| *folder != anchor)
            .any(|folder| {
                IGNORE_FILES
                    .iter()
                    .any(|name| std::fs::symlink_metadata(folder.join(name)).is_ok())
            });

        // An ignore file that is a link, above the folder the tool runs in: a file that is not one would have made that the folder, and
        // the tool does not read it from there.
        let above = chain(dir, root)
            .skip_while(|folder| *folder != anchor)
            .skip(1)
            .any(|folder| {
                IGNORE_FILES
                    .iter()
                    .any(|name| std::fs::symlink_metadata(folder.join(name)).is_ok())
            });

        if nearer || above {
            return None;
        }

        let relative = path.strip_prefix(anchor).ok()?.to_str()?;

        Some(Formatter {
            tool,
            // Hashed now and run later: a command of the project that is still running (a background `process`, arm `s4b`) can change
            // the file in between. Not covered.
            stamp: program_stamp(&program)?,
            // A path that is not UTF-8 would be run as another path than the one that was hashed: no formatter.
            program: program.to_str()?.to_owned(),
            args: vec![format!("--stdin-filepath={relative}")],
            dir: anchor.to_path_buf(),
            file: relative.to_owned(),
        })
    })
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

/// Whether the person was shown the formatter that is about to run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Approval {
    /// Its command and program file, as they are now, are what they said yes to.
    Shown,
    /// The request was asked bare because it was too large to show the command with (`PREVIEW_DROPPED`).
    TooLarge,
    /// Nothing was shown, or something else.
    NotShown,
}

impl Approval {
    /// What `Ctx::approved` of a call that writes one file says of `formatter`.
    pub(super) fn of(approved: Option<&str>, formatter: &Formatter) -> Approval {
        match approved {
            Some(digest) if digest == formatter.digest() => Approval::Shown,
            Some(PREVIEW_DROPPED) => Approval::TooLarge,
            _ => Approval::NotShown,
        }
    }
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
            } if blocks_the_network(policy) => Ok(planned),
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
            let mut counted = 0;
            let paths = super::patch::raw_paths(input)?
                .into_iter()
                .map(|raw| self.write_target(&cwd, raw).ok())
                .collect::<Option<Vec<PathBuf>>>()?;

            // A patch that touches a config of a tool is not formatted at all (`apply_patch` agrees).
            if paths.iter().any(|path| names_a_config(path)) {
                return None;
            }

            // Only the first files that have a formatter are formatted, and only those are named.
            for path in paths {
                if let Some(formatter) = self.formatter_for(&path) {
                    if counted < MAX_PATCH_FILES {
                        counted += 1;

                        if !tools.contains(&formatter.tool) {
                            tools.push(formatter.tool);
                        }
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

                let Some(paths) = paths
                    .into_iter()
                    .map(|raw| self.write_target(&cwd, raw).ok())
                    .collect::<Option<Vec<PathBuf>>>()
                else {
                    return false;
                };

                !paths.iter().any(|path| names_a_config(path))
                    && paths.iter().any(|path| self.formatter_for(path).is_some())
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
        approved: impl Fn(&Formatter) -> Approval,
    ) -> Option<Formatted> {
        self.format_after_in(cancel, path, written, approved, TIMEOUT_SECS)
    }

    /// [`Toolkit::format_after`] with the time the formatter may take.
    pub(super) fn format_after_in(
        &self,
        cancel: &AtomicBool,
        path: &Path,
        written: &str,
        approved: impl Fn(&Formatter) -> Approval,
        seconds: u64,
    ) -> Option<Formatted> {
        let formatter = self.formatter_for(path)?;
        let active = self.active().ok()?;

        if written.is_empty() {
            return None;
        }

        let kept = |reason: &str| Some(Formatted::kept(written, reason));

        match approved(&formatter) {
            Approval::Shown => {}
            Approval::TooLarge => return kept(
                "the request was too large to show the command with it, so nothing was said yes to",
            ),
            Approval::NotShown => return kept("it is not the formatter the person was shown"),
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
    fn a_formatter_that_runs_too_long_is_ended_with_what_it_started_and_the_text_stays_as_written()
    {
        // The program starts a child that would outlive the test by half a minute and says which it is.
        let Some((dir, kit, file)) = project(
            "format-timeout",
            "#!/bin/sh\nsleep 30 &\necho $! > sleep.pid\nwait\n",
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
                |_| Approval::Shown,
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

        // The child is gone too (the process group was ended), not left to run its 30 s.
        let child: i32 = std::fs::read_to_string(dir.join("sleep.pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let gone = |pid: i32| {
            // SAFETY: signal 0 sends nothing; it only asks whether the process exists.
            let asked = unsafe { libc::kill(pid, 0) };

            asked != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        };

        for _ in 0..50 {
            if gone(child) {
                break;
            }

            std::thread::sleep(Duration::from_millis(100));
        }

        assert!(
            gone(child),
            "the child {child} of the formatter is still running"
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
                |_| Approval::Shown,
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
                |_| Approval::Shown,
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
            .format_after_in(
                &AtomicBool::new(false),
                &file,
                written,
                |_| Approval::Shown,
                5,
            )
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

        // A nearer config of the same tool is not part of it either: the digest covers the program file, the command and the folder.
        put(&dir, "sub/.prettierrc", "{}\n");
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
    fn the_script_family_needs_the_projects_own_tool_and_config_and_rust_and_go_are_never_formatted(
    ) {
        let dir = root("format-find-others");
        let roots = [dir.clone()];
        let ts = put(&dir, "web/src/a.ts", "const a = 1\n");

        // Rust and Go are left out, however well the project is set up for them.
        put(&dir, "Cargo.toml", "[package]\nedition = \"2021\"\n");
        put(&dir, "rustfmt.toml", "max_width = 80\n");
        put(&dir, "go.mod", "module x\n");
        assert_eq!(find(&roots, &put(&dir, "src/lib.rs", "fn a(){}\n")), None);
        assert_eq!(
            find(&roots, &put(&dir, "a/main.go", "package main\n")),
            None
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

    #[cfg(unix)]
    #[test]
    fn no_formatter_is_planned_with_a_path_that_a_file_of_the_project_could_stand_in_on() {
        let dir = root("format-search-path");
        let roots = [dir.clone()];
        let file = put(&dir, "a.ts", "const a = 1\n");

        put(&dir, ".prettierrc", "{}\n");
        put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::os::unix::fs::symlink(dir.join("bin"), dir.join("link-to-bin")).unwrap();

        let path = |entries: &[&str]| std::env::join_paths(entries).unwrap();
        let elsewhere = root("format-search-path-elsewhere");
        let outside = elsewhere.to_string_lossy().into_owned();
        let inside = dir.join("bin").to_string_lossy().into_owned();
        let link = dir.join("link-to-bin").to_string_lossy().into_owned();

        assert!(find_with(&roots, &file, Some(&path(&["/usr/bin", &outside]))).is_some());
        assert!(
            find_with(&roots, &file, None).is_none(),
            "no PATH at all: a shell then has a default of its own, which can hold the working folder"
        );
        assert!(
            find_with(
                &roots,
                &file,
                Some(&path(&["/usr/bin", "node_modules/.bin"]))
            )
            .is_none(),
            "a relative entry"
        );
        assert!(
            find_with(
                &roots,
                &file,
                Some(&std::ffi::OsString::from("/usr/bin::/bin"))
            )
            .is_none(),
            "an empty entry is the working folder"
        );
        assert!(
            find_with(&roots, &file, Some(&path(&[&inside, "/usr/bin"]))).is_none(),
            "a folder of the project"
        );
        assert!(
            find_with(&roots, &file, Some(&path(&[&link]))).is_none(),
            "a link into the project"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_file_named_like_a_config_of_a_tool_is_never_formatted_and_every_config_name_counts() {
        let dir = root("format-config-names");
        let roots = [dir.clone()];

        put(&dir, ".prettierrc", "{}\n");
        put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");

        // The tool loads the nearest config, and a config is a file it formats: the text just written would be run.
        for name in [
            ".prettierrc.mjs",
            ".prettierrc.cjs",
            ".prettierrc.json",
            "prettier.config.js",
            "prettier.config.cts",
            "oxfmt.config.ts",
            "oxfmt.config.mjs",
            ".oxfmtrc.json",
            "sub/.prettierrc.ts",
        ] {
            assert_eq!(
                find(&roots, &put(&dir, name, "export default {}\n")),
                None,
                "{name}"
            );
            assert!(names_a_config(Path::new(name)), "{name}");
        }

        assert!(find(&roots, &put(&dir, "prettier.config.txt", "x\n")).is_none());
        assert!(
            !names_a_config(Path::new("a.ts")) && !names_a_config(Path::new("my.prettierrc.js"))
        );
        assert!(find(&roots, &put(&dir, "a.ts", "const a = 1\n")).is_some());

        // `prettier.config.cts` is a config of the list: alone, it is enough for the tool to be found for another file.
        let other = root("format-config-cts");
        let roots = [other.clone()];

        put(&other, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");

        let file = put(&other, "a.ts", "const a = 1\n");

        assert!(find(&roots, &file).is_none());
        put(&other, "prettier.config.cts", "export default {}\n");
        assert!(find(&roots, &file).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn an_ignore_file_that_is_a_link_above_the_folder_the_tool_runs_in_means_no_formatter() {
        let dir = root("format-link-above");
        let roots = [dir.clone()];

        put(&dir, "pkg/.prettierrc", "{}\n");
        put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");

        let file = put(&dir, "pkg/src/a.ts", "const a = 1\n");

        assert_eq!(find(&roots, &file).unwrap().dir, dir.join("pkg"));

        // A file that is not a link would be the folder the tool runs in; a link is not one, and it is not read from `pkg`.
        std::os::unix::fs::symlink("/nonexistent", dir.join(".prettierignore")).unwrap();
        assert_eq!(find(&roots, &file), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_policy_is_a_network_block_only_when_it_denies_the_network_and_can_enforce_it() {
        let support = sandbox::support();
        let Ok(Some(mut policy)) =
            sandbox::policy_for_call(&support, false, NetworkTier::Off, &[], None)
        else {
            return;
        };

        assert!(blocks_the_network(&policy));

        policy.network_gap = Some("not blocked on this CPU".into());
        assert!(!blocks_the_network(&policy));

        policy.network_gap = None;
        policy.network = NetworkTier::On;
        assert!(!blocks_the_network(&policy));
    }

    #[cfg(unix)]
    #[test]
    fn an_ignore_file_nearer_the_file_than_the_folder_the_tool_runs_in_means_no_formatter() {
        let dir = root("format-nearer-ignore");
        let roots = [dir.clone()];

        put(&dir, ".prettierrc", "{}\n");
        put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");
        put(&dir, "pkg/.prettierignore", "gen/\n");
        put(&dir, "other/.gitignore", "gen/\n");

        for (name, formatted) in [
            ("a.ts", true),
            ("pkg/gen/a.ts", false),
            ("pkg/a.ts", false),
            ("other/gen/a.ts", false),
            ("plain/src/a.ts", true),
        ] {
            assert_eq!(
                find(&roots, &put(&dir, name, "const a = 1\n")).is_some(),
                formatted,
                "{name}"
            );
        }

        // A link named like an ignore file is one too: what it leads to is not judged.
        std::os::unix::fs::symlink("/nonexistent", dir.join("plain/.prettierignore")).unwrap();
        assert!(find(&roots, &dir.join("plain/src/a.ts")).is_none());
        assert!(find(&roots, &dir.join("plain/a.ts")).is_none());

        // An ignore file in the folder the tool runs in is the tool's to read.
        put(&dir, ".prettierignore", "apps/\n");
        assert!(find(&roots, &dir.join("a.ts")).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn a_program_file_that_cannot_be_read_or_is_too_large_to_stamp_is_not_stamped_and_no_formatter()
    {
        use std::os::unix::fs::PermissionsExt;

        let dir = root("format-stamp-limits");
        let roots = [dir.clone()];
        let file = put(&dir, "a.ts", "const a = 1\n");
        let tool = put(&dir, "node_modules/.bin/prettier", "#!/bin/sh\ncat\n");

        put(&dir, ".prettierrc", "{}\n");
        assert!(find(&roots, &file).is_some());

        // Not readable.
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o000)).unwrap();
        assert!(find(&roots, &file).is_none());
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();

        // Read in full, as a stream, up to the limit, and not beyond it (the limit is a small one here: the real one is 64 MiB).
        std::fs::write(&tool, vec![b'a'; 200_000]).unwrap();
        assert!(program_stamp_within(&tool, 200_000).is_some());
        assert!(program_stamp_within(&tool, 199_999).is_none());

        let whole = program_stamp_within(&tool, 200_000).unwrap();
        let mut bytes = std::fs::read(&tool).unwrap();

        // A change at the very end is another stamp, as one at the start is.
        *bytes.last_mut().unwrap() = b'b';
        std::fs::write(&tool, &bytes).unwrap();
        assert_ne!(program_stamp_within(&tool, 200_000).unwrap(), whole);
        assert_eq!(STAMP_LIMIT, 64 * 1024 * 1024);
    }

    #[test]
    fn a_name_is_quoted_so_that_nothing_in_it_is_a_command() {
        let formatter = Formatter {
            tool: "prettier",
            program: "/project/node_modules/.bin/prettier".into(),
            args: vec![],
            dir: PathBuf::from("/x"),
            file: "a'; touch pwned; $(id) `id` \"b\".go".into(),
            stamp: String::new(),
        };

        assert_eq!(
            formatter.command().unwrap(),
            "'/project/node_modules/.bin/prettier' < 'a'\\''; touch pwned; $(id) `id` \"b\".go' 2>/dev/null"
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
            tool: "prettier",
            program: "/project/node_modules/.bin/prettier".into(),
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
        assert!(formatter("a.go")
            .describe()
            .contains("'/project/node_modules/.bin/prettier' < 'a.go'"));
    }
}
