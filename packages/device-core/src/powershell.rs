//! The shell the first-party agent's command tool runs on Windows (decision 13 of the plan): PowerShell, `pwsh` (7 and
//! later) when it is on the machine, else Windows PowerShell 5.1, which every supported Windows has.
//!
//! The command line the model wrote is never put on a command line. It is wrapped in a short script (UTF-8 output,
//! no progress records, an exit code that means what a shell's does) and handed over as `-EncodedCommand`, base64 of the
//! UTF-16LE text, so **no quoting layer between this process and PowerShell can change it**: what the model wrote is what
//! PowerShell parses. The process starts with no profile (`-NoProfile`), without a prompt (`-NonInteractive`), with the
//! execution policy relaxed for that process only (`-ExecutionPolicy Bypass` on the command line is process scope and
//! writes nothing to the registry), text in and out (`-InputFormat Text -OutputFormat Text`, so Windows PowerShell 5.1 does
//! not wrap its error stream in CLIXML), and with standard input closed by the caller.
//!
//! Everything here but [`program`] is plain text work, so its tests run on every platform.

/// The exit code a command line ends with, as a shell would say it: 0 when its last statement succeeded; otherwise the
/// last native program's code when it left one, else 1. (`-Command` alone folds every native code into 0 or 1.)
const TRAILER: &str = "$neoreOk = $?\n$neoreCode = $LASTEXITCODE\nif ($neoreOk) { exit 0 } elseif ($neoreCode) { exit $neoreCode } else { exit 1 }\n";

/// The exit code of a shell that refused to run the command: its session is not in full language mode, or it could not
/// signal that it was up. The host reads it as "not run" only when the signal also never came (so a command's own `exit` of
/// this number, after the signal, is its own). Written out in [`ENCODING`] and [`SIGNAL`], where the script cannot name a
/// Rust constant; a test holds the three together.
pub const NOT_STARTED_EXIT: i32 = 20051;

/// The name of the environment variable that carries the name of the event a run is told to signal when its shell is up and
/// about to run the command (see [`SIGNAL`]). The command's own timeout is counted from that signal, not from the process
/// start: Windows PowerShell 5.1 takes seconds to start on a busy machine, and a command must not time out in them.
pub const START_EVENT_VARIABLE: &str = "NEORE_SHELL_STARTED";

/// The same signal for a run inside the confinement, where a named event of the agent is out of the shell's reach (named
/// objects of another security context cannot be opened there: measured): the name of a file in the run's private folder, which
/// the shell creates when it is up. Written out in [`SIGNAL`]; a test holds the two together.
pub const START_FILE_VARIABLE: &str = "NEORE_SHELL_STARTED_FILE";

/// The exit code of a shell that could not enter the folder it was told to work in ([`CWD_VARIABLE`]): a line on standard error,
/// `neore: could not enter the working folder (...)`, says which step failed and why, and the host reports it as "not run" when the
/// start was never signalled (as for [`NOT_STARTED_EXIT`], which says something else: the shell could not signal its start).
/// Written out in [`LOCATION`], where the script cannot name a Rust constant; a test holds the two together.
pub const NOT_ENTERED_EXIT: i32 = 20052;

/// The line the shell writes when it cannot enter its folder; the host quotes what follows it.
pub const NOT_ENTERED_MARK: &str = "neore: could not enter the working folder";

/// The name of the variable that carries the folder a run in the confinement is to work in. The system starts a process in the
/// folder it is given, but inside the confinement a shell was seen to answer a relative path as if it were somewhere else (the
/// AppContainer tier: a file of the folder "does not exist"), so the wrapper goes to the folder itself, by its own full path, and
/// a shell that cannot is a shell that did not run the command ([`NOT_ENTERED_EXIT`]). Only confined runs set it.
pub const CWD_VARIABLE: &str = "NEORE_SHELL_CWD";

/// Set first: output as UTF-8 without a byte order mark, the way the agent reads it; no progress records (5.1 would write
/// them to the error stream as XML). The encoding is best effort: with no console to set it on, PowerShell throws, and the
/// command still runs. **No cmdlet is called here or in [`PRELOAD`] before the core modules are in**: in Windows PowerShell 5.1
/// the first cmdlet that is not yet loaded (`New-Object`, `Write-Output`, `Get-ChildItem`: the Utility and Management modules
/// load on demand) makes it look the command up in the module-analysis cache, and with no usable cache it analyses every
/// module folder of the machine before it goes on: 16 s at every start of a short-lived shell, measured. .NET calls need none.
const ENCODING: &str = "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 20051 }\n$ProgressPreference = 'SilentlyContinue'\ntry { $neoreUtf8 = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = $neoreUtf8; [Console]::OutputEncoding = $neoreUtf8; $OutputEncoding = $neoreUtf8 } catch { }\n";

/// Windows PowerShell 5.1 only (PowerShell 7 has these modules loaded): the four core modules, imported by the full path of
/// their manifests under `$PSHOME`, never by name from `PSModulePath`. A module imported by path needs no lookup and no
/// analysis, and `Import-Module` itself is in the snap-in that is always loaded. After this the cmdlets of everyday commands
/// (`Write-Output`, `Get-ChildItem`, `Select-String`, `Get-Process`, `Get-FileHash`'s neighbours) are already there. A module
/// outside these four still loads on first use, with the analysis, which is slower once; nothing is stopped from loading.
///
/// Measured on a `windows-latest` runner (hundreds of modules installed): a cleared Windows PowerShell 5.1 start took 17 to
/// 19 s without this line and 0.29 to 0.31 s with it.
const PRELOAD: &str = "if ($PSVersionTable.PSVersion.Major -lt 6) { try { foreach ($neoreModule in 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Diagnostics') { Import-Module -Name \"$PSHOME\\Modules\\$neoreModule\\$neoreModule.psd1\" -DisableNameChecking -ErrorAction SilentlyContinue } } catch { } }\n";

