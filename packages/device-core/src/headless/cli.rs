//! The `neore-host pair | run | allow | disallow | rules | service | unpair` commands: argument handling around
//! [`pair`](super::pair), [`work`](super::work), [`rules`](super::rules), [`service`](super::service) and
//! [`vault`](super::vault). Nothing here opens a listener.

use std::io;
use std::path::Path;
use std::process::ExitCode;

use super::client::{Client, MAX_ANSWER_BYTES};
use super::http::{validate_backend, UreqHttp};
use super::pair::{self, Identity, SystemTimer};
use super::rules::{self, Change, Rules, RULES_FILE};
use super::serve::{RunLock, Service};
use super::service::{self, Manager, OsRunner, Units};
use super::vault::{default_dir, temporary_of, OsKeychain, Storage, Vault, NOT_PAIRED};
use super::work::{Ending, Machine, Stop};
use crate::actions::now_ms;
use crate::sandbox;

/// A host name reduced as the backend reduces it (`cleanHostname` in `backend/lunora/auth/cli-device-auth.ts`):
/// letters, digits, `_`, `.` and `-` only, at most 64 characters, `unknown-host` when nothing is left.
fn stored_name(raw: &str) -> String {
    let name: String = raw
        .chars()
        .filter(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '_' | '.' | '-')
        })
        .take(64)
        .collect();

    if name.is_empty() {
        "unknown-host".into()
    } else {
        name
    }
}

/// The used-nonce history `run` keeps beside the pairing.
const NONCE_FILE: &str = "nonces.json";

/// What `run` exits with when there is no pairing the backend accepts: starting it again changes nothing.
const EXIT_UNPAIRED: u8 = 3;

const COMMANDS: &[&str] = &[
    "pair", "run", "allow", "disallow", "rules", "service", "unpair",
];

pub const USAGE: &str = "usage:
  neore-host pair --backend <https-origin> [--name <machine name>]   show a code to approve in the web app
  neore-host allow [--folder <path>] [--tool <name>] [--network]     let calls use a folder, a tool, the network (nothing is allowed at first)
  neore-host disallow [--folder <path>] [--tool <name>] [--network]  take that back
  neore-host rules [--json]                                          show what is allowed
  neore-host run                                                     go online and run the calls the rules allow, until stopped
  neore-host service install [--now] | uninstall | status            keep `run` going through systemd or launchd
  neore-host unpair [--dry-run | --yes]                              forget the pairing on this machine (asks first; --yes skips the question, --dry-run only shows it)
  neore-host --stdio [--launch <id> [--desktop <tag>]]               the pipe a desktop drives

The backend can also be given as NEORE_BACKEND_URL. Files live in NEORE_HOST_DIR when set.";

/// This machine's name as the system reports it. Never an error: a pairing can use a typed name.
fn machine_name() -> String {
    #[cfg(unix)]
    {
        let mut buffer = [0u8; 256];

        // SAFETY: the buffer is writable for its whole length, and `gethostname` NUL-terminates within it.
        let status = unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) };

        if status == 0 {
            let end = buffer
                .iter()
                .position(|byte| *byte == 0)
                .unwrap_or(buffer.len());

            if let Ok(name) = std::str::from_utf8(&buffer[..end]) {
                if !name.is_empty() {
                    return name.to_owned();
                }
            }
        }
    }

    std::env::var("COMPUTERNAME")
        .ok()
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "unknown-host".into())
}

fn flag(args: &mut impl Iterator<Item = String>, name: &str, into: &mut Option<String>) -> bool {
    match args.next() {
        Some(value) if !value.starts_with("--") && into.is_none() => {
            *into = Some(value);

            true
        }
        _ => {
            eprintln!("neore-host: {name} needs a value, once");

            false
        }
    }
}

