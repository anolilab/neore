use super::*;

fn words(list: &[&str]) -> Vec<String> {
    list.iter().map(|word| (*word).to_owned()).collect()
}

#[test]
fn help_is_asked_for_by_either_spelling_in_any_position() {
    assert!(asks_for_help(&words(&["--help"])));
    assert!(asks_for_help(&words(&["-h"])));
    assert!(asks_for_help(&words(&[
        "--backend",
        "https://neore.ai",
        "--help"
    ])));
    assert!(!asks_for_help(&words(&[])));
    assert!(!asks_for_help(&words(&["--hlep"])));
    assert!(!asks_for_help(&words(&["--backend", "https://neore.ai"])));
}

#[test]
fn each_command_has_its_own_help_with_a_command_to_copy() {
    for (command, example) in [
        ("pair", "neore-host pair --backend https://neore.ai"),
        ("run", "neore-host run"),
        (
            "allow",
            "neore-host allow --folder ~/projects/site --tool fs_list --tool fs_read",
        ),
        ("disallow", "neore-host disallow --tool shell_run"),
        ("rules", "neore-host rules"),
        ("service", "neore-host service install --now"),
        ("unpair", "neore-host unpair --dry-run"),
    ] {
        let help = help_for(command);

        assert!(help.starts_with(&format!("neore-host {command}")), "{help}");
        assert!(
            help.contains("Example:") && help.contains(example),
            "{help}"
        );
    }
}

#[test]
fn unpair_erases_only_when_asked_plainly() {
    assert_eq!(
        unpair_request(&words(&[])),
        UnpairRequest::Forget { confirmed: false }
    );
    assert_eq!(
        unpair_request(&words(&["--yes"])),
        UnpairRequest::Forget { confirmed: true }
    );
    assert_eq!(
        unpair_request(&words(&["--dry-run"])),
        UnpairRequest::DryRun
    );
    assert_eq!(
        unpair_request(&words(&["--yes", "--dry-run"])),
        UnpairRequest::Usage
    );
    assert_eq!(unpair_request(&words(&["--yse"])), UnpairRequest::Usage);
}

#[test]
fn unpair_is_refused_while_a_run_holds_the_pairing_and_nothing_is_asked() {
    use super::super::vault::tests::{scratch, FakeKeychain};
    use super::super::vault::{NewPairing, Storage};

    let failure = format!("{:?}", ExitCode::FAILURE);
    let success = format!("{:?}", ExitCode::SUCCESS);

    let keychain = FakeKeychain::default();
    let dir = scratch("cli-unpair-locked");
    let vault = Vault::new(dir.to_path_buf(), &keychain);

    vault
        .save(
            &NewPairing {
                account: "",
                backend: "https://neore.ai",
                device_id: "d1",
                name: "box",
                secret: "x",
            },
            Storage::Keychain,
        )
        .unwrap();

    assert_eq!(format!("{:?}", unpair_dry_run(&vault)), success);
    assert!(!dir.join("run.lock").exists(), "a preview creates nothing");

    let running = RunLock::acquire(&dir).unwrap();

    assert_eq!(
        format!("{:?}", unpair_dry_run(&vault)),
        failure,
        "the preview says what the real command would do"
    );
    assert_eq!(format!("{:?}", unpair(&vault, true)), failure);
    assert!(dir.join("host.json").exists());
    assert_eq!(keychain.entries.borrow().len(), 1);

    drop(running);

    assert_eq!(format!("{:?}", unpair_dry_run(&vault)), success);
    assert_eq!(
        format!("{:?}", unpair(&vault, false)),
        failure,
        "no terminal, no yes"
    );
    assert!(dir.join("host.json").exists());

    // The history kept for this pairing goes with it, so a damaged one cannot stop the next pairing's `run`.
    std::fs::write(dir.join(NONCE_FILE), "{ damaged").unwrap();
    // So do the owner's rules: what this account's owner allowed is not allowed for the next one.
    rules::change(
        &vault,
        true,
        Change {
            tools: vec!["fs_read".into()],
            ..Change::default()
        },
    )
    .unwrap();

    assert_eq!(format!("{:?}", unpair(&vault, true)), success);
    assert!(!dir.join("host.json").exists());
    assert!(!dir.join(NONCE_FILE).exists());
    assert!(!dir.join(RULES_FILE).exists());
    assert!(keychain.entries.borrow().is_empty());
}