/// Last, the start event is signalled, so the command's own clock starts when everything above is done. A run that made
/// no event has no variable, and its command runs unsignalled (a caller that starts the shell by hand); one whose variable
/// is set and whose event cannot be opened or signalled (`ConstrainedLanguage` blocks the static calls, a policy, an
/// event someone else has taken) **does not run the command**: it exits with [`NOT_STARTED_EXIT`] and the host says so.
const SIGNAL: &str = "try { if ($env:NEORE_SHELL_STARTED) { [void][System.Threading.EventWaitHandle]::OpenExisting($env:NEORE_SHELL_STARTED).Set() } elseif ($env:NEORE_SHELL_STARTED_FILE) { [System.IO.File]::WriteAllBytes($env:NEORE_SHELL_STARTED_FILE, [byte[]]::new(0)) } } catch { exit 20051 }\n";

/// After the modules are in (it calls a cmdlet): the run's own folder, where it has been told one (see [`CWD_VARIABLE`]).
///
/// A shell the system already started in the folder (its location is the folder) is left where it is: nothing to enter, and its
/// relative paths resolve there. Otherwise two steps, so a failure says which: the process's own folder (`SetCurrentDirectory`, which a program the command starts inherits),
/// then PowerShell's location (`Set-Location`, which its cmdlets resolve a relative path against). A failure writes the step, the
/// folder, whether the folder, its parent and each folder above are visible to this shell at all, and the error, and exits with
/// [`NOT_ENTERED_EXIT`].
const LOCATION: &str = "try { if ($env:NEORE_SHELL_CWD -and ((Get-Location).Path -ne $env:NEORE_SHELL_CWD)) { $neoreStep = 'SetCurrentDirectory'; [System.IO.Directory]::SetCurrentDirectory($env:NEORE_SHELL_CWD); $neoreStep = 'Set-Location'; Set-Location -LiteralPath $env:NEORE_SHELL_CWD -ErrorAction Stop } } catch { try { $neoreSeen = 'folder visible: ' + [System.IO.Directory]::Exists($env:NEORE_SHELL_CWD) + ', parent visible: ' + [System.IO.Directory]::Exists([System.IO.Path]::GetDirectoryName($env:NEORE_SHELL_CWD)); $neoreUp = ''; $neoreAt = [System.IO.Path]::GetDirectoryName($env:NEORE_SHELL_CWD); for ($neoreN = 0; $neoreAt -and $neoreN -lt 16; $neoreN++) { $neoreUp += ' ' + $neoreAt + '=' + [System.IO.Directory]::Exists($neoreAt); $neoreAt = [System.IO.Path]::GetDirectoryName($neoreAt) }; $neoreSeen += ', folders above:' + $neoreUp } catch { $neoreSeen = 'not checked' }; [Console]::Error.WriteLine('neore: could not enter the working folder (' + $neoreStep + ', ' + $env:NEORE_SHELL_CWD + ', ' + $neoreSeen + '): ' + $_.Exception.Message); exit 20052 }\n";

/// The script PowerShell runs for `line`: the preamble, the command on lines of its own (so a trailing comment cannot
/// swallow what follows), and the exit code.
pub fn script(line: &str) -> String {
    format!("{ENCODING}{PRELOAD}{LOCATION}{SIGNAL}{line}\n{TRAILER}")
}

/// What `-EncodedCommand` takes: base64 of the script as UTF-16LE.
pub fn encode_command(script: &str) -> String {
    let bytes: Vec<u8> = script
        .encode_utf16()
        .flat_map(|unit| unit.to_le_bytes())
        .collect();

    crate::base64::encode(&bytes)
}

/// The arguments (after the program) that run `line`, the same for Windows PowerShell 5.1 and PowerShell 7. Every value
/// here is one both accept (`-InputFormat` and `-OutputFormat` take `Text` or `XML` and nothing else: another value is a
/// usage error and an empty run). Windows PowerShell 5.1 can still wrap what it writes to standard error in CLIXML when its
/// standard input is redirected, whatever these say; [`strip_clixml`] is what the caller applies to its output.
pub fn arguments(line: &str) -> Vec<String> {
    arguments_for_script(&script(line))
}

/// [`arguments`] for a whole script of the caller's own (the tests put something before the wrapper).
#[doc(hidden)]
pub fn arguments_for_script(script: &str) -> Vec<String> {
    let mut arguments = FIXED_ARGUMENTS.map(str::to_owned).to_vec();

    arguments.push(encode_command(script));

    arguments
}

/// What every start passes before the command: no logo, no profile, no prompt, the execution policy relaxed for this process
/// only, text in and out, and the encoded command to follow.
const FIXED_ARGUMENTS: [&str; 10] = [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-InputFormat",
    "Text",
    "-OutputFormat",
    "Text",
    "-EncodedCommand",
];

