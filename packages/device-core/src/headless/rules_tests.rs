use super::super::vault::tests::{scratch, FakeKeychain};
use super::super::vault::{NewPairing, Storage};
use super::*;
use crate::test_dir::TestDir;

fn call(tool: &str) -> Accepted {
    Accepted {
        call_id: "c1".into(),
        chat: None,
        expires_at: u64::MAX,
        input: json!({}),
        tainted: false,
        tool: tool.into(),
    }
}

fn words(list: &[&str]) -> Vec<String> {
    list.iter().map(|word| (*word).to_owned()).collect()
}

fn tools(list: &[&str]) -> Change {
    Change {
        tools: words(list),
        ..Change::default()
    }
}

fn folder(path: &Path) -> Change {
    Change {
        folders: vec![path.to_string_lossy().into_owned()],
        ..Change::default()
    }
}

fn unavailable() -> Support {
    Support::Unavailable("tests pose a computer with no sandbox".into())
}

/// Where the umask lets a group write (002, common on Linux), the pairing's checks would refuse the test's own folder.
fn closed_to_others(folder: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    #[cfg(not(unix))]
    let _ = folder;
}

/// A paired machine's folder with a project beside it.
fn paired<'a>(label: &str, keychain: &'a FakeKeychain, device: &str) -> (TestDir, Vault<'a>) {
    let base = scratch(&format!("rules-{label}"));

    std::fs::create_dir_all(base.join("project")).unwrap();
    closed_to_others(&base);

    let vault = Vault::new(base.join("pairing"), keychain);

    vault
        .save(
            &NewPairing {
                account: "",
                backend: "https://neore.ai",
                device_id: device,
                name: "box",
                secret: "x",
            },
            Storage::Keychain,
        )
        .unwrap();

    (base, vault)
}

#[test]
fn nothing_is_allowed_until_the_owner_says_so() {
    let keychain = FakeKeychain::default();
    let (_base, vault) = paired("default", &keychain, "d1");
    let rules = Rules::load(vault.dir(), "d1").unwrap();

    for tool in TOOLS {
        assert!(rules
            .judge(&call(tool), vault.dir(), &unavailable())
            .unwrap_err()
            .contains("neore-host allow --tool"));
    }

    assert!(rules
        .offered(vault.dir(), "box", &sandbox::support())
        .is_empty());
    assert!(rules
        .describe(vault.dir(), &unavailable())
        .contains("Nothing can run until"));
}

#[test]
fn a_tool_needs_a_folder_and_a_folder_a_tool() {
    let keychain = FakeKeychain::default();
    let (base, vault) = paired("both", &keychain, "d1");
    let project = base.join("project");
    let rules = change(&vault, true, tools(&["fs_read"])).unwrap();

    assert!(rules
        .judge(&call("fs_read"), vault.dir(), &unavailable())
        .unwrap_err()
        .contains("no folder is shared"));

    let rules = change(&vault, true, folder(&project)).unwrap();

    assert_eq!(
        rules.judge(&call("fs_read"), vault.dir(), &unavailable()),
        Ok(())
    );
    assert!(rules
        .judge(&call("fs_write"), vault.dir(), &unavailable())
        .is_err());

    let offered = rules.offered(vault.dir(), "box", &unavailable());

    assert_eq!(offered.len(), 1);
    assert_eq!(offered[0]["name"], json!("fs_read"));
    assert!(offered[0]["description"]
        .as_str()
        .unwrap()
        .contains("the user's machine \"box\""));
    // What was allowed is on disk for the running service.
    assert_eq!(Rules::load(vault.dir(), "d1").unwrap(), rules);
}

#[test]
fn a_tainted_call_and_an_unknown_tool_are_refused_whatever_is_allowed() {
    let keychain = FakeKeychain::default();
    let (base, vault) = paired("taint", &keychain, "d1");

    change(&vault, true, folder(&base.join("project"))).unwrap();

    let rules = change(&vault, true, tools(TOOLS)).unwrap();
    let tainted = Accepted {
        tainted: true,
        ..call("fs_read")
    };

    assert!(rules
        .judge(&tainted, vault.dir(), &unavailable())
        .unwrap_err()
        .contains("nobody is at this machine"));

    for tool in ["instructions_read", "acp_start", "shell_job_stop", "mcp__x"] {
        assert!(rules
            .judge(&call(tool), vault.dir(), &unavailable())
            .unwrap_err()
            .contains("not a tool of this machine"));
    }
}