#[test]
fn version_is_asked_for_as_a_command_or_after_one() {
    assert!(asks_for_version("--version", &[]));
    assert!(asks_for_version("-V", &[]));
    assert!(asks_for_version("pair", &words(&["--version"])));
    assert!(asks_for_version("run", &words(&["-V"])));
    assert!(asks_for_version("unpair", &words(&["--yes", "--version"])));
    assert!(!asks_for_version(
        "pair",
        &words(&["--backend", "https://neore.ai"])
    ));
    assert!(!asks_for_version("--stdio", &[]));
}

#[test]
fn unpairing_a_machine_that_is_not_paired_succeeds_and_asks_nothing() {
    use super::super::vault::tests::{scratch, FakeKeychain};

    let keychain = FakeKeychain::default();
    let dir = scratch("cli-unpair-none");
    let vault = Vault::new(dir.to_path_buf(), &keychain);

    // A pairing in progress holds the lock with nothing saved yet; the preview says unpair would be refused.
    let pairing = RunLock::acquire(&dir).unwrap();

    assert_eq!(
        format!("{:?}", unpair_dry_run(&vault)),
        format!("{:?}", ExitCode::FAILURE)
    );

    drop(pairing);

    // No `--yes` and no terminal: still a success, because there is nothing to confirm.
    assert_eq!(
        format!("{:?}", unpair(&vault, false)),
        format!("{:?}", ExitCode::SUCCESS)
    );

    // What an interrupted pairing or a failed clean-up left behind goes when unpair runs again: the history, and a
    // temporary record that can hold a file pairing's secret.
    std::fs::write(dir.join(NONCE_FILE), "{ damaged").unwrap();
    std::fs::write(dir.join("host.json.tmp"), "{ \"secret\": \"x\" }").unwrap();

    // The preview leaves them in place.
    assert_eq!(
        format!("{:?}", unpair_dry_run(&vault)),
        format!("{:?}", ExitCode::SUCCESS)
    );
    assert!(dir.join(NONCE_FILE).exists());
    assert!(dir.join("host.json.tmp").exists());

    assert_eq!(
        format!("{:?}", unpair(&vault, false)),
        format!("{:?}", ExitCode::SUCCESS)
    );
    assert!(!dir.join(NONCE_FILE).exists());
    assert!(!dir.join("host.json.tmp").exists());
}

#[test]
fn the_name_shown_is_the_name_the_backend_stores() {
    assert_eq!(stored_name("build-box.local"), "build-box.local");
    assert_eq!(stored_name("Office Mac (2)"), "OfficeMac2");
    assert_eq!(stored_name("über"), "ber");
    assert_eq!(stored_name("  "), "unknown-host");
    assert_eq!(stored_name(&"a".repeat(100)).len(), 64);
}

#[test]
fn top_level_help_is_a_success_and_names_every_command() {
    assert_eq!(
        format!("{:?}", main("--help", std::iter::empty())),
        format!("{:?}", ExitCode::SUCCESS)
    );

    for command in COMMANDS.iter().chain(&["--stdio"]) {
        assert!(
            USAGE.contains(&format!("neore-host {command}")),
            "{command}"
        );
    }
    assert!(!USAGE.contains("built without"));
}

#[test]
fn a_rule_change_names_what_it_changes_and_nothing_else() {
    assert_eq!(
        change_request(&words(&[
            "--folder",
            "/srv/a",
            "--tool",
            "fs_read",
            "--folder",
            "/srv/b",
            "--network"
        ])),
        Some(Change {
            folders: words(&["/srv/a", "/srv/b"]),
            network: true,
            tools: words(&["fs_read"]),
        })
    );

    for wrong in [
        &[][..],
        &["--folder"],
        &["--folder", "--network"],
        &["--tool", ""],
        &["--all"],
        &["/srv/a"],
    ] {
        assert_eq!(change_request(&words(wrong)), None, "{wrong:?}");
    }
}

#[test]
fn the_service_is_not_installed_for_a_machine_that_is_not_paired() {
    use super::super::vault::tests::{scratch, FakeKeychain};

    struct NoCommand;

    impl service::Runner for NoCommand {
        fn run(&self, program: &str, _args: &[&str]) -> io::Result<service::Ran> {
            panic!("{program} was run")
        }

        fn pause(&self) {}
    }

    let keychain = FakeKeychain::default();
    let dir = scratch("cli-service-unpaired");
    let home = dir.join("home");
    let vault = Vault::new(dir.join("pairing"), &keychain);

    for manager in [Manager::Launchd, Manager::Systemd] {
        let units = Units {
            home: &home,
            manager,
            pairing: vault.dir(),
            runner: &NoCommand,
            uid: 501,
        };

        assert_eq!(
            service_install(&vault, &units, Path::new("/opt/neore-host"), true),
            Err(NOT_PAIRED.to_owned())
        );
        assert!(!units.file().exists());
    }
}