/// Runs a headless command; `command` is the first argument.
pub fn main(command: &str, args: impl Iterator<Item = String>) -> ExitCode {
    let mut args = args.collect::<Vec<_>>().into_iter();

    // The build's version is not an error either: `neore-host --version`, or after a command.
    if asks_for_version(command, args.as_slice()) {
        println!("neore-host {}", env!("CARGO_PKG_VERSION"));

        return ExitCode::SUCCESS;
    }

    // Asking for help is not an error, and it must not do the command's work.
    if matches!(command, "--help" | "-h" | "help") {
        println!("{USAGE}");

        return ExitCode::SUCCESS;
    }

    if COMMANDS.contains(&command) && asks_for_help(args.as_slice()) {
        println!("{}", help_for(command));

        return ExitCode::SUCCESS;
    }

    let dir = match default_dir() {
        Ok(dir) => dir,
        Err(reason) => {
            eprintln!("neore-host: {reason}");

            return ExitCode::FAILURE;
        }
    };
    let keychain = OsKeychain;
    let vault = Vault::new(dir, &keychain);

    match command {
        "pair" => {
            let mut backend = None;
            let mut name = None;

            while let Some(argument) = args.next() {
                let ok = match argument.as_str() {
                    "--backend" => flag(&mut args, "--backend", &mut backend),
                    "--name" => flag(&mut args, "--name", &mut name),
                    _ => false,
                };

                if !ok {
                    eprintln!("{USAGE}");

                    return ExitCode::from(2);
                }
            }

            let Some(backend) = backend.or_else(|| std::env::var("NEORE_BACKEND_URL").ok()) else {
                eprintln!("neore-host: pair needs --backend or NEORE_BACKEND_URL\n{USAGE}");

                return ExitCode::from(2);
            };

            // Held until the pairing is stored: two `pair` commands could both find the vault empty, both be approved,
            // and the later record would replace the first, leaving a registered device nothing here points to.
            let _lock = match RunLock::acquire(vault.dir()) {
                Ok(lock) => lock,
                Err(error) => {
                    eprintln!("neore-host: {error}");

                    return ExitCode::FAILURE;
                }
            };

            match vault.load() {
                Ok(Some(loaded)) => {
                    eprintln!(
                        "neore-host: this machine is already paired as \"{}\" (device {}). Run `neore-host unpair` first, and remove the device in the web app.",
                        loaded.record.name, loaded.record.device_id
                    );

                    return ExitCode::FAILURE;
                }
                // What an unpair interrupted between the record and the history left behind belongs to the old pairing,
                // so it goes before a new one starts: the new secret cannot sign the old calls anyway.
                Ok(None) => {
                    if let Err(error) = vault.forget().and_then(|()| forget_belongings(vault.dir()))
                    {
                        eprintln!("neore-host: {error}");

                        return ExitCode::FAILURE;
                    }
                }
                Err(error) => {
                    eprintln!("neore-host: {error}");

                    return ExitCode::FAILURE;
                }
            }

            // Shown to the person as the name to look for on the approval page, so it is the name the backend stores.
            let hostname = stored_name(&name.unwrap_or_else(machine_name));
            let outcome = pair::pair(
                &UreqHttp::new(),
                &SystemTimer,
                &vault,
                &backend,
                &Identity {
                    hostname: &hostname,
                    platform: pair::this_platform(),
                },
                &mut io::stdout(),
            );

            match outcome {
                Ok(paired) => {
                    let owner = if paired.account.is_empty() {
                        String::new()
                    } else {
                        format!(" to {}", paired.account)
                    };

                    println!(
                        "Paired{owner} as \"{}\" (device {}). The device secret is kept in {}.",
                        paired.name,
                        paired.device_id,
                        paired.storage.describe()
                    );
                    println!(
                        "If that is not your account, run `neore-host unpair` and remove the device in the web app."
                    );

                    println!(
                        "Nothing may run here yet. Say what may with `neore-host allow --folder <path> --tool fs_read`, then start `neore-host run`, or `neore-host service install --now` to keep it running."
                    );

                    ExitCode::SUCCESS
                }
                Err(error) => {
                    eprintln!("neore-host: {error}");

                    ExitCode::from(error.exit_code())
                }
            }
        }
        "run" => match args.as_slice() {
            [] => run(&vault, false),
            [one] if one == "--service" => run(&vault, true),
            _ => usage(),
        },
        "allow" | "disallow" => match change_request(args.as_slice()) {
            Some(change) => match rules::change(&vault, command == "allow", change) {
                Ok(rules) => {
                    println!("{}", rules.describe(vault.dir(), &sandbox::support()));

                    ExitCode::SUCCESS
                }
                Err(error) => failure(&error),
            },
            None => usage(),
        },
        "rules" => match args.as_slice() {
            [] => show_rules(&vault, false),
            [one] if one == "--json" => show_rules(&vault, true),
            _ => usage(),
        },
        "service" => service_command(&vault, args.as_slice()),
        "unpair" => match unpair_request(args.as_slice()) {
            UnpairRequest::Usage => {
                eprintln!("{USAGE}");

                ExitCode::from(2)
            }
            UnpairRequest::DryRun => unpair_dry_run(&vault),
            UnpairRequest::Forget { confirmed } => unpair(&vault, confirmed),
        },
        _ => {
            eprintln!("{USAGE}");

            ExitCode::from(2)
        }
    }
}

