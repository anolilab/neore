use std::cell::{Cell, RefCell};

use super::super::vault::tests::scratch;
use super::*;
use crate::test_dir::TestDir;

/// What a command line is answered; `None` when there is no such program.
type Answers<'a> = Box<dyn Fn(&str) -> Option<Ran> + 'a>;

/// A service manager that is only a script: it records each command and answers what the test says.
struct Script<'a> {
    answer: Answers<'a>,
    pauses: Cell<u32>,
    ran: RefCell<Vec<String>>,
}

impl<'a> Script<'a> {
    fn new(answer: impl Fn(&str) -> Option<Ran> + 'a) -> Self {
        Script {
            answer: Box::new(answer),
            pauses: Cell::default(),
            ran: RefCell::default(),
        }
    }

    fn ran(&self) -> Vec<String> {
        self.ran.take()
    }
}

impl Runner for Script<'_> {
    fn run(&self, program: &str, args: &[&str]) -> io::Result<Ran> {
        let line = format!("{program} {}", args.join(" "));

        self.ran.borrow_mut().push(line.clone());

        (self.answer)(&line)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no such command"))
    }

    fn pause(&self) {
        self.pauses.set(self.pauses.get() + 1);
    }
}

fn ok(text: &str) -> Option<Ran> {
    Some(Ran {
        ok: true,
        text: text.into(),
    })
}

fn failed(text: &str) -> Option<Ran> {
    Some(Ran {
        ok: false,
        text: text.into(),
    })
}

fn units<'a>(manager: Manager, base: &'a Path, pairing: &'a Path, runner: &'a Script) -> Units<'a> {
    Units {
        home: base,
        manager,
        pairing,
        runner,
        uid: 501,
    }
}

fn base(label: &str) -> (TestDir, PathBuf) {
    let base = scratch(&format!("service-{label}"));
    let pairing = base.join("pairing");

    std::fs::create_dir_all(&pairing).unwrap();

    (base, pairing)
}

const BINARY: &str = "/opt/neore/neore-host";

#[test]
fn the_systemd_unit_is_exactly_this() {
    assert_eq!(
        systemd_unit(BINARY, "/home/me/.config/neore-host"),
        r#"# Written by `neore-host service install`; `neore-host service uninstall` removes it.
[Unit]
Description=Neore host
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
Type=exec
ExecStart="/opt/neore/neore-host" run --service
Environment="NEORE_HOST_DIR=/home/me/.config/neore-host"
Restart=on-failure
RestartSec=10
KillMode=mixed
TimeoutStopSec=60
UMask=0077

[Install]
WantedBy=default.target
"#
    );
}

#[test]
fn the_launchd_agent_is_exactly_this() {
    assert_eq!(
        launchd_plist(
            BINARY,
            "/Users/me/Library/Application Support/Neore Host",
            "/x/service.log"
        ),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Written by `neore-host service install`; `neore-host service uninstall` removes it. -->
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>dev.neore.host</string>
    <key>Disabled</key>
    <true/>
    <key>ProgramArguments</key>
    <array>
        <string>/opt/neore/neore-host</string>
        <string>run</string>
        <string>--service</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>NEORE_HOST_DIR</key>
        <string>/Users/me/Library/Application Support/Neore Host</string>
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
    <integer>60</integer>
    <key>Umask</key>
    <integer>63</integer>
    <key>StandardErrorPath</key>
    <string>/x/service.log</string>
</dict>
</plist>
"#
    );
}