/// Whether `program` is Windows PowerShell 5.1 (`powershell.exe`) and not PowerShell 7, by the text of its path (either
/// separator).
pub fn is_classic(program: &std::path::Path) -> bool {
    program.to_str().is_some_and(|text| {
        text.rsplit(['/', '\\'])
            .next()
            .is_some_and(|name| name.eq_ignore_ascii_case("powershell.exe"))
    })
}

/// What a PowerShell run needs from the process that starts it, besides being started: the program and its arguments, the
/// variables to add when its environment is cleared, the name of the variable that carries its start event, the exit code
/// of a shell that would not run the command, and what to do with its output. The shell module applies it and knows
/// nothing of what it holds.
pub struct Launch {
    pub program: std::path::PathBuf,
    pub args: Vec<String>,
    /// For a cleared environment only.
    pub env: Vec<(std::ffi::OsString, std::ffi::OsString)>,
    pub start_variable: &'static str,
    /// The variable that names the file a confined shell creates when it is up (see [`START_FILE_VARIABLE`]).
    pub start_file_variable: &'static str,
    /// The variable that names the folder a confined shell enters (see [`CWD_VARIABLE`]).
    pub cwd_variable: &'static str,
    /// Takes what the shell wrote (standard output and error together) back to what the command printed.
    pub clean: fn(&str) -> String,
    /// Why the shell did not run the command, from how it exited and what it wrote (cleaned): [`why_not_run`]. The host asks it
    /// only for a run whose shell never signalled that it was up, so a command's own `exit 20051` after the signal stays its own.
    pub why_not_run: fn(Option<i32>, &str) -> Option<NotRun>,
}

/// Why a shell did not run the command, and which of the two reasons it was: the host words the second with what the confinement
/// knows about the folder, and must not have to read its own text to tell.
#[derive(Debug, PartialEq, Eq)]
pub enum NotRun {
    /// It could not signal that it was up ([`NOT_STARTED_EXIT`]).
    Signal(String),
    /// It could not enter the folder it was told to work in ([`NOT_ENTERED_EXIT`]).
    Folder(String),
}

impl NotRun {
    pub fn text(&self) -> &str {
        match self {
            NotRun::Signal(text) | NotRun::Folder(text) => text,
        }
    }
}

/// Why a shell that exited with `exit` and wrote `written` did not run the command: it could not signal its start
/// ([`NOT_STARTED_EXIT`]) or could not enter its folder ([`NOT_ENTERED_EXIT`]), in words that keep the two apart. `None` for every
/// other exit.
pub fn why_not_run(exit: Option<i32>, written: &str) -> Option<NotRun> {
    match exit {
        Some(NOT_STARTED_EXIT) => Some(NotRun::Signal(
            "the shell could not signal its start (ConstrainedLanguage mode or a policy?), so the command was not run".into(),
        )),
        Some(NOT_ENTERED_EXIT) => Some(NotRun::Folder(format!(
            "the shell could not enter the working folder, so the command was not run{}",
            entering_failure(written)
        ))),
        _ => None,
    }
}

/// What the shell said about a folder it could not enter: the text after its mark on the line that has it, `" (step, folder, …): why"`,
/// or nothing when it said none.
fn entering_failure(written: &str) -> String {
    written
        .lines()
        .find_map(|line| {
            line.split_once(NOT_ENTERED_MARK)
                .map(|(_, rest)| rest.trim_end().to_owned())
        })
        .unwrap_or_default()
}

/// The launch of `line`: the PowerShell to run (see [`program`]; `classic_only` is for the tests), its arguments, and, when
/// the run's environment is `cleared` and the shell is Windows PowerShell 5.1, a `PSModulePath` of the system's own folders.
#[cfg(windows)]
pub fn launch(line: &str, classic_only: bool, cleared: bool) -> Result<Launch, String> {
    let program = program(classic_only)
        .ok_or("PowerShell was not found: neither pwsh.exe on the PATH nor Windows PowerShell")?;
    let module_path = (cleared && is_classic(&program))
        .then(|| {
            system_module_path(
                std::env::var("ProgramFiles").ok().as_deref(),
                std::env::var("SystemRoot").ok().as_deref(),
                |folder| std::path::Path::new(folder).is_dir(),
            )
        })
        .flatten();

    Ok(Launch {
        args: arguments(line),
        env: module_path
            .into_iter()
            .map(|value| ("PSModulePath".into(), value.into()))
            .collect(),
        program,
        start_variable: START_EVENT_VARIABLE,
        start_file_variable: START_FILE_VARIABLE,
        cwd_variable: CWD_VARIABLE,
        why_not_run,
        clean: strip_clixml,
    })
}

/// The `PSModulePath` of a Windows PowerShell 5.1 run: the system's own two module folders and nothing else, the ones that
/// exist. Without it 5.1 searches every folder of the person's and the machine's value on the first command it looks up, and
/// reads every module manifest in them: 17 s on a machine with hundreds of third-party modules, at every start, because a
/// short-lived start never saves the analysis it makes. It also keeps the shell from loading a module that a folder of the
/// person's (Documents, a project) supplies: nothing the folder supplies runs without the person's approval. Any other module is
/// imported by its full path. `None` when neither folder exists (then PowerShell's own default stands).
pub fn system_module_path(
    program_files: Option<&str>,
    system_root: Option<&str>,
    exists: impl Fn(&str) -> bool,
) -> Option<String> {
    let folders: Vec<String> = [
        program_files
            .map(|root| format!(r"{}\WindowsPowerShell\Modules", root.trim_end_matches('\\'))),
        system_root.map(|root| {
            format!(
                r"{}\System32\WindowsPowerShell\v1.0\Modules",
                root.trim_end_matches('\\')
            )
        }),
    ]
    .into_iter()
    .flatten()
    .filter(|folder| exists(folder))
    .collect();

    (!folders.is_empty()).then(|| folders.join(";"))
}