fn usage() -> ExitCode {
    eprintln!("{USAGE}");

    ExitCode::from(2)
}

fn failure(error: &str) -> ExitCode {
    eprintln!("neore-host: {error}");

    ExitCode::FAILURE
}

/// `neore-host run`. With `as_service` (what the service files pass) an ending that a restart cannot change is a success,
/// so the service manager leaves it at that.
fn run(vault: &Vault<'_>, as_service: bool) -> ExitCode {
    #[cfg(unix)]
    if as_service {
        service::trim_log();

        // A service manager's `PATH` lacks what the person's shell adds, and commands run with this process's.
        if let Some(path) = crate::login_path::login_path() {
            std::env::set_var("PATH", path);
        }
    }

    let unpaired = |reason: &str| {
        eprintln!("neore-host: {reason}");

        if as_service {
            ExitCode::SUCCESS
        } else {
            ExitCode::from(EXIT_UNPAIRED)
        }
    };
    let _lock = match RunLock::acquire(vault.dir()) {
        Ok(lock) => lock,
        Err(error) => return failure(&error),
    };

    // systemd counts the starts itself; launchd would go on for ever.
    if as_service
        && Manager::current() == Some(Manager::Launchd)
        && service::too_many_starts(vault.dir(), now_ms())
    {
        eprintln!("neore-host: started too often in a short time; not trying again. Run `neore-host service install --now` once the cause is gone.");

        return ExitCode::SUCCESS;
    }

    let loaded = match vault.load() {
        Ok(Some(loaded)) => loaded,
        Ok(None) => return unpaired(NOT_PAIRED),
        Err(error) => return failure(&error),
    };
    let backend = match validate_backend(&loaded.record.backend) {
        Ok(backend) => backend,
        Err(error) => return failure(&error),
    };
    let device_id = &loaded.record.device_id;
    let mut judge = match Service::new(
        device_id,
        &loaded.secret,
        &vault.dir().join(NONCE_FILE),
        now_ms(),
    ) {
        Ok(judge) => judge,
        Err(error) => return failure(&error),
    };
    let stop = std::sync::Arc::new(Stop::default());

    #[cfg(unix)]
    {
        let stop = std::sync::Arc::clone(&stop);

        // The first signal lets a running call finish or be reported; a second one ends it all at once.
        if let Err(error) =
            crate::launch::on_signals(&[libc::SIGTERM, libc::SIGINT], move |signal| {
                if !stop.request() {
                    crate::shell::kill_running();
                    std::process::exit(128 + signal);
                }
            })
        {
            return failure(&format!("a stop signal cannot be handled: {error}"));
        }
    }

    let http = UreqHttp::with_max_body(MAX_ANSWER_BYTES);
    let log = |line: &str| eprintln!("neore-host: {line}");
    let ending = Machine {
        client: Client::new(&http, &backend, device_id, &loaded.secret),
        device_id,
        dir: vault.dir(),
        log: &log,
        name: &loaded.record.name,
        secret: &loaded.secret,
        stop: &stop,
    }
    .serve(&mut judge);

    service::clear_starts(vault.dir());

    match ending {
        Ending::Stopped => {
            log("stopped");

            ExitCode::SUCCESS
        }
        Ending::Unpaired => unpaired(
            "the backend no longer accepts this machine; it was probably removed in the web app. Run `neore-host unpair`, then pair again",
        ),
    }
}