#[test]
fn paths_are_escaped_for_each_format() {
    let odd = r#"/opt/a b/100%/"q"\x/$HOME/<&>'é"#;
    let unit = systemd_unit(odd, odd);

    assert!(
        unit.contains(
            r#"ExecStart="/opt/a b/100%%/\"q\"\\x/$HOME/<&>'é" run --service
Environment="NEORE_HOST_DIR=/opt/a b/100%%/\"q\"\\x/$HOME/<&>'é"
"#
        ),
        "{unit}"
    );

    let plist = launchd_plist(odd, odd, odd);

    assert_eq!(
        plist
            .matches(r#"<string>/opt/a b/100%/"q"\x/$HOME/&lt;&amp;&gt;'é</string>"#)
            .count(),
        3,
        "{plist}"
    );
}

#[test]
fn a_path_that_could_start_a_line_of_its_own_is_refused() {
    let (base, pairing) = base("newline");
    let runner = Script::new(|_| panic!("nothing is run"));

    for manager in [Manager::Launchd, Manager::Systemd] {
        let units = units(manager, &base, &pairing, &runner);

        assert!(units
            .install(Path::new("/opt/x\nExecStart=/bin/evil"), true)
            .unwrap_err()
            .contains("control characters"));
        assert!(!units.file().exists());
    }
}

/// The reader on this Mac agrees that the agent is a property list and reads the odd path back.
#[cfg(target_os = "macos")]
#[test]
fn the_agent_is_a_property_list() {
    let (base, pairing) = base("plutil");
    let odd = r#"/opt/a b/"q"\x/<&>'é"#;
    let file = base.join("agent.plist");

    std::fs::write(&file, launchd_plist(odd, pairing.to_str().unwrap(), "/x/l")).unwrap();

    let read = std::process::Command::new("/usr/bin/plutil")
        .args(["-extract", "ProgramArguments.0", "raw", "-o", "-"])
        .arg(&file)
        .output()
        .unwrap();

    assert_eq!(String::from_utf8(read.stdout).unwrap().trim_end(), odd);
}

#[test]
fn installing_writes_the_file_and_starts_nothing() {
    for (manager, name, ran) in [
        (
            Manager::Systemd,
            ".config/systemd/user/neore-host.service",
            vec!["systemctl --user daemon-reload"],
        ),
        (
            Manager::Launchd,
            "Library/LaunchAgents/dev.neore.host.plist",
            vec![],
        ),
    ] {
        let (base, pairing) = base(&format!("install-{manager:?}"));
        let runner = Script::new(|_| ok(""));
        let units = units(manager, &base, &pairing, &runner);

        units.install(Path::new(BINARY), false).unwrap();

        assert_eq!(units.file(), base.join(name));
        assert_eq!(
            std::fs::read_to_string(units.file()).unwrap(),
            units.text(Path::new(BINARY)).unwrap()
        );
        assert_eq!(runner.ran(), ran);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            // launchd refuses a file others can write.
            let mode = std::fs::metadata(units.file())
                .unwrap()
                .permissions()
                .mode();

            assert_eq!(mode & 0o777, 0o600);
        }
    }
}

#[test]
fn now_enables_and_starts_it_again_with_the_new_file() {
    let (systemd, pairing) = base("now-systemd");
    let runner = Script::new(|_| ok(""));

    units(Manager::Systemd, &systemd, &pairing, &runner)
        .install(Path::new(BINARY), true)
        .unwrap();
    assert_eq!(
        runner.ran(),
        [
            "systemctl --user daemon-reload",
            "systemctl --user reset-failed neore-host.service",
            "systemctl --user enable neore-host.service",
            "systemctl --user restart neore-host.service",
        ]
    );

    // An agent that runs already is taken out first and waited for: launchd takes no second one of the name.
    let (launchd, pairing) = base("now-launchd");
    let loaded = Cell::new(1);
    let runner = Script::new(|line| {
        if line.starts_with("launchctl print ") && loaded.get() > 0 {
            ok("state = running")
        } else if line.starts_with("launchctl print ") {
            failed("Could not find service")
        } else {
            ok("")
        }
    });
    let units = units(Manager::Launchd, &launchd, &pairing, &runner);
    let bootstrap = format!("launchctl bootstrap gui/501 {}", units.file().display());

    // It never ends: the command says so instead of starting a second one.
    assert_eq!(
        units.install(Path::new(BINARY), true).unwrap_err(),
        "the running service did not end"
    );
    assert_eq!(runner.pauses.get(), STOP_LOOKS);
    runner.ran();

    loaded.set(0);
    units.install(Path::new(BINARY), true).unwrap();
    assert_eq!(
        runner.ran(),
        [
            "launchctl print gui/501/dev.neore.host",
            "launchctl enable gui/501/dev.neore.host",
            &bootstrap,
        ]
    );
}

#[test]
fn a_manager_that_does_not_answer_is_named_with_its_reason() {
    let (base, pairing) = base("no-bus");
    let runner = Script::new(|_| failed("Failed to connect to bus: No medium found\nmore\n"));
    let units = units(Manager::Systemd, &base, &pairing, &runner);

    assert_eq!(
        units.install(Path::new(BINARY), true).unwrap_err(),
        "`systemctl --user daemon-reload` failed: Failed to connect to bus: No medium found"
    );
    // Writing the file alone needs no manager.
    assert_eq!(units.install(Path::new(BINARY), false), Ok(()));
}