/// `text` with each CLIXML envelope replaced by the text of its error stream: the safety net for a Windows PowerShell that
/// wraps what it writes to standard error anyway. An envelope is `#< CLIXML` at the start of a line, then a line break, then
/// `<Objs …>` and a closing `</Objs>`, nothing less: output that merely contains those words (a file that is printed, a diff)
/// is not touched, and neither is a cut-off envelope. Inside one, the error text is kept (decoded), the progress and other
/// objects are dropped, and any text that is not an element (a line of standard output that landed between two) stays.
pub fn strip_clixml(text: &str) -> String {
    const MARK: &str = "#< CLIXML";
    const END: &str = "</Objs>";

    let mut out = String::new();
    let mut last = 0;
    let mut search = 0;

    while let Some(found) = text[search..].find(MARK) {
        let at = search + found;
        let at_line_start = at == 0 || text.as_bytes()[at - 1] == b'\n';
        let after = &text[at + MARK.len()..];
        let body = after
            .strip_prefix("\r\n")
            .or_else(|| after.strip_prefix('\n'))
            .filter(|body| body.starts_with("<Objs"));
        let closed = body.and_then(|body| body.find(END).map(|end| (body, end)));

        match (at_line_start, closed) {
            (true, Some((body, end))) => {
                out.push_str(&text[last..at]);
                out.push_str(&envelope_text(&body[..end]));

                last = text.len() - (body.len() - end - END.len());
                search = last;
            }
            _ => search = at + MARK.len(),
        }
    }

    out.push_str(&text[last..]);

    out
}

/// What an envelope's body (from `<Objs …>`, before `</Objs>`) says: the decoded text of each `<S S="Error">` element, the
/// text that lies outside every element as it is, and nothing of the other elements.
fn envelope_text(body: &str) -> String {
    const ERROR: &str = "<S S=\"Error\">";

    // Past the opening tag of `<Objs …>`.
    let mut rest = body.find('>').map_or("", |end| &body[end + 1..]);
    let mut out = String::new();

    while !rest.is_empty() {
        if let Some(inner) = rest.strip_prefix(ERROR) {
            let end = inner.find("</S>").unwrap_or(inner.len());

            out.push_str(&decode_clixml(&inner[..end]));
            rest = inner.get(end + 4..).unwrap_or("");
        } else if rest.starts_with("<S ") {
            let end = rest.find("</S>").map_or(rest.len(), |end| end + 4);

            rest = &rest[end..];
        } else if rest.starts_with("<Obj ") || rest.starts_with("<Obj>") {
            rest = &rest[object_end(rest)..];
        } else {
            let step = rest.chars().next().map_or(1, char::len_utf8);

            out.push_str(&rest[..step]);
            rest = &rest[step..];
        }
    }

    out
}

/// Where the `<Obj …>` at the start of `text` ends, nested objects counted.
fn object_end(text: &str) -> usize {
    let mut depth = 0usize;
    let mut at = 0;

    while at < text.len() {
        let here = &text[at..];

        if here.starts_with("</Obj>") {
            depth -= 1;
            at += "</Obj>".len();

            if depth == 0 {
                return at;
            }
        } else if here.starts_with("<Obj ") || here.starts_with("<Obj>") {
            depth += 1;
            at += "<Obj".len();
        } else {
            at += here.chars().next().map_or(1, char::len_utf8);
        }
    }

    text.len()
}

/// XML's five entities, then PowerShell's `_xHHHH_` (a UTF-16 unit, so a pair makes one character; `_x005F_` is a plain
/// underscore).
fn decode_clixml(text: &str) -> String {
    let text = text
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&");
    let bytes = text.as_bytes();
    let mut out = String::new();
    let mut units: Vec<u16> = Vec::new();
    let mut at = 0;

    let flush = |units: &mut Vec<u16>, out: &mut String| {
        out.push_str(&String::from_utf16_lossy(units));
        units.clear();
    };

    while at < text.len() {
        let escaped = bytes.get(at..at + 7).filter(|piece| {
            piece[0] == b'_'
                && piece[1] == b'x'
                && piece[6] == b'_'
                && piece[2..6].iter().all(u8::is_ascii_hexdigit)
        });

        if let Some(piece) = escaped {
            let hex = std::str::from_utf8(&piece[2..6]).unwrap_or("0000");

            units.push(u16::from_str_radix(hex, 16).unwrap_or(0xFFFD));
            at += 7;
        } else {
            flush(&mut units, &mut out);

            // A whole character: `at` is on a boundary, because everything before it was ASCII escapes or whole characters.
            let character = text[at..].chars().next().unwrap_or('\u{FFFD}');

            out.push(character);
            at += character.len_utf8();
        }
    }

    flush(&mut units, &mut out);

    out
}