/// `--folder <path>` and `--tool <name>`, any number of each, and `--network`; `None` when nothing or something else is named.
fn change_request(args: &[String]) -> Option<Change> {
    let mut change = Change::default();
    let mut args = args.iter();

    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--network" => change.network = true,
            "--folder" => change.folders.push(value_of(&mut args)?),
            "--tool" => change.tools.push(value_of(&mut args)?),
            _ => return None,
        }
    }

    (change != Change::default()).then_some(change)
}

fn value_of<'a>(args: &mut impl Iterator<Item = &'a String>) -> Option<String> {
    args.next()
        .filter(|value| !value.is_empty() && !value.starts_with("--"))
        .cloned()
}

fn show_rules(vault: &Vault<'_>, as_json: bool) -> ExitCode {
    let rules = match vault.record() {
        Ok(Some(record)) => Rules::load(vault.dir(), &record.device_id),
        Ok(None) => Err(NOT_PAIRED.to_owned()),
        Err(error) => Err(error),
    };

    match rules {
        Ok(rules) if as_json => {
            println!("{}", rules.as_json());

            ExitCode::SUCCESS
        }
        Ok(rules) => {
            println!("{}", rules.describe(vault.dir(), &sandbox::support()));

            ExitCode::SUCCESS
        }
        Err(error) => failure(&error),
    }
}

#[cfg(unix)]
fn user_id() -> u32 {
    // SAFETY: `geteuid` takes no arguments and cannot fail.
    unsafe { libc::geteuid() }
}

#[cfg(not(unix))]
fn user_id() -> u32 {
    0
}

fn service_command(vault: &Vault<'_>, args: &[String]) -> ExitCode {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();

    if !matches!(
        words.as_slice(),
        ["install"] | ["install", "--now"] | ["uninstall"] | ["status"]
    ) {
        return usage();
    }

    let Some(manager) = Manager::current() else {
        return failure("the service is not available on this system (it needs systemd on Linux or launchd on macOS). `neore-host run` works in a terminal.");
    };
    let Some(home) = sandbox::home() else {
        return failure("your home folder is unknown, so there is no place for the service file");
    };

    // Under sudo it would be root's service, for a pairing that is not root's.
    if std::env::var_os("SUDO_UID").is_some() {
        return failure(
            "run this as yourself, without sudo: the service is yours, not the system's",
        );
    }

    let units = Units {
        home: &home,
        manager,
        pairing: vault.dir(),
        runner: &OsRunner,
        uid: user_id(),
    };
    let outcome = match words.as_slice() {
        ["status"] => service_status(vault, &units),
        ["uninstall"] => units.uninstall().map(|removed| {
            if removed {
                "The service is stopped and removed. The pairing and the rules are still here (`neore-host unpair` forgets them)."
                    .to_owned()
            } else {
                "The service is not installed. Nothing to remove.".to_owned()
            }
        }),
        words => std::env::current_exe()
            .map_err(|error| format!("this program's own path is unknown: {error}"))
            .and_then(|binary| service::check_binary(&binary, &service::temporary_folders()))
            .and_then(|binary| service_install(vault, &units, &binary, words.contains(&"--now"))),
    };

    match outcome {
        Ok(text) => {
            println!("{text}");

            ExitCode::SUCCESS
        }
        Err(error) => failure(&error),
    }
}

fn service_install(
    vault: &Vault<'_>,
    units: &Units<'_>,
    binary: &Path,
    now: bool,
) -> Result<String, String> {
    let record = vault.record()?.ok_or(NOT_PAIRED)?;

    units.install(binary, now)?;

    let mut text = if now {
        format!(
            "The service is installed ({}), enabled and started. `neore-host service status` shows its state.",
            units.file().display()
        )
    } else {
        format!(
            "The service is installed ({}) but not enabled and not started. Run `neore-host service install --now` to do both.",
            units.file().display()
        )
    };

    match units.manager {
        Manager::Systemd => {
            text.push_str("\nIt runs while you are logged in. To have it run from boot and after you log out, run `loginctl enable-linger` once.\nIts log: journalctl --user -u neore-host");

            if record.storage == Storage::Keychain {
                text.push_str("\nThe device secret is in your keychain, which is only open after you log in: before that the service cannot start.");
            }
        }
        Manager::Launchd => {
            text.push_str(&format!(
                "\nIt runs while you are logged in at this Mac.\nIts log: {}",
                vault.dir().join(service::LOG_FILE).display()
            ));
        }
    }

    Ok(text)
}

