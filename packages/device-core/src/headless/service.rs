//! `neore-host service install | uninstall | status`: keeps `neore-host run` going through the machine's own service
//! manager. A systemd USER unit on Linux, a launchd agent of the user on macOS: never system-wide, never as root on a
//! person's behalf. Installing writes the file and starts nothing; `--now` enables and starts it.
//!
//! The commands and the home folder are parameters ([`Runner`], [`Units`]), so both formats and every step are tested
//! on any machine without a service manager.

use std::fmt::Write as _;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::vault::{read_trusted, replace_file};
use crate::protect::is_below;

const SYSTEMD_UNIT: &str = "neore-host.service";
const LAUNCHD_LABEL: &str = "dev.neore.host";

/// In every file this writes, and looked for before one is replaced or removed.
const MARKER: &str = "Written by `neore-host service install`";

/// The service's own log on macOS, where launchd keeps none (systemd has the journal).
pub const LOG_FILE: &str = "service.log";
pub const STARTS_FILE: &str = "starts.json";

/// Between a stop and a kill: the grace and the reports of `work.rs`, and one request in flight.
const STOP_SECONDS: u32 = 60;

/// At most this many starts in this time; systemd counts them itself, launchd does not ([`too_many_starts`]).
const START_LIMIT: usize = 5;
const START_WINDOW: Duration = Duration::from_secs(10 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Manager {
    Launchd,
    Systemd,
}

impl Manager {
    /// This system's, or `None` where the service is not available.
    pub fn current() -> Option<Manager> {
        if cfg!(target_os = "macos") {
            Some(Manager::Launchd)
        } else if cfg!(target_os = "linux") {
            Some(Manager::Systemd)
        } else {
            None
        }
    }

    fn folder(self, home: &Path) -> PathBuf {
        match self {
            Manager::Launchd => home.join("Library").join("LaunchAgents"),
            Manager::Systemd => home.join(".config").join("systemd").join("user"),
        }
    }

    pub fn file(self, home: &Path) -> PathBuf {
        self.folder(home).join(match self {
            Manager::Launchd => format!("{LAUNCHD_LABEL}.plist"),
            Manager::Systemd => SYSTEMD_UNIT.to_owned(),
        })
    }
}

/// Where this system looks for a user's services, which no call may write to.
pub fn unit_folders(home: &Path) -> Vec<PathBuf> {
    Manager::current()
        .map(|manager| manager.folder(home))
        .into_iter()
        .collect()
}

/// What a command answered.
pub struct Ran {
    pub ok: bool,
    /// Both streams: `launchctl` and `systemctl` do not agree on where they say what went wrong.
    pub text: String,
}

/// Runs the service manager's own command.
pub trait Runner {
    fn run(&self, program: &str, args: &[&str]) -> io::Result<Ran>;
    /// Between two looks at a service that is stopping.
    fn pause(&self);
}

pub struct OsRunner;

impl Runner for OsRunner {
    fn run(&self, program: &str, args: &[&str]) -> io::Result<Ran> {
        let output = std::process::Command::new(program)
            .args(args)
            .stdin(std::process::Stdio::null())
            .output()?;
        let mut text = String::from_utf8_lossy(&output.stdout).into_owned();

        text.push_str(&String::from_utf8_lossy(&output.stderr));

        Ok(Ran {
            ok: output.status.success(),
            text,
        })
    }

    fn pause(&self) {
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// How many [`Runner::pause`]s a stop may take: [`STOP_SECONDS`] and a little.
const STOP_LOOKS: u32 = STOP_SECONDS * 2 + 10;

/// The service of one user.
pub struct Units<'a> {
    pub home: &'a Path,
    pub manager: Manager,
    /// The pairing folder the service serves.
    pub pairing: &'a Path,
    pub runner: &'a dyn Runner,
    pub uid: u32,
}

/// Whether something holds, or why that could not be found out.
type Known = Result<bool, String>;

#[derive(Debug, PartialEq, Eq)]
pub struct Status {
    pub enabled: Known,
    pub file: PathBuf,
    pub installed: Installed,
    pub running: Known,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Installed {
    No,
    Yes,
    /// Written by this command for another program path or pairing folder, or by another version.
    Outdated,
    /// A file of that name that this command did not write.
    Foreign,
}

/// A path as text for a unit file: systemd and property lists have no place for the bytes this refuses.
fn plain(path: &Path) -> Result<&str, String> {
    path.to_str()
        .filter(|text| !text.chars().any(char::is_control))
        .ok_or_else(|| {
            format!(
                "{} cannot be written into a service file; move it to a path without control characters",
                path.display()
            )
        })
}

/// A value inside double quotes in a systemd unit: the quotes' own escapes, and `%`, which starts a specifier.
fn systemd_quoted(text: &str) -> String {
    let mut quoted = String::from("\"");

    for character in text.chars() {
        match character {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '%' => quoted.push_str("%%"),
            _ => quoted.push(character),
        }
    }

    quoted.push('"');
    quoted
}

/// The systemd unit. In `ExecStart` a `$` is left as it is: systemd puts no variable into the program's path, only into
/// its arguments, and there are none of ours with one.
fn systemd_unit(binary: &str, pairing: &str) -> String {
    format!(
        "# {MARKER}; `neore-host service uninstall` removes it.
[Unit]
Description=Neore host
StartLimitIntervalSec={window}
StartLimitBurst={START_LIMIT}

[Service]
Type=exec
ExecStart={binary} run --service
Environment={pairing}
Restart=on-failure
RestartSec=10
KillMode=mixed
TimeoutStopSec={STOP_SECONDS}
UMask=0077

[Install]
WantedBy=default.target
",
        window = START_WINDOW.as_secs(),
        binary = systemd_quoted(binary),
        pairing = systemd_quoted(&format!("NEORE_HOST_DIR={pairing}")),
    )
}

fn xml_text(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());

    for character in text.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            _ => escaped.push(character),
        }
    }

    escaped
}