#[test]
fn a_shell_command_needs_the_sandbox_and_a_pairing_folder_it_cannot_see() {
    let keychain = FakeKeychain::default();
    let (base, vault) = paired("shell", &keychain, "d1");

    change(&vault, true, folder(&base.join("project"))).unwrap();

    let rules = change(&vault, true, tools(&["shell_run"])).unwrap();

    // The test's pairing folder is in the temporary folder, not under the home folder the sandbox hides. (On Windows it
    // is under it, and what refuses there is the missing sandbox.)
    let refusal = rules
        .judge(&call("shell_run"), vault.dir(), &sandbox::support())
        .unwrap_err();

    assert!(
        (cfg!(windows) || refusal.contains("not hidden in the home folder"))
            && !refusal.contains("pairing/"),
        "{refusal}"
    );
    assert!(rules
        .offered(vault.dir(), "box", &sandbox::support())
        .is_empty());

    assert!(rules
        .shell_problem(vault.dir(), &unavailable())
        .unwrap()
        .contains("must run sandboxed"));
}

#[test]
fn folders_that_hold_this_program_its_service_or_its_pairing_are_refused() {
    let keychain = FakeKeychain::default();
    let (base, vault) = paired("kept-out", &keychain, "d1");
    let program = std::env::current_exe().unwrap();

    std::fs::create_dir(vault.dir().join("inner")).unwrap();

    for exposed in [
        &*base,
        vault.dir(),
        &vault.dir().join("inner"),
        program.parent().unwrap(),
    ] {
        let refusal = change(&vault, true, folder(exposed)).unwrap_err();

        assert!(refusal.contains("must not be able to change"), "{refusal}");
    }

    assert!(change(&vault, true, folder(&sandbox::home().unwrap()))
        .unwrap_err()
        .contains("home folder"));
    assert!(change(&vault, true, folder(Path::new("/no/such/folder"))).is_err());
    assert_eq!(Rules::load(vault.dir(), "d1").unwrap().folders, []);
}

#[cfg(unix)]
#[test]
fn a_shared_folder_replaced_by_a_link_to_the_pairing_is_not_used() {
    let keychain = FakeKeychain::default();
    let (base, vault) = paired("swap", &keychain, "d1");
    let project = base.join("project");

    change(&vault, true, folder(&project)).unwrap();

    let rules = change(&vault, true, tools(&["fs_read"])).unwrap();

    assert_eq!(rules.roots(vault.dir()).len(), 1);

    std::fs::remove_dir(&project).unwrap();
    std::os::unix::fs::symlink(vault.dir(), &project).unwrap();

    assert!(rules.roots(vault.dir()).is_empty());
    assert!(rules
        .judge(&call("fs_read"), vault.dir(), &unavailable())
        .is_err());
    assert!(rules
        .describe(vault.dir(), &unavailable())
        .contains("not used"));
}

/// The same name is not the same folder: what is there now is somebody else's choice.
#[cfg(unix)]
#[test]
fn a_folder_that_took_the_place_of_a_shared_one_is_not_used_until_it_is_allowed() {
    let keychain = FakeKeychain::default();
    let (base, vault) = paired("replaced", &keychain, "d1");
    let project = base.join("project");

    change(&vault, true, folder(&project)).unwrap();

    std::fs::rename(&project, base.join("aside")).unwrap();
    std::fs::create_dir(&project).unwrap();

    let rules = Rules::load(vault.dir(), "d1").unwrap();

    assert!(rules.roots(vault.dir()).is_empty());

    // Another change does not allow it anew on the side.
    let rules = change(&vault, true, tools(&["fs_read"])).unwrap();

    assert!(rules.roots(vault.dir()).is_empty());

    // The owner's own word does.
    let rules = change(&vault, true, folder(&project)).unwrap();

    assert_eq!(rules.folders.len(), 1);
    assert_eq!(rules.roots(vault.dir()).len(), 1);
}