fn service_status(vault: &Vault<'_>, units: &Units<'_>) -> Result<String, String> {
    let binary = std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .map_err(|error| format!("this program's own path is unknown: {error}"))?;
    let pairing = match vault.record() {
        Ok(Some(record)) => format!(
            "\"{}\" (device {}) on {}",
            record.name, record.device_id, record.backend
        ),
        Ok(None) => "none; run `neore-host pair`".to_owned(),
        Err(error) => format!("unknown ({error})"),
    };

    Ok(units.status(&binary)?.describe(&pairing))
}

/// Whether the service is still installed, for a command that ends what it serves.
fn service_is_installed() -> bool {
    Manager::current()
        .zip(sandbox::home())
        .is_some_and(|(manager, home)| manager.file(&home).exists())
}

#[derive(Debug, PartialEq, Eq)]
enum UnpairRequest {
    DryRun,
    Forget { confirmed: bool },
    Usage,
}

/// `unpair` takes `--yes` (do not ask) or `--dry-run` (only say what would go), never both and nothing else: a
/// typo must not delete the pairing.
fn unpair_request(args: &[String]) -> UnpairRequest {
    match args {
        [] => UnpairRequest::Forget { confirmed: false },
        [one] if one == "--yes" => UnpairRequest::Forget { confirmed: true },
        [one] if one == "--dry-run" => UnpairRequest::DryRun,
        _ => UnpairRequest::Usage,
    }
}

/// Previews what `unpair --yes` would do, including its refusal while `run` holds the pairing, so a script can use it
/// as a check before the real command.
fn unpair_dry_run(vault: &Vault<'_>) -> ExitCode {
    // The real unpair takes the lock before it looks for a pairing, and `pair` holds it while it waits for approval
    // with nothing saved yet, so the preview checks the lock first too.
    match RunLock::is_held(vault.dir()) {
        Ok(false) => {}
        Ok(true) => {
            eprintln!("neore-host: another neore-host command (pair, run or unpair) is using this pairing, so unpair would be refused; let it finish or stop it first. Nothing was changed.");

            return ExitCode::FAILURE;
        }
        Err(error) => {
            eprintln!("neore-host: {error}");

            return ExitCode::FAILURE;
        }
    }

    match vault.record() {
        Ok(Some(record)) => {
            println!(
                "Would forget \"{}\" (device {}) on {}, and remove its secret from {}. Nothing was changed.",
                record.name,
                record.device_id,
                record.backend,
                record.storage.describe()
            );

            ExitCode::SUCCESS
        }
        Ok(None) => {
            // The real unpair also removes what an interrupted pairing or clean-up left, so the preview names it.
            let leftovers: Vec<String> = std::iter::once(vault.temporary_record())
                .chain(belongings(vault.dir()))
                .filter(|path| path.exists())
                .map(|path| path.display().to_string())
                .collect();

            if leftovers.is_empty() {
                println!("This machine holds no pairing. Nothing to remove.");
            } else {
                println!(
                    "This machine holds no pairing. Would remove what an interrupted pairing or clean-up left: {}. Nothing was changed.",
                    leftovers.join(", ")
                );
            }

            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("neore-host: {error}");

            ExitCode::FAILURE
        }
    }
}

fn hold_unless_running(vault: &Vault<'_>) -> Option<RunLock> {
    match RunLock::acquire(vault.dir()) {
        Ok(lock) => Some(lock),
        Err(error) => {
            eprintln!("neore-host: {error}");

            None
        }
    }
}