/// The launchd agent. `Disabled` keeps launchd from loading it at the next login only because the file is there;
/// `launchctl enable` (`--now`) overrides it.
fn launchd_plist(binary: &str, pairing: &str, log: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- {MARKER}; `neore-host service uninstall` removes it. -->
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{LAUNCHD_LABEL}</string>
    <key>Disabled</key>
    <true/>
    <key>ProgramArguments</key>
    <array>
        <string>{binary}</string>
        <string>run</string>
        <string>--service</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>NEORE_HOST_DIR</key>
        <string>{pairing}</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ExitTimeOut</key>
    <integer>{STOP_SECONDS}</integer>
    <key>Umask</key>
    <integer>63</integer>
    <key>StandardErrorPath</key>
    <string>{log}</string>
</dict>
</plist>
"#,
        binary = xml_text(binary),
        pairing = xml_text(pairing),
        log = xml_text(log),
    )
}

/// Why the owner and mode of the program, or of a folder it lies in, let somebody else put another program in its place:
/// `None` when they do not. `me` is the user the service runs as.
#[cfg(unix)]
fn replaceable(owner: u32, mode: u32, me: u32) -> Option<&'static str> {
    if owner != 0 && owner != me {
        Some("belongs to another user, who could replace the program; move neore-host to a folder of your own, such as ~/.local/bin")
    } else if mode & 0o022 != 0 {
        Some("can be written by others than its owner, who could replace the program; move neore-host elsewhere or run chmod go-w on it")
    } else {
        None
    }
}

