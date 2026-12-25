//! The headless host. With `--stdio` it is the one a desktop drives over a pipe (`device_core::host`). Started as
//! `neore-host --stdio [--launch <id> [--desktop <tag>]]`; it opens no listener, and stdout carries frames only.
//!
//! `--launch` names this run so the desktop that started it can stop it later, and `--desktop` names that desktop
//! for the agent socket link (`device_core::launch`).

use std::io;
use std::process::ExitCode;

use device_core::launch::{self, Launch};

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    let usage = || {
        #[cfg(feature = "headless")]
        eprintln!("{}", device_core::headless::cli::USAGE);
        #[cfg(not(feature = "headless"))]
        eprintln!("usage: neore-host --stdio [--launch <id> [--desktop <tag>]]");

        ExitCode::from(2)
    };

    // One command of the first-party agent's tools, started inside the Windows confinement (`device_core::winconfine::launcher`):
    // the launcher is this program, and its one argument is the launch file the agent wrote.
    #[cfg(windows)]
    if std::env::args().nth(1).as_deref() == Some("confine-run") {
        let rest: Vec<String> = std::env::args().skip(2).collect();

        std::process::exit(device_core::winconfine::launcher::main(&rest));
    }

    // The machine-wide entry that lets a standard user's project in a home folder be entered by the sandbox (an opt-in for managed
    // computers, `device_core::winconfine::machine`): add it, take it out again. Each needs an administrator and takes no argument.
    #[cfg(windows)]
    if let Some(command @ ("windows-allow-home-folders" | "windows-deny-home-folders")) =
        std::env::args().nth(1).as_deref()
    {
        let rest: Vec<String> = std::env::args().skip(2).collect();

        std::process::exit(device_core::winconfine::machine_cli::main(command, &rest));
    }

    // The second machine-wide entry, for the NUL device (`device_core::winconfine::nul_access`): add it, take it out, look at it. The first two
    // need an administrator; the status needs none.
    #[cfg(windows)]
    if let Some(command @ ("windows-allow-nul" | "windows-deny-nul" | "windows-nul-status")) =
        std::env::args().nth(1).as_deref()
    {
        let rest: Vec<String> = std::env::args().skip(2).collect();

        std::process::exit(device_core::winconfine::nul_cli::main(command, &rest));
    }

    // A local MCP server that relays to one MCP server over HTTP (`device_core::mcp_bridge`): its address and headers
    // come from the environment, never from here, and nothing else may follow the subcommand.
    if std::env::args().nth(1).as_deref() == Some("mcp-bridge") {
        #[cfg(feature = "mcp-bridge")]
        if std::env::args().len() == 2 {
            return device_core::mcp_bridge::main();
        }

        eprintln!("usage: neore-host mcp-bridge (address in NEORE_MCP_BRIDGE_URL, headers in NEORE_MCP_BRIDGE_HEADERS)");

        return ExitCode::from(2);
    }

    // `sudo` for a coding agent on this computer (`device_core::sudo_client`): `sudo` itself runs this program, by its path
    // alone, for the answer to a question; the other two are started by the agent's own `sudo` and by the app.
    #[cfg(unix)]
    {
        use device_core::sudo_client;

        if let Ok(question) = std::env::var(sudo_client::ANSWER_ENV) {
            if std::env::args_os()
                .nth(1)
                .is_none_or(|first| first != "sudo-exec")
            {
                return sudo_client::answer(&question);
            }
        }

        match std::env::args_os()
            .nth(1)
            .as_ref()
            .and_then(|first| first.to_str())
        {
            Some("sudo-exec") => return sudo_client::execute(),
            Some("sudo-run") => {
                return sudo_client::run(&std::env::args_os().skip(2).collect::<Vec<_>>());
            }
            _ => {}
        }
    }

    // Neore's own coding agent (`device_core::agent`): ACP on stdout and stdin, diagnostics on stderr. Its options
    // (`--policy <json>`, or `--root`, `--allow-unsandboxed`, `--secrets-stdin` and `--help` for a person's own launch)
    // are checked by `agent::main`, which answers anything else with the usage line. A build without the feature has no
    // such subcommand and prints the usual usage.
    #[cfg(feature = "agent")]
    if std::env::args().nth(1).as_deref() == Some("agent") {
        return device_core::agent::main();
    }

    // A machine that pairs itself by code (`pair`, `run`, `service` and the rest of `headless::cli`): a build with the `headless` feature only.
    #[cfg(feature = "headless")]
    {
        let first = std::env::args().nth(1);

        if let Some(command) = first.as_deref().filter(|command| *command != "--stdio") {
            return device_core::headless::cli::main(command, args.skip(1));
        }
    }

    if args.next().as_deref() != Some("--stdio") {
        return usage();
    }

    let launch_id = match args.next().as_deref() {
        None => None,
        Some("--launch") => match args.next() {
            Some(id) if launch::is_launch_id(&id) => Some(id),
            _ => return usage(),
        },
        Some(_) => return usage(),
    };
    let desktop = match (launch_id.as_ref(), args.next().as_deref()) {
        (_, None) => None,
        (Some(_), Some("--desktop")) => match args.next() {
            Some(tag) if launch::is_desktop_tag(&tag) => Some(tag),
            _ => return usage(),
        },
        _ => return usage(),
    };

    if args.next().is_some() {
        return usage();
    }

    // The pipe host holds no pairing, so a build that links the keyring was packaged wrong (`--no-default-features`).
    if cfg!(feature = "keychain") && !cfg!(feature = "headless") {
        eprintln!("neore-host: built with the `keychain` feature; it must be built with --no-default-features");
    }

    // Before any thread starts: the environment is edited here.
    let launch = launch_id.as_deref().and_then(|id| {
        let dir = launch::run_dir()?;

        #[cfg(unix)]
        if let Some(tag) = &desktop {
            if let Err(error) = launch::stabilise_agent_socket(&dir, tag) {
                eprintln!("neore-host: the agent socket could not be linked: {error}");
            }
        }

        match Launch::register(id, &dir) {
            Ok(launch) => Some(launch),
            Err(error) => {
                eprintln!(
                    "neore-host: the launch could not be filed in {}: {error}",
                    dir.display()
                );

                None
            }
        }
    });

    #[cfg(unix)]
    if let Err(error) = launch::exit_on_term(launch.as_ref().map(|launch| launch.path().to_owned()))
    {
        eprintln!("neore-host: SIGTERM is not handled: {error}");

        return ExitCode::FAILURE;
    }

    let served =
        device_core::host::serve_launch(io::stdin().lock(), io::stdout(), launch_id.as_deref());

    drop(launch);

    match served {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("neore-host: {error}");

            ExitCode::FAILURE
        }
    }
}