#[test]
fn uninstalling_stops_it_first_and_removes_only_its_own_file() {
    let (systemd, pairing) = base("uninstall-systemd");
    let stuck = Cell::new(true);
    let runner = Script::new(|line| {
        if line.contains("disable") && stuck.get() {
            failed("Failed to stop")
        } else {
            ok("")
        }
    });
    let systemd = units(Manager::Systemd, &systemd, &pairing, &runner);

    assert_eq!(systemd.uninstall(), Ok(false));
    assert_eq!(runner.ran(), Vec::<String>::new());

    systemd.install(Path::new(BINARY), false).unwrap();
    std::fs::write(systemd.file().with_file_name("other.service"), "x").unwrap();
    runner.ran();

    // It may still be running, so the file stays and the command can be repeated.
    assert!(systemd.uninstall().unwrap_err().contains("Failed to stop"));
    assert!(systemd.file().exists());

    stuck.set(false);
    runner.ran();
    assert_eq!(systemd.uninstall(), Ok(true));
    assert_eq!(
        runner.ran(),
        [
            "systemctl --user disable --now neore-host.service",
            "systemctl --user daemon-reload",
            "systemctl --user reset-failed neore-host.service",
        ]
    );
    assert!(!systemd.file().exists());
    assert!(systemd.file().with_file_name("other.service").exists());

    let (launchd, pairing) = base("uninstall-launchd");
    let runner = Script::new(|line| {
        if line.starts_with("launchctl print ") {
            failed("Could not find service")
        } else {
            ok("")
        }
    });
    let launchd = units(Manager::Launchd, &launchd, &pairing, &runner);

    launchd.install(Path::new(BINARY), false).unwrap();
    std::fs::write(pairing.join(LOG_FILE), "x").unwrap();
    std::fs::write(pairing.join("host.json"), "{}").unwrap();
    runner.ran();
    assert_eq!(launchd.uninstall(), Ok(true));
    assert_eq!(
        runner.ran(),
        [
            "launchctl print gui/501/dev.neore.host",
            "launchctl disable gui/501/dev.neore.host",
        ]
    );
    assert!(!launchd.file().exists());
    assert!(!pairing.join(LOG_FILE).exists());
    assert!(pairing.join("host.json").exists());
}

#[test]
fn a_file_someone_else_wrote_is_left_alone() {
    for manager in [Manager::Launchd, Manager::Systemd] {
        let (base, pairing) = base(&format!("foreign-{manager:?}"));
        let runner = Script::new(|_| panic!("nothing is run"));
        let units = units(manager, &base, &pairing, &runner);
        let file = units.file();

        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "[Unit]\nDescription=mine\n").unwrap();

        assert!(units.install(Path::new(BINARY), true).is_err());
        assert!(units.uninstall().is_err());
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "[Unit]\nDescription=mine\n"
        );

        let status = units.status(Path::new(BINARY)).unwrap();

        assert_eq!(status.installed, Installed::Foreign);
        assert_eq!((status.enabled, status.running), (Ok(false), Ok(false)));
    }
}

#[test]
fn status_reads_what_each_manager_says() {
    let (systemd, pairing) = base("status-systemd");
    let words = RefCell::new(("disabled", "inactive"));
    let runner = Script::new(|line| match line {
        "systemctl --user is-enabled neore-host.service" => failed(words.borrow().0),
        "systemctl --user is-active neore-host.service" => failed(words.borrow().1),
        _ => ok(""),
    });
    let systemd = units(Manager::Systemd, &systemd, &pairing, &runner);
    let status = |units: &Units| units.status(Path::new(BINARY)).unwrap();

    assert_eq!(
        status(&systemd).describe("none"),
        "Installed: no\nEnabled:   no\nRunning:   no\nPairing:   none"
    );

    systemd.install(Path::new(BINARY), false).unwrap();
    assert_eq!(status(&systemd).installed, Installed::Yes);
    assert_eq!(
        (status(&systemd).enabled, status(&systemd).running),
        (Ok(false), Ok(false))
    );

    *words.borrow_mut() = ("enabled", "active");
    assert_eq!(
        (status(&systemd).enabled, status(&systemd).running),
        (Ok(true), Ok(true))
    );

    *words.borrow_mut() = ("Failed to connect to bus: No medium found", "");
    assert!(status(&systemd)
        .describe("none")
        .contains("Running:   unknown (systemd's user manager did not answer)"));
    assert_eq!(
        systemd
            .status(Path::new("/elsewhere/neore-host"))
            .unwrap()
            .installed,
        Installed::Outdated
    );

    let (launchd, pairing) = base("status-launchd");
    let runner = Script::new(|line| {
        match line {
        "launchctl print-disabled gui/501" => ok("disabled services = {\n\t\"com.example.dev.neore.host\" => disabled\n\t\"dev.neore.host\" => enabled\n}"),
        "launchctl print gui/501/dev.neore.host" => ok("gui/501/dev.neore.host = {\n\tactive count = 1\n\tstate = running\n}"),
        other => panic!("{other}"),
    }
    });
    let launchd = units(Manager::Launchd, &launchd, &pairing, &runner);

    launchd.install(Path::new(BINARY), false).unwrap();
    assert_eq!(
        (status(&launchd).enabled, status(&launchd).running),
        (Ok(true), Ok(true))
    );
}