/// Erases the local credential only after a yes: `--yes`, or an answer at a terminal. Refused while `run` holds the
/// pairing, whose copy of the secret would go on accepting calls.
fn unpair(vault: &Vault<'_>, confirmed: bool) -> ExitCode {
    let Some(mut lock) = hold_unless_running(vault) else {
        return ExitCode::FAILURE;
    };

    // Nothing paired is already the state `unpair` aims for, so it asks nothing. What an interrupted pairing or an
    // earlier unpair whose clean-up failed left behind (a temporary record, the call history) is removed here.
    let asked_about = match vault.record() {
        Ok(None) => {
            return match vault.forget().and_then(|()| forget_belongings(vault.dir())) {
                Ok(()) => {
                    println!("This machine holds no pairing. Nothing to remove.");

                    ExitCode::SUCCESS
                }
                Err(error) => {
                    eprintln!("neore-host: {error}");

                    ExitCode::FAILURE
                }
            };
        }
        Ok(Some(record)) => record,
        Err(error) => {
            eprintln!("neore-host: {error}");

            return ExitCode::FAILURE;
        }
    };

    if !confirmed {
        // The question may stay open for as long as the person likes, so `run` is not shut out while it does. The lock
        // is taken again for the removal, and only the pairing that was asked about is removed.
        drop(lock);

        if !confirmed_at_terminal(vault) {
            eprintln!("neore-host: nothing was removed. Run `neore-host unpair --yes` to confirm, or `--dry-run` to see what it would remove.");

            return ExitCode::FAILURE;
        }

        let Some(again) = hold_unless_running(vault) else {
            return ExitCode::FAILURE;
        };

        lock = again;

        match vault.record() {
            Ok(Some(record)) if record == asked_about => {}
            Ok(_) => {
                eprintln!("neore-host: the pairing changed while the question was open; nothing was removed");

                return ExitCode::FAILURE;
            }
            Err(error) => {
                eprintln!("neore-host: {error}");

                return ExitCode::FAILURE;
            }
        }
    }

    let outcome = vault.forget().and_then(|()| forget_belongings(vault.dir()));

    drop(lock);

    match outcome {
        Ok(()) => {
            println!("This machine no longer holds a pairing. Remove the device in the web app (Settings, Devices) to end it there.");

            if service_is_installed() {
                println!(
                    "The service is still installed: `neore-host service uninstall` removes it."
                );
            }

            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("neore-host: {error}");

            ExitCode::FAILURE
        }
    }
}

/// What is kept beside the pairing and belongs to it: the used-nonce history, the owner's rules and the service's starts.
fn belongings(dir: &Path) -> Vec<std::path::PathBuf> {
    [NONCE_FILE, RULES_FILE, service::STARTS_FILE]
        .iter()
        .map(|name| dir.join(name))
        .flat_map(|file| [temporary_of(&file), file])
        .collect()
}

/// After the pairing is gone its history protects nothing (the old secret is erased), a damaged one would stop the next
/// pairing's `run` from starting, and what one account's owner allowed is not allowed for the next.
fn forget_belongings(dir: &Path) -> Result<(), String> {
    // The record's removal goes to disk first: a power loss must not keep the old pairing while losing its history,
    // which would let a call it already accepted be accepted again.
    #[cfg(unix)]
    std::fs::File::open(dir)
        .and_then(|folder| folder.sync_all())
        .map_err(|error| {
            format!(
                "the pairing was removed, but {} could not be synced: {error}",
                dir.display()
            )
        })?;

    for path in belongings(dir) {
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!(
                    "the pairing was removed, but {} could not be: {error}. Remove it before pairing again.",
                    path.display()
                ))
            }
        }
    }

    Ok(())
}

fn confirmed_at_terminal(vault: &Vault<'_>) -> bool {
    use std::io::{BufRead, IsTerminal, Write};

    if !io::stdin().is_terminal() {
        return false;
    }

    let what = match vault.record() {
        Ok(Some(record)) => format!("\"{}\" (device {})", record.name, record.device_id),
        _ => "the pairing on this machine".to_owned(),
    };

    eprint!("Forget {what} and erase its secret from this machine? [y/N] ");

    let _ = io::stderr().flush();
    let mut answer = String::new();

    io::stdin().lock().read_line(&mut answer).is_ok()
        && matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes")
}