/// What the agent's shell tool may say about `git` in the sandbox. **It was measured only in Tier B** (the AppContainer, on Windows 10
/// 19045 and 11 26200: `docs/agents/windows-confinement-measurements.md`): there every `git` call exits 128 with "could not open
/// '/dev/null'" unless the NUL device carries the entry that `neore-host windows-allow-nul` makes. Nothing is measured for the process
/// container (Tier A), so there, and wherever the tier is not known, the text claims neither.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GitInSandbox {
    DoesNotRun,
    Runs,
    Unknown,
}

/// The sentence of [`DESCRIPTION`] that [`description`] swaps.
pub const GIT_DOES_NOT_RUN: &str = "In the sandbox git does not run, nor does any program from its bundled Unix runtime (sh, uname and the like): it exits 128 with \"could not open '/dev/null'\". Read and edit a repository's files with the file tools; a commit, a diff or a status cannot be made from this shell.";

/// What it says where the NUL entry is there (measured in Tier B: `sh.exe` still fails to start, on a second denial that the entry does not touch).
pub const GIT_RUNS: &str = "In the sandbox git runs, but the programs of its bundled Unix runtime do not (sh, ssh, uname, gpg, and so hooks, filters and signing): they fail with an access denied error. Pass an identity with `git -c user.name=... -c user.email=...`; a hook or filter that needs one of those programs cannot run here.";

/// What it says where nothing was measured.
pub const GIT_UNKNOWN: &str = "Whether git runs in the sandbox is not known on this computer: try it, and if it exits 128 with \"could not open '/dev/null'\", read and edit a repository's files with the file tools instead.";

/// The shell tool's text for what is known about `git` here: [`DESCRIPTION`] as it is where git does not run, with its git sentence
/// swapped for [`GIT_RUNS`] or [`GIT_UNKNOWN`] otherwise.
pub fn description(git: GitInSandbox) -> std::borrow::Cow<'static, str> {
    let sentence = match git {
        GitInSandbox::DoesNotRun => return std::borrow::Cow::Borrowed(DESCRIPTION),
        GitInSandbox::Runs => GIT_RUNS,
        GitInSandbox::Unknown => GIT_UNKNOWN,
    };

    std::borrow::Cow::Owned(DESCRIPTION.replace(GIT_DOES_NOT_RUN, sentence))
}

/// What is known about `git` in the sandbox on this computer **now**: Tier B with no entry on the NUL device is the measured failure,
/// Tier B with the entry is the measured success, and any other tier (or another system) is not measured. Read once, when the toolkit
/// is built; a person who runs the step later sees it at the next start.
pub fn git_in_sandbox() -> GitInSandbox {
    #[cfg(windows)]
    if crate::winconfine::tier() == crate::winconfine::Tier::AppContainer {
        return if crate::winconfine::nul_access::device_has_entry() {
            GitInSandbox::Runs
        } else {
            GitInSandbox::DoesNotRun
        };
    }

    GitInSandbox::Unknown
}

#[cfg(test)]
mod git_text {
    use super::*;

    #[test]
    fn the_git_sentence_is_in_the_default_text_and_only_it_changes() {
        assert!(DESCRIPTION.contains(GIT_DOES_NOT_RUN));
        assert_eq!(description(GitInSandbox::DoesNotRun), DESCRIPTION);

        for (state, sentence) in [
            (GitInSandbox::Runs, GIT_RUNS),
            (GitInSandbox::Unknown, GIT_UNKNOWN),
        ] {
            let text = description(state);

            assert!(text.contains(sentence) && !text.contains("git does not run"));
            assert_eq!(text.replace(sentence, GIT_DOES_NOT_RUN), DESCRIPTION);
        }
    }

    #[test]
    fn where_nothing_was_measured_the_text_claims_neither_way() {
        let text = description(GitInSandbox::Unknown);

        assert!(text.contains("not known on this computer"));
        assert!(!text.contains(GIT_DOES_NOT_RUN) && !text.contains(GIT_RUNS));
        // Not Windows (or no Tier B): not measured.
        #[cfg(not(windows))]
        assert_eq!(git_in_sandbox(), GitInSandbox::Unknown);
    }
}

/// The PowerShell to run: `pwsh.exe` from the first absolute `PATH` entry that has one, unless `windows_only`, else
/// Windows PowerShell 5.1 by its fixed place under the system folder. A `pwsh.cmd` or any other shim is never taken.
#[cfg(windows)]
pub fn program(windows_only: bool) -> Option<std::path::PathBuf> {
    use std::path::PathBuf;

    if !windows_only {
        let found = std::env::var_os("PATH").and_then(|path| {
            std::env::split_paths(&path)
                .filter(|entry| entry.is_absolute())
                .map(|entry| entry.join("pwsh.exe"))
                .find(|candidate| candidate.is_file())
        });

        if found.is_some() {
            return found;
        }
    }

    let root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("windir"))
        .map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
    let classic = root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");

    classic.is_file().then_some(classic)
}