/// The program a service may start: a file nobody but the user and root could replace. A service outlives the folder it
/// was started from, so one in a temporary folder would vanish, or be put there by somebody else.
pub fn check_binary(binary: &Path, temporary: &[PathBuf]) -> Result<PathBuf, String> {
    let binary = std::fs::canonicalize(binary)
        .map_err(|error| format!("{} could not be read: {error}", binary.display()))?;

    if temporary
        .iter()
        .filter_map(|folder| std::fs::canonicalize(folder).ok())
        .any(|folder| is_below(&binary, &folder))
    {
        return Err(format!(
            "{} is in a temporary folder; move neore-host to a lasting place, such as ~/.local/bin, and run the command from there",
            binary.display()
        ));
    }

    #[cfg(unix)]
    for place in binary.ancestors() {
        use std::os::unix::fs::MetadataExt;

        let metadata = std::fs::metadata(place)
            .map_err(|error| format!("{} could not be read: {error}", place.display()))?;
        // SAFETY: `geteuid` takes no arguments and cannot fail.
        let me = unsafe { libc::geteuid() };

        if let Some(reason) = replaceable(metadata.uid(), metadata.mode(), me) {
            return Err(format!("{} {reason}", place.display()));
        }
    }

    Ok(binary)
}

/// The folders whose content does not last.
pub fn temporary_folders() -> Vec<PathBuf> {
    [
        "/tmp",
        "/var/tmp",
        "/dev/shm",
        "/run",
        "/private/var/folders",
    ]
    .iter()
    .map(PathBuf::from)
    .chain([std::env::temp_dir()])
    .collect()
}