#[test]
fn launchd_says_enabled_in_two_ways_and_nothing_means_the_file_decides() {
    assert!(launchd_enabled("\t\"dev.neore.host\" => enabled"));
    assert!(launchd_enabled("\t\"dev.neore.host\" => false"));
    assert!(!launchd_enabled("\t\"dev.neore.host\" => disabled"));
    assert!(!launchd_enabled("\t\"dev.neore.host\" => true"));
    assert!(!launchd_enabled("\t\"dev.neore.host.old\" => enabled"));
    assert!(!launchd_enabled(""));
}

#[cfg(unix)]
#[test]
fn the_program_must_be_in_a_lasting_place_nobody_else_can_write() {
    use std::os::unix::fs::PermissionsExt;

    let program = Path::new("/bin/sh");

    assert_eq!(
        check_binary(program, &temporary_folders()),
        Ok(std::fs::canonicalize(program).unwrap())
    );

    let dir = scratch("service-binary");
    let open = dir.join("open");
    let binary = open.join("neore-host");

    std::fs::create_dir_all(&open).unwrap();
    std::fs::write(&binary, "x").unwrap();
    std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o770)).unwrap();

    let refusal = check_binary(&binary, &[]).unwrap_err();

    assert!(refusal.contains("written by others"), "{refusal}");
    assert!(check_binary(&binary, &temporary_folders())
        .unwrap_err()
        .contains("temporary folder"));

    // A link does not hide where the program really is.
    let link = std::fs::canonicalize(&*dir).unwrap().join("link");

    std::os::unix::fs::symlink(&binary, &link).unwrap();
    assert!(check_binary(&link, std::slice::from_ref(&open))
        .unwrap_err()
        .contains("temporary folder"));
    assert!(check_binary(&dir.join("missing"), &[]).is_err());
}

#[cfg(unix)]
#[test]
fn only_the_user_and_root_may_be_able_to_replace_the_program() {
    for mode in [0o755, 0o700, 0o555] {
        assert_eq!(replaceable(501, mode, 501), None);
        assert_eq!(replaceable(0, mode, 501), None);
        assert!(replaceable(502, mode, 501)
            .unwrap()
            .contains("another user"));
    }

    // The group too, and a sticky folder: whoever may write there may put a program there first.
    for mode in [0o775, 0o757, 0o777, 0o1777] {
        for owner in [0, 501] {
            assert!(replaceable(owner, mode, 501)
                .unwrap()
                .contains("written by others"));
        }
    }
}

#[test]
fn starts_in_a_row_are_limited_and_a_quiet_time_or_a_stop_forgets_them() {
    let (_base, pairing) = base("starts");
    let window = START_WINDOW.as_millis() as u64;

    for start in 0..START_LIMIT as u64 {
        assert!(!too_many_starts(&pairing, 1000 + start));
    }

    assert!(too_many_starts(&pairing, 2000));
    assert!(too_many_starts(&pairing, 2001));
    assert!(!too_many_starts(&pairing, 1000 + window));

    std::fs::write(pairing.join(STARTS_FILE), "{ damaged").unwrap();
    assert!(!too_many_starts(&pairing, 3000));

    clear_starts(&pairing);
    assert!(!pairing.join(STARTS_FILE).exists());
}