/// Where the first-party agent's command tool says it runs, for the model: the dialect and its quoting rules. One text,
/// so the tool's description and the tests read the same words.
pub const DESCRIPTION: &str = "Runs one PowerShell command line in the working folder (PowerShell 7 when it is installed, else Windows PowerShell 5.1), with no profile and no input, in the sandbox where the person has one, and with no network unless the person allowed it. In the sandbox a command can write only in the approved folders and in a temp folder ($env:TEMP) that is new for each command and gone when it ends, and the rest of the person's profile folder is hidden: keep any file a later command needs in the working folder. In the sandbox git does not run, nor does any program from its bundled Unix runtime (sh, uname and the like): it exits 128 with \"could not open '/dev/null'\". Read and edit a repository's files with the file tools; a commit, a diff or a status cannot be made from this shell. A command that runs outside the sandbox, where the person allows it, runs git as usual. Write PowerShell, not Unix shell syntax: join commands with `;` (`&&` and `||` exist only in PowerShell 7), set a variable with `$name = value`, read the environment with `$env:NAME`, and list files with Get-ChildItem. Quoting: single quotes are literal, and a quote inside them is written twice ('it''s'); double quotes expand $variables and $(expressions), and the escape is a backtick (`n is a newline), not a backslash. To run a program whose path has spaces, quote it and put & first: & 'C:\\Program Files\\tool\\tool.exe' --flag. Paths take either slash. A .cmd or .bat file is run by PowerShell through cmd.exe, which has its own quoting. On Windows PowerShell 5.1 only the system's own module folders are searched (the person's and the project's are not): import any other module by its full path, as in Import-Module C:\\path\\module.psd1. The exit code is the last native program's, or 1 when the last statement failed. It stops after timeout seconds (default 60, at most 600). Long output is cut in the middle; the whole of it is kept in a file whose path is given, which read_file can read.";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_is_encoded_as_utf16le_base64() {
        // `printf 'Write-Output 1' | iconv -f utf-8 -t utf-16le | base64`
        assert_eq!(
            encode_command("Write-Output 1"),
            "VwByAGkAdABlAC0ATwB1AHQAcAB1AHQAIAAxAA=="
        );
        // A character outside the basic plane takes a surrogate pair, 4 bytes.
        assert_eq!(
            encode_command("😀"),
            crate::base64::encode(&[0x3D, 0xD8, 0x00, 0xDE])
        );
    }

    #[test]
    fn the_command_is_on_lines_of_its_own_between_the_preamble_and_the_exit_code() {
        let text = script("Get-Date # a comment with no newline");

        // The language mode is the very first statement: nothing else is worth running in a session that is not full language.
        assert!(text.starts_with("if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { exit 20051 }\n$ProgressPreference = 'SilentlyContinue'\n"));
        // The start is signalled by the name this module says, and before the command.
        assert!(SIGNAL.contains(START_EVENT_VARIABLE));
        assert!(SIGNAL.contains(START_FILE_VARIABLE));
        // The run's folder is entered after the core modules are in (it calls a cmdlet) and before the start is signalled, so a
        // shell that cannot go there is reported as not started and the command's clock never ran.
        assert!(LOCATION.contains(CWD_VARIABLE));
        assert!(LOCATION.contains(&format!("exit {NOT_ENTERED_EXIT}")));
        assert!(LOCATION.contains(NOT_ENTERED_MARK));
        // A failure names every folder above the run's folder this shell can see, so the next report says which one it could not pass.
        assert!(LOCATION.contains("folders above:"));
        assert!(LOCATION.contains("GetDirectoryName($neoreAt)"));
        // The two codes say different things and are never the same number.
        assert_ne!(NOT_ENTERED_EXIT, NOT_STARTED_EXIT);
        assert!(text.find("Import-Module").unwrap() < text.find("Set-Location").unwrap());
        assert!(text.find("Set-Location").unwrap() < text.find("OpenExisting").unwrap());
        assert!(text.find("OpenExisting").unwrap() < text.find("Get-Date").unwrap());
        assert!(text.contains("\nGet-Date # a comment with no newline\n$neoreOk = $?\n"));
        assert!(text.ends_with("else { exit 1 }\n"));
        // What the model wrote is in the script untouched: no quoting layer.
        assert!(script("echo 'a b' \"c\" `d $e").contains("\necho 'a b' \"c\" `d $e\n"));
    }

    /// What the wrapper may do before the command, in the order it does it: .NET only until the four core modules are in
    /// by the full path of their manifests (Windows PowerShell 5.1 analyses every module folder at the first cmdlet it has to
    /// look up), and the start signal after them, so the command's timeout does not include the preload.
    #[test]
    fn the_wrapper_calls_no_cmdlet_before_it_has_loaded_the_core_modules_by_path() {
        let text = script("Write-Output ok");
        let load = text.find("Import-Module").unwrap();

        // Everything before the first `Import-Module` is variables, .NET and language keywords.
        for cmdlet in [
            "New-Object",
            "Get-",
            "Set-",
            "Write-",
            "Out-",
            "Select-",
            "ForEach-Object",
            "Where-Object",
        ] {
            assert!(
                !text[..load].contains(cmdlet),
                "{cmdlet} comes before the modules are loaded"
            );
        }

        // By path under `$PSHOME`, for each of the four, and never by name.
        for module in ["Utility", "Management", "Security", "Diagnostics"] {
            assert!(
                PRELOAD.contains(&format!("Microsoft.PowerShell.{module}'")),
                "{module}"
            );
        }

        assert!(PRELOAD.contains("$PSHOME") && PRELOAD.contains(".psd1"));
        assert!(PRELOAD.contains("-DisableNameChecking"));
        // Only the 5.1 host needs it.
        assert!(PRELOAD.starts_with("if ($PSVersionTable.PSVersion.Major -lt 6)"));
        // Order: encoding, preload, signal, command.
        assert!(text.find("UTF8Encoding").unwrap() < load);
        assert!(load < text.find("OpenExisting").unwrap());
        assert!(text.find("OpenExisting").unwrap() < text.find("Write-Output ok").unwrap());
        // The encoding does not call a cmdlet to make the encoder.
        assert!(ENCODING.contains("[System.Text.UTF8Encoding]::new($false)"));
    }

    #[test]
    fn the_command_is_only_ever_its_encoding_and_no_policy_is_changed_beyond_this_process() {
        let args = arguments("exit 3");

        assert_eq!(args.last().unwrap(), &encode_command(&script("exit 3")));
        // Nothing of the command is in the argument list but its encoding.
        assert!(!args.iter().any(|argument| argument.contains("exit 3")));
        // No machine- or user-wide policy change, and no `-Command` (which folds native exit codes into 0 or 1).
        for forbidden in ["-Command", "-Scope"] {
            assert!(!args
                .iter()
                .any(|argument| argument.eq_ignore_ascii_case(forbidden)));
        }
    }

    /// The exact list both PowerShells are started with. Windows PowerShell 5.1 takes `-InputFormat` and `-OutputFormat` of
    /// `Text` or `XML` only; a value it does not know (`None` was tried) makes it print its usage and run nothing.
    #[test]
    fn the_argument_list_is_pinned_and_holds_only_values_both_shells_accept() {
        let args = arguments("exit 3");

        assert_eq!(
            args[..args.len() - 1],
            [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-InputFormat",
                "Text",
                "-OutputFormat",
                "Text",
                "-EncodedCommand",
            ]
        );

        for (flag, allowed) in [
            ("-InputFormat", ["Text", "XML"]),
            ("-OutputFormat", ["Text", "XML"]),
        ] {
            let at = args.iter().position(|argument| argument == flag).unwrap();

            assert!(
                allowed.contains(&args[at + 1].as_str()),
                "{flag} {}",
                args[at + 1]
            );
        }

        // The command is the last argument and is base64 (no space, no quote): nothing of it is ever quoted.
        let encoded = args.last().unwrap();

        assert!(encoded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=')));
    }

    #[test]
    fn a_clixml_envelope_is_replaced_by_its_error_text() {
        let wrapped = "#< CLIXML\r\n<Objs Version=\"1.1.0.1\" xmlns=\"http://schemas.microsoft.com/powershell/2004/04\"><S S=\"Error\">Write-Error 'boom'_x000D__x000A_</S><S S=\"Error\"> : boom &lt;here&gt; &amp; _x005F_x_x000D__x000A_</S><Obj S=\"progress\" RefId=\"0\"><TN RefId=\"0\"><T>System.Management.Automation.PSCustomObject</T></TN><MS><I64 N=\"SourceId\">1</I64></MS></Obj></Objs>";

        assert_eq!(
            strip_clixml(wrapped),
            "Write-Error 'boom'\r\n : boom <here> & _x\r\n"
        );
        // Text before an envelope stays, and several envelopes are each replaced.
        assert_eq!(
            strip_clixml("out\n#< CLIXML\n<Objs><S S=\"Error\">e1_x000A_</S></Objs>mid\n#< CLIXML\r\n<Objs><S S=\"Error\">e2</S></Objs>end"),
            "out\ne1\nmid\ne2end"
        );
        // A pair of UTF-16 units is one character, and an escape that is not one is left as written.
        assert_eq!(
            strip_clixml("#< CLIXML\n<Objs><S S=\"Error\">_xD83D__xDE00_ _xZZZZ_ é</S></Objs>"),
            "😀 _xZZZZ_ é"
        );
    }

    /// Output that only mentions the marker is output, and nothing in it is lost.
    #[test]
    fn output_that_mentions_the_clixml_marker_is_left_exactly_as_it_is() {
        for text in [
            // A source file printed by the command (the reviewed case).
            "line 1\nsrc says: const MARK: &str = \"#< CLIXML\";\nline 3\nline 4\nexit ok\n",
            // The marker not at the start of a line.
            "x #< CLIXML\n<Objs><S S=\"Error\">e</S></Objs>\nrest\n",
            // At the start of a line but not followed by an envelope.
            "#< CLIXML\nplain text\nmore\n",
            "#< CLIXML <Objs><S S=\"Error\">e</S></Objs>\n",
            // An envelope that was never closed.
            "#< CLIXML\n<Objs><S S=\"Error\">cut</S>\nand what came after\n",
            // Elements outside an envelope.
            "plain <S S=\"Error\">text</S>",
            "",
        ] {
            assert_eq!(strip_clixml(text), text, "{text:?}");
        }
    }

    /// A line of standard output that landed inside an envelope (the two streams are one buffer) is kept, in its place.
    #[test]
    fn standard_output_between_the_objects_of_an_envelope_is_kept() {
        let mixed = "before\n#< CLIXML\r\n<Objs Version=\"1.1.0.1\"><S S=\"Error\">first_x000D__x000A_</S>a line of output\n<S S=\"Error\">second</S><Obj S=\"progress\" RefId=\"0\"><MS><Obj RefId=\"1\"></Obj></MS></Obj></Objs>\nafter\n";

        assert_eq!(
            strip_clixml(mixed),
            "before\nfirst\r\na line of output\nsecond\nafter\n"
        );
    }

    #[test]
    fn the_exit_code_of_a_shell_that_would_not_run_the_command_is_one_number_everywhere() {
        let code = NOT_STARTED_EXIT.to_string();

        // The script says it twice (the language mode, the signal), where it cannot name a Rust constant.
        assert!(ENCODING.contains(&format!("exit {code}")));
        assert!(SIGNAL.contains(&format!("exit {code}")));
        // And it is a number a command would not pick by accident.
        const { assert!(NOT_STARTED_EXIT > 255) };
    }

    #[test]
    fn a_shell_that_cannot_signal_its_start_does_not_get_to_run_the_command() {
        // The signal is made only when the host made an event and told the shell its name; with no name the command runs.
        assert!(SIGNAL.contains("if ($env:NEORE_SHELL_STARTED)"));
        // A failure to open or set the event ends the script before the command; it is not swallowed.
        assert!(SIGNAL.contains("catch { exit 20051 }"));
        // And a session that is not full language, where the .NET calls above are blocked, ends it first of all.
        assert!(script("x").starts_with("if ($ExecutionContext.SessionState.LanguageMode"));
    }

    #[test]
    fn the_classic_powershell_is_told_by_its_file_name() {
        use std::path::Path;

        assert!(is_classic(Path::new(
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
        )));
        assert!(is_classic(Path::new("POWERSHELL.EXE")));
        assert!(!is_classic(Path::new(
            r"C:\Program Files\PowerShell\7\pwsh.exe"
        )));
        assert!(!is_classic(Path::new("pwsh")));
    }

    #[test]
    fn the_module_path_is_the_systems_two_folders_that_exist_and_nothing_else() {
        let both = |_: &str| true;

        assert_eq!(
            system_module_path(Some(r"C:\Program Files"), Some(r"C:\Windows"), both).as_deref(),
            Some(
                r"C:\Program Files\WindowsPowerShell\Modules;C:\Windows\System32\WindowsPowerShell\v1.0\Modules"
            )
        );
        // A trailing separator is not doubled.
        assert_eq!(
            system_module_path(Some("D:\\Programs\\"), Some("D:\\Win\\"), both).as_deref(),
            Some(
                r"D:\Programs\WindowsPowerShell\Modules;D:\Win\System32\WindowsPowerShell\v1.0\Modules"
            )
        );
        // Only what exists; nothing when neither does or when the variables are not there.
        assert_eq!(
            system_module_path(Some(r"C:\Program Files"), Some(r"C:\Windows"), |folder| {
                folder.contains("System32")
            })
            .as_deref(),
            Some(r"C:\Windows\System32\WindowsPowerShell\v1.0\Modules")
        );
        assert_eq!(system_module_path(Some("C:"), Some("C:"), |_| false), None);
        assert_eq!(system_module_path(None, None, both), None);
        // No folder of the person's or a third party's can be in it.
        let value =
            system_module_path(Some(r"C:\Program Files"), Some(r"C:\Windows"), both).unwrap();

        assert!(value
            .split(';')
            .all(|folder| folder.contains("WindowsPowerShell")));
        assert!(!value.contains("Documents") && !value.contains("Users"));
    }

    #[test]
    fn the_description_says_the_dialect_and_its_quoting() {
        for word in [
            "PowerShell",
            "single quotes",
            "backtick",
            "&&",
            "$env:",
            "cmd.exe",
        ] {
            assert!(DESCRIPTION.contains(word), "{word}");
        }

        assert!(!DESCRIPTION.contains("bash"));
    }

    /// Measured on Windows 10 and 11 (`docs/agents/windows-confinement-measurements.md`): in the container every `git` call exits 128,
    /// so the description must not promise an identity or a global configuration there.
    #[test]
    fn the_description_says_git_does_not_run_in_the_sandbox() {
        assert!(DESCRIPTION.contains("git does not run"));
        assert!(DESCRIPTION.contains("could not open '/dev/null'"));
        assert!(!DESCRIPTION.contains("user.email"));
    }

    #[test]
    fn the_reason_a_shell_could_not_enter_its_folder_is_quoted_from_its_own_line() {
        let written = "noise\r\nneore: could not enter the working folder (Set-Location, C:\\w, folder visible: False, parent visible: True): Cannot find path\r\n";

        assert_eq!(
            entering_failure(written),
            " (Set-Location, C:\\w, folder visible: False, parent visible: True): Cannot find path"
        );
        assert_eq!(entering_failure("nothing of the kind"), "");
        assert_eq!(entering_failure(""), "");
    }

    #[test]
    fn the_two_ways_a_shell_does_not_run_the_command_are_told_apart_and_every_other_exit_is_not_one(
    ) {
        let signal = why_not_run(Some(NOT_STARTED_EXIT), "").unwrap();
        assert!(matches!(signal, NotRun::Signal(_)));
        let signal = signal.text().to_owned();
        let folder = why_not_run(
            Some(NOT_ENTERED_EXIT),
            "neore: could not enter the working folder (Set-Location, C:\\w): x",
        )
        .unwrap();

        assert!(matches!(folder, NotRun::Folder(_)));

        let folder = folder.text().to_owned();

        assert!(
            signal.contains("could not signal its start") && !signal.contains("working folder")
        );
        assert!(
            folder.contains("could not enter the working folder")
                && folder.contains("(Set-Location, C:\\w): x")
        );
        assert!(!folder.contains("signal"));

        for exit in [Some(0), Some(1), Some(-1), None, Some(20050), Some(20053)] {
            assert_eq!(why_not_run(exit, ""), None, "{exit:?}");
        }
    }
}