impl Units<'_> {
    pub fn file(&self) -> PathBuf {
        self.manager.file(self.home)
    }

    fn log(&self) -> PathBuf {
        self.pairing.join(LOG_FILE)
    }

    fn text(&self, binary: &Path) -> Result<String, String> {
        let (binary, pairing) = (plain(binary)?, plain(self.pairing)?);

        Ok(match self.manager {
            Manager::Launchd => launchd_plist(binary, pairing, plain(&self.log())?),
            Manager::Systemd => systemd_unit(binary, pairing),
        })
    }

    fn installed(&self, binary: &Path) -> Result<Installed, String> {
        let Some((text, _)) = read_trusted(&self.file())? else {
            return Ok(Installed::No);
        };

        Ok(if !text.contains(MARKER) {
            Installed::Foreign
        } else if self.text(binary).is_ok_and(|current| current == *text) {
            Installed::Yes
        } else {
            Installed::Outdated
        })
    }

    /// A step that has to work; its first line of complaint is the reason.
    fn step(&self, program: &str, args: &[&str]) -> Result<Ran, String> {
        let ran = self
            .runner
            .run(program, args)
            .map_err(|error| format!("{program} could not be run: {error}"))?;

        if ran.ok {
            return Ok(ran);
        }

        let reason: String = ran
            .text
            .lines()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("it gave no reason")
            .chars()
            .filter(|character| !character.is_control())
            .take(300)
            .collect();

        Err(format!("`{program} {}` failed: {reason}", args.join(" ")))
    }

    fn systemctl(&self, args: &[&str]) -> Result<Ran, String> {
        let mut all = vec!["--user"];

        all.extend(args);
        self.step("systemctl", &all)
    }

    fn domain(&self) -> String {
        format!("gui/{}", self.uid)
    }

    fn target(&self) -> String {
        format!("{}/{LAUNCHD_LABEL}", self.domain())
    }

    /// What launchd says about the loaded agent, or `None` when it is not loaded.
    fn loaded(&self) -> Result<Option<String>, String> {
        self.runner
            .run("launchctl", &["print", &self.target()])
            .map(|ran| ran.ok.then_some(ran.text))
            .map_err(|error| format!("launchctl could not be run: {error}"))
    }

    /// Takes the agent out of launchd and waits until it has ended. What `bootout` answers is not trusted either way:
    /// it says "in progress" for a job that is still finishing its work.
    fn unload(&self) -> Result<(), String> {
        if self.loaded()?.is_none() {
            return Ok(());
        }

        let asked = self.step("launchctl", &["bootout", &self.target()]);

        for _ in 0..STOP_LOOKS {
            if self.loaded()?.is_none() {
                return Ok(());
            }

            self.runner.pause();
        }

        Err(asked
            .err()
            .unwrap_or_else(|| "the running service did not end".to_owned()))
    }

    /// Writes the service file for `binary` (checked by [`check_binary`]) and, with `now`, enables and (re)starts it.
    /// The caller has made sure the machine is paired.
    pub fn install(&self, binary: &Path, now: bool) -> Result<(), String> {
        let file = self.file();

        if self.installed(binary)? == Installed::Foreign {
            return Err(format!(
                "{} exists and was not written by this command; it was left as it is",
                file.display()
            ));
        }

        let text = self.text(binary)?;

        std::fs::create_dir_all(self.manager.folder(self.home))
            .map_err(|error| format!("{} could not be made: {error}", file.display()))?;
        replace_file(&file, text.as_bytes())
            .map_err(|error| format!("{} could not be written: {error}", file.display()))?;

        match self.manager {
            Manager::Systemd => {
                // Without `--now` nothing has to be running yet: the manager reads the file when it starts.
                let read = self.systemctl(&["daemon-reload"]);

                if !now {
                    return Ok(());
                }

                read?;
                // A unit that ran into the start limit stays failed until this; one that did not has nothing to reset.
                let _ = self.systemctl(&["reset-failed", SYSTEMD_UNIT]);
                self.systemctl(&["enable", SYSTEMD_UNIT])?;
                self.systemctl(&["restart", SYSTEMD_UNIT])?;
            }
            Manager::Launchd => {
                if !now {
                    return Ok(());
                }

                self.unload()?;
                clear_starts(self.pairing);
                self.step("launchctl", &["enable", &self.target()])?;
                self.step("launchctl", &["bootstrap", &self.domain(), plain(&file)?])?;
            }
        }

        Ok(())
    }

    /// Stops the service, takes it out of the manager and removes its file. `false` when there was none. A service that
    /// cannot be stopped keeps its file, so the command can be repeated.
    pub fn uninstall(&self) -> Result<bool, String> {
        let file = self.file();
        let Some((text, _)) = read_trusted(&file)? else {
            return Ok(false);
        };

        if !text.contains(MARKER) {
            return Err(format!(
                "{} was not written by this command; it was left as it is",
                file.display()
            ));
        }

        match self.manager {
            Manager::Systemd => {
                self.systemctl(&["disable", "--now", SYSTEMD_UNIT])?;
            }
            Manager::Launchd => {
                self.unload()?;
                // `enable` outlives the file, and a later install without `--now` must not find it on.
                self.step("launchctl", &["disable", &self.target()])?;
            }
        }

        std::fs::remove_file(&file)
            .map_err(|error| format!("{} could not be removed: {error}", file.display()))?;

        match self.manager {
            Manager::Systemd => {
                self.systemctl(&["daemon-reload"])?;
                let _ = self.systemctl(&["reset-failed", SYSTEMD_UNIT]);
            }
            Manager::Launchd => {
                clear_starts(self.pairing);
                let _ = std::fs::remove_file(self.log());
            }
        }

        Ok(true)
    }

    pub fn status(&self, binary: &Path) -> Result<Status, String> {
        let installed = self.installed(binary)?;
        let ours = matches!(installed, Installed::Yes | Installed::Outdated);
        let (enabled, running) = match self.manager {
            _ if !ours => (Ok(false), Ok(false)),
            // Both answer with a word, and with a failure for every word but one.
            Manager::Systemd => (
                self.says("is-enabled", &["enabled"], &["disabled", "linked"]),
                self.says(
                    "is-active",
                    &["active", "reloading"],
                    &["inactive", "failed", "activating", "deactivating"],
                ),
            ),
            Manager::Launchd => (
                self.runner
                    .run("launchctl", &["print-disabled", &self.domain()])
                    .map_err(|error| format!("launchctl could not be run: {error}"))
                    .and_then(|ran| {
                        if ran.ok {
                            Ok(launchd_enabled(&ran.text))
                        } else {
                            Err("launchd has no login session for you".into())
                        }
                    }),
                self.loaded().map(|loaded| {
                    loaded.is_some_and(|text| {
                        text.lines().any(|line| line.trim() == "state = running")
                    })
                }),
            ),
        };

        Ok(Status {
            enabled,
            file: self.file(),
            installed,
            running,
        })
    }

    fn says(&self, question: &str, yes: &[&str], no: &[&str]) -> Known {
        let ran = self
            .runner
            .run("systemctl", &["--user", question, SYSTEMD_UNIT])
            .map_err(|error| format!("systemctl could not be run: {error}"))?;
        let word = ran.text.lines().next().unwrap_or_default().trim();

        if yes.contains(&word) {
            Ok(true)
        } else if no.contains(&word) {
            Ok(false)
        } else {
            Err("systemd's user manager did not answer".into())
        }
    }
}