/// What `neore-host <command> --help` prints: the command, its arguments, what it prints, and a command to copy.
fn help_for(command: &str) -> String {
    match command {
        "pair" => "neore-host pair --backend <https-origin> [--name <machine name>]

Shows a short code and a link, then waits until the signed-in owner approves the code in the web app.
Prints the code, where the device secret will be kept, and on success the device name, id and approving
account. The backend can also be given as NEORE_BACKEND_URL; the name defaults to this machine's host name.
Exit codes: 0 paired; 2 bad command line; 3 denied by the owner; 4 the code expired; 5 the code is not
valid or was already used; 6 the backend refused; 7 the backend could not be reached (worth retrying
with a pause); 8 the machine may be registered without holding its secret (remove it in the web app
first); 1 any other failure.

Example:
  neore-host pair --backend https://neore.ai --name build-box"
            .to_owned(),
        "run" => "neore-host run

Goes online as the paired device, asks the backend every few seconds for calls signed for this machine, runs
those the rules allow and sends back the signed results. Connects out only. Holds the pairing until it is
stopped, so `unpair` is refused meanwhile. Nobody is asked: what `neore-host allow` did not allow is refused,
and so is every call of a chat that has read content from outside. Its log on stderr names no path, input or
output. SIGTERM or Ctrl-C lets a running call finish for ten seconds, then ends and reports it.
Exit codes: 0 stopped; 2 bad command line; 3 not paired, or the backend no longer accepts this machine;
1 any other failure. The service files pass --service, which makes 3 a success so nothing starts it again.

Example:
  neore-host run"
            .to_owned(),
        "allow" => "neore-host allow [--folder <path>]... [--tool <name>]... [--network]

Adds to what calls may do on this machine with nobody at it. Nothing is allowed at first, and unpairing
forgets it all. A folder is shared with everything in it; your home folder itself, and a folder holding this
program, its service or its pairing, is refused. A folder that is replaced later, by a link or by another
folder of that name, is no longer used until you allow it again. Tools: fs_list, fs_read, fs_write, shell_run.

Shell commands always run in the sandbox, and are refused where there is none. They write only the shared
folders and a temporary folder of their own. They read those, the system's own files and the toolchains in
your home folder; the rest of your home folder is hidden, and on macOS files outside it that your user may
read are not. They cannot ask a local service (systemd, launchd, Docker, the keychain) to act for them. Without
--network they have no network; with it they have all of it, this machine's own ports included.
A running service follows the new rules from the next call on.

Example:
  neore-host allow --folder ~/projects/site --tool fs_list --tool fs_read"
            .to_owned(),
        "disallow" => "neore-host disallow [--folder <path>]... [--tool <name>]... [--network]

Takes back what `neore-host allow` allowed. A command that is already running goes on to its end.

Example:
  neore-host disallow --tool shell_run --network"
            .to_owned(),
        "rules" => "neore-host rules [--json]

Shows the shared folders, the allowed tools and whether shell commands may use the network, and says when an
allowed tool cannot run here. --json prints the stored rules as one JSON object.

Example:
  neore-host rules"
            .to_owned(),
        "service" => "neore-host service install [--now] | uninstall | status

Keeps `neore-host run` going as a service of your own user: a systemd user unit on Linux
(~/.config/systemd/user), a launchd agent on macOS (~/Library/LaunchAgents). Never system-wide, never with
sudo. Not available on Windows.

install writes the file for this program's own path and starts nothing; it needs a pairing and refuses a
program in a temporary or world-writable folder. --now also enables it and starts it, or restarts it.
After an update that moved the program, run it again. uninstall stops the service and removes its file.
status says whether it is installed, enabled and running, and whether the machine is paired.

Example:
  neore-host service install --now"
            .to_owned(),
        _ => "neore-host unpair [--dry-run | --yes]

Forgets the pairing on this machine and erases its device secret. Asks first at a terminal; --yes skips the
question (needed without one), --dry-run prints what would be removed and changes nothing. The device stays
listed in the web app until it is removed there (Settings, Devices).

Example:
  neore-host unpair --dry-run"
            .to_owned(),
    }
}

/// `--version` or `-V` as the command, or anywhere among a headless command's arguments.
fn asks_for_version(command: &str, args: &[String]) -> bool {
    let is_flag = |word: &str| matches!(word, "--version" | "-V");

    is_flag(command) || (COMMANDS.contains(&command) && args.iter().any(|word| is_flag(word)))
}

/// `--help` or `-h` anywhere among a command's arguments. (`--name` values never start with `-`.)
fn asks_for_help(args: &[String]) -> bool {
    args.iter()
        .any(|argument| matches!(argument.as_str(), "--help" | "-h"))
}

#[cfg(test)]
#[path = "cli_tests.rs"]
mod tests;