#[cfg(unix)]
#[test]
fn a_change_does_not_allow_where_a_shared_folder_leads_now() {
    let keychain = FakeKeychain::default();
    let (base, vault) = paired("follow", &keychain, "d1");
    let (project, private) = (base.join("project"), base.join("private"));

    std::fs::create_dir(&private).unwrap();
    change(&vault, true, folder(&project)).unwrap();
    std::fs::remove_dir(&project).unwrap();
    std::os::unix::fs::symlink(&private, &project).unwrap();

    let rules = change(&vault, true, tools(&["fs_read"])).unwrap();

    assert_eq!(rules.folders.len(), 1);
    assert!(rules.folders[0].path.ends_with("/project"));
    assert!(rules.roots(vault.dir()).is_empty());
}

#[test]
fn a_folder_inside_a_shared_one_is_covered_by_it() {
    let keychain = FakeKeychain::default();
    let (base, vault) = paired("nested", &keychain, "d1");
    let project = base.join("project");
    let inner = project.join("inner");

    std::fs::create_dir(&inner).unwrap();

    let before = change(&vault, true, folder(&inner)).unwrap();
    let rules = change(&vault, true, folder(&project)).unwrap();

    assert_eq!(before.folders.len(), 1);
    assert_eq!(rules.folders.len(), 1);
    assert_ne!(rules, before);
    assert_eq!(change(&vault, true, folder(&inner)).unwrap(), rules);
}

#[test]
fn what_was_allowed_can_be_taken_back_even_when_the_folder_is_gone() {
    let keychain = FakeKeychain::default();
    let (base, vault) = paired("disallow", &keychain, "d1");
    let project = base.join("project");

    change(&vault, true, folder(&project)).unwrap();
    change(
        &vault,
        true,
        Change {
            network: true,
            ..tools(&["shell_run", "fs_read"])
        },
    )
    .unwrap();

    let stored = Rules::load(vault.dir(), "d1").unwrap();

    std::fs::remove_dir(&project).unwrap();

    let rules = change(
        &vault,
        false,
        Change {
            folders: vec![stored.folders[0].path.clone()],
            network: true,
            tools: words(&["shell_run"]),
        },
    )
    .unwrap();

    assert_eq!(
        rules,
        Rules {
            device_id: "d1".into(),
            tools: words(&["fs_read"]),
            ..Rules::default()
        }
    );
    assert!(change(&vault, false, folder(&project)).is_err());
    assert!(change(&vault, true, tools(&["fs_delete"])).is_err());
}

#[test]
fn rules_need_a_pairing_and_do_not_pass_to_the_next_one() {
    let keychain = FakeKeychain::default();
    let (_base, vault) = paired("pairing", &keychain, "d1");

    change(&vault, true, tools(&["fs_read"])).unwrap();

    assert_eq!(
        Rules::load(vault.dir(), "d2").unwrap(),
        Rules {
            device_id: "d2".into(),
            ..Rules::default()
        }
    );

    vault.forget().unwrap();

    assert_eq!(
        change(&vault, true, tools(&["fs_read"])).unwrap_err(),
        super::super::vault::NOT_PAIRED
    );
}

#[test]
fn damaged_rules_are_an_error_not_an_empty_list_that_can_be_written_over() {
    let keychain = FakeKeychain::default();
    let (_base, vault) = paired("damaged", &keychain, "d1");

    for text in [
        "{ not json",
        r#"{"deviceId":"d1","tools":[],"unsandboxed":true}"#,
    ] {
        std::fs::write(vault.dir().join(RULES_FILE), text).unwrap();

        assert!(Rules::load(vault.dir(), "d1")
            .unwrap_err()
            .contains("damaged"));
        assert!(change(&vault, true, tools(&["fs_read"])).is_err());
        assert_eq!(
            std::fs::read_to_string(vault.dir().join(RULES_FILE)).unwrap(),
            text
        );
    }
}