/// Whether launchd's own record switches the agent on. It is only there once `enable` or `disable` ran; without one the
/// file's `Disabled` key holds.
fn launchd_enabled(print_disabled: &str) -> bool {
    print_disabled
        .lines()
        .filter_map(|line| line.split_once("=>"))
        .find(|(name, _)| name.trim().trim_matches('"') == LAUNCHD_LABEL)
        // Older systems print whether it is disabled (`false`), newer ones the word.
        .is_some_and(|(_, state)| matches!(state.trim(), "enabled" | "false"))
}

impl Status {
    /// The lines `service status` prints. `pairing` is the machine's own, already in words.
    pub fn describe(&self, pairing: &str) -> String {
        let yes_no = |known: &Known| match known {
            Ok(true) => "yes".to_owned(),
            Ok(false) => "no".to_owned(),
            Err(reason) => format!("unknown ({reason})"),
        };
        let file = self.file.display();
        let mut text = String::new();
        let _ = writeln!(
            text,
            "Installed: {}",
            match self.installed {
                Installed::No => "no".to_owned(),
                Installed::Yes => format!("yes ({file})"),
                Installed::Outdated => format!(
                    "yes, for another program path, pairing folder or version ({file}); run `neore-host service install` again"
                ),
                Installed::Foreign => format!("no; {file} is not from this command"),
            }
        );
        let _ = writeln!(text, "Enabled:   {}", yes_no(&self.enabled));
        let _ = writeln!(text, "Running:   {}", yes_no(&self.running));
        let _ = write!(text, "Pairing:   {pairing}");

        text
    }
}

/// Notes a start under a service manager that restarts without a limit, and says whether there were too many lately. A
/// history that cannot be read or written counts as empty: a limit must not keep a healthy service from starting.
pub fn too_many_starts(dir: &Path, now: u64) -> bool {
    let file = dir.join(STARTS_FILE);
    let mut starts: Vec<u64> = read_trusted(&file)
        .ok()
        .flatten()
        .and_then(|(text, _)| serde_json::from_str(&text).ok())
        .unwrap_or_default();

    starts.retain(|start| now.saturating_sub(*start) < START_WINDOW.as_millis() as u64);

    if starts.len() >= START_LIMIT {
        return true;
    }

    starts.push(now);
    let _ = replace_file(&file, serde_json::json!(starts).to_string().as_bytes());

    false
}

/// After an ending that was asked for: the next start is not one of a series.
pub fn clear_starts(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(STARTS_FILE));
}

/// Empties the log once it is over 1 MiB, when standard error is that file (launchd opens it for appending).
#[cfg(unix)]
pub fn trim_log() {
    use std::os::fd::AsFd;

    let Ok(log) = io::stderr().as_fd().try_clone_to_owned() else {
        return;
    };
    let log = std::fs::File::from(log);

    if log
        .metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() > 1024 * 1024)
    {
        let _ = log.set_len(0);
    }
}

#[cfg(test)]
#[path = "service_tests.rs"]
mod tests;
