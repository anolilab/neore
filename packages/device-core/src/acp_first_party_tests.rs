//! Neore's own agent as the core plans it on this computer (S1c): the sentinel command, the host binary it resolves to,
//! the launch policy and the keys that leave the environment for the agent's standard input.

use std::path::PathBuf;

use super::*;
use crate::agent_policy::AgentPolicy;
use crate::install::{computer_target, Bundle};
#[cfg(unix)]
use crate::login_path::test_shell;
use crate::ssh::HOST_VERSION;
use crate::store::test_keychain;
use crate::test_dir::TestDir;

/// A planted key: obviously fake.
const KEY: &str = "sk-test-planted";

fn host_file(triple: &str) -> String {
    format!(
        "neore-host-{triple}{}",
        if triple.contains("windows") {
            ".exe"
        } else {
            ""
        }
    )
}

/// A bundle folder with one entry, for this machine's triple unless `triple` says another, holding `bytes` as the binary.
fn bundle_in(dir: &Path, triple: &str, bytes: &[u8]) -> Bundle {
    let folder = dir.join("bundle");

    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join(host_file(triple)), bytes).unwrap();
    // As a packaged build leaves it.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        fs::set_permissions(
            folder.join(host_file(triple)),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }
    fs::write(
        folder.join("manifest.json"),
        json!({
            "version": HOST_VERSION,
            "targets": { triple: { "file": host_file(triple), "sha256": to_hex(&Sha256::digest(bytes)) } },
        })
        .to_string(),
    )
    .unwrap();

    Bundle::load(&folder).unwrap()
}

fn this_machine() -> &'static str {
    computer_target().expect("a platform the bundle can have a binary for")
}

/// The state with a bundle that holds a binary for this machine, a sentinel agent saved under `key` and `folder` approved.
fn with_agent(name: &str, key: &str) -> (DeviceState, TestDir, PathBuf, PathBuf) {
    test_keychain::install();
    #[cfg(unix)]
    test_shell::use_fake_login_shell();

    let dir = TestDir::at(&format!("acp-first-party-{name}"));
    let data = dir.join("data");
    let work = dir.join("work");

    fs::create_dir_all(&data).unwrap();
    fs::create_dir_all(&work).unwrap();

    // The form the engine itself keeps an approved folder in (on Windows not the verbatim one `canonicalize` makes).
    let work = PathBuf::from(
        validate_roots(&[work.to_string_lossy().into_owned()])
            .unwrap()
            .pop()
            .unwrap(),
    );

    let bundle = bundle_in(&dir, this_machine(), b"the host binary");
    let state = DeviceState::new(&data, Box::new(|_| {}))
        .with_host_bundle(Ok(bundle), crate::install::Root::Home);

    state
        .acp_update(update(&format!(
            r#"{{"op":"saveAgent","key":"{key}","label":"Neore","command":"@neore-host","args":["agent"]}}"#
        )))
        .unwrap();
    state
        .acp_update(AcpUpdate::Grant {
            agent_key: key.into(),
            folder: work.to_string_lossy().into_owned(),
        })
        .unwrap();

    (state, dir, data, work)
}

fn update(json: &str) -> AcpUpdate {
    serde_json::from_str(json).unwrap()
}

fn policy_of(plan: &SpawnPlan) -> AgentPolicy {
    assert_eq!(plan.args[..2], ["agent", "--policy"], "{:?}", plan.args);
    assert_eq!(plan.args.len(), 3);

    AgentPolicy::parse(&plan.args[2]).unwrap()
}

#[test]
fn the_sentinel_starts_the_checked_binary_with_a_policy_built_from_the_settings() {
    // Under a key other than `neore`: the command is the identity, the key does not matter.
    let (state, dir, data, work) = with_agent("plan", "neore-2");

    set_vars(&state);

    let plan = state.acp_spawn_plan("neore-2", work.to_str()).unwrap();
    let binary = dir.join("bundle").join(host_file(this_machine()));

    // The path that was hashed is the path that is run.
    assert_eq!(plan.command, binary.to_string_lossy());
    assert!(plan.first_party);

    let policy = policy_of(&plan);

    assert_eq!(policy.roots, [work.to_string_lossy()]);
    assert_eq!(policy.secrets, Some(Secrets::Stdin));
    assert_eq!(policy.data_dir.as_deref(), Some(data.to_str().unwrap()));
    assert!(!policy.shell.allow_unsandboxed);
    assert_eq!(policy.shell.network, crate::sandbox::NetworkTier::Off);

    // Read from the login shell by the starter: a Dock start has not got it.
    #[cfg(unix)]
    assert!(
        policy
            .login_path
            .as_deref()
            .is_some_and(|path| path.split(':').any(|entry| entry == test_shell::TOOLS_DIR)),
        "{:?}",
        policy.login_path
    );

    // The person's keys left the environment for the standard input line; the settings stayed.
    assert!(!plan.env.0.contains_key("ANTHROPIC_API_KEY"));
    assert!(!plan.env.0.contains_key("GATEWAY_token"));
    assert_eq!(
        plan.env.0.get("HTTPS_PROXY").map(String::as_str),
        Some("http://proxy:3128")
    );

    let secrets = plan
        .secrets
        .as_ref()
        .expect("the first-party plan holds its keys");

    assert_eq!(
        secrets.0.get("ANTHROPIC_API_KEY").map(String::as_str),
        Some(KEY)
    );
    assert_eq!(
        secrets.0.get("GATEWAY_token").map(String::as_str),
        Some("tok-test-planted")
    );
    assert_eq!(secrets.0.len(), 2);

    // The wider masking list still names every one of them (and the settings the person set too).
    for moved in secrets.0.keys() {
        assert!(plan.secret_names.contains(moved), "{moved}");
    }

    assert!(plan.secret_names.contains(&"HTTPS_PROXY".to_owned()));
    // Debug of the plan never prints a value.
    assert!(!format!("{plan:?}").contains(KEY));

    // The policy follows the settings at plan time.
    state
        .change_settings(|settings| {
            settings.allow_unsandboxed_shell = true;
            settings.set_shell_network(crate::sandbox::NetworkTier::On);

            Ok(())
        })
        .unwrap();

    let plan = state.acp_spawn_plan("neore-2", work.to_str()).unwrap();

    assert!(policy_of(&plan).shell.allow_unsandboxed);
    assert_eq!(
        policy_of(&plan).shell.network,
        crate::sandbox::NetworkTier::On
    );
}

fn set_vars(state: &DeviceState) {
    for (name, value) in [
        ("ANTHROPIC_API_KEY", KEY),
        ("GATEWAY_token", "tok-test-planted"),
        ("HTTPS_PROXY", "http://proxy:3128"),
    ] {
        state
            .acp_update(AcpUpdate::SetEnv {
                agent_key: None,
                name: name.into(),
                value: value.into(),
            })
            .unwrap();
    }
}

#[test]
fn a_probe_of_the_sentinel_has_a_valid_policy_and_the_line_too() {
    let (state, _dir, _data, _work) = with_agent("probe", "neore");

    set_vars(&state);

    let plan = state.acp_spawn_plan("neore", None).unwrap();
    let scratch = crate::acp::probe_scratch(&plan);

    // The probe's folder is the policy's one root, and the keys still travel on the line, however empty.
    assert_eq!(policy_of(&plan).roots, std::slice::from_ref(&plan.cwd));
    assert!(plan.secrets.is_some());

    drop(scratch);
}

#[test]
fn a_replaced_binary_is_refused_at_the_start_and_nothing_is_offered_without_an_entry() {
    let (state, dir, _data, work) = with_agent("replaced", "neore");

    assert!(state.acp_spawn_plan("neore", work.to_str()).is_ok());

    // The file no longer hashes to the manifest.
    fs::write(
        dir.join("bundle").join(host_file(this_machine())),
        b"swapped",
    )
    .unwrap();

    let error = state.acp_spawn_plan("neore", work.to_str()).unwrap_err();

    assert!(error.contains("does not match the checksum"), "{error}");

    // A bundle with no entry for this machine: the agent is not offered.
    let other = if this_machine().contains("windows") {
        "aarch64-apple-darwin"
    } else {
        "x86_64-pc-windows-msvc"
    };
    let bundle = bundle_in(&dir.join("elsewhere"), other, b"x");
    let state = DeviceState::new(&dir.join("data"), Box::new(|_| {}))
        .with_host_bundle(Ok(bundle), crate::install::Root::Home);
    let error = state.acp_spawn_plan("neore", work.to_str()).unwrap_err();

    assert!(error.contains("ships no neore-host"), "{error}");

    // No bundle at all.
    let state = DeviceState::new(&dir.join("data"), Box::new(|_| {}));
    let error = state.acp_spawn_plan("neore", work.to_str()).unwrap_err();

    assert!(error.contains("not available"), "{error}");
}

#[test]
fn another_agent_is_planned_as_before() {
    let (state, _dir, _data, work) = with_agent("other", "neore");

    set_vars(&state);
    state
        .acp_update(update(
            r#"{"op":"saveAgent","key":"plain","label":"Plain","command":"/bin/plain","args":["--acp"]}"#,
        ))
        .unwrap();
    state
        .acp_update(AcpUpdate::Grant {
            agent_key: "plain".into(),
            folder: work.to_string_lossy().into_owned(),
        })
        .unwrap();

    let plan = state.acp_spawn_plan("plain", work.to_str()).unwrap();

    assert!(!plan.first_party);
    assert!(plan.secrets.is_none());
    assert_eq!(plan.args, ["--acp"]);
    assert_eq!(plan.command, "/bin/plain");
    // A person's own agent keeps the environment it chose, keys included.
    assert_eq!(
        plan.env.0.get("ANTHROPIC_API_KEY").map(String::as_str),
        Some(KEY)
    );
}

#[test]
fn the_sentinel_with_other_arguments_is_never_resolved() {
    let (state, _dir, _data, work) = with_agent("not-resolved", "neore");

    // Written straight into the settings, past the writers (a file edited by hand, an older build).
    state
        .change_settings(|settings| {
            settings.acp_agents[0].args = vec!["agent".into(), "--policy".into(), "{}".into()];

            Ok(())
        })
        .unwrap();

    let plan = state.acp_spawn_plan("neore", work.to_str());
    let plan = plan.unwrap();

    assert!(!plan.first_party);
    assert_eq!(plan.command, SENTINEL_COMMAND, "the name is not resolved");
    assert_eq!(plan.args, ["agent", "--policy", "{}"]);
    assert!(plan.secrets.is_none());
}

#[test]
fn keys_that_do_not_fit_the_first_line_stop_the_start_without_naming_one() {
    let (state, _dir, _data, work) = with_agent("too-big", "neore");

    // Each value is within the per-variable limit; together they pass the line's.
    state
        .change_settings(|settings| {
            for index in 0..20 {
                settings.acp_env.0.insert(
                    format!("BIG_{index}_KEY"),
                    "x".repeat(MAX_ENV_VALUE_BYTES.min(8 * 1024)),
                );
            }

            Ok(())
        })
        .unwrap();

    let error = state.acp_spawn_plan("neore", work.to_str()).unwrap_err();

    assert!(error.contains("too large"), "{error}");
    assert!(!error.contains("xxxx"), "{error}");
}

#[test]
fn the_rule_moves_a_subset_of_the_wider_masking_list() {
    let (state, _dir, _data, work) = with_agent("subset", "neore");

    for name in [
        "MY_TOKEN",
        "db_password",
        "SOME_SECRET",
        "API_KEY",
        "KEYBOARD",
        "TOKEN_LIMIT",
    ] {
        state
            .acp_update(AcpUpdate::SetEnv {
                agent_key: Some("neore".into()),
                name: name.into(),
                value: "value-test-planted".into(),
            })
            .unwrap();
    }

    let plan = state.acp_spawn_plan("neore", work.to_str()).unwrap();
    let moved: Vec<&String> = plan.secrets.as_ref().unwrap().0.keys().collect();

    assert_eq!(moved.len(), 4, "{moved:?}");

    for name in &moved {
        assert!(plan.secret_names.contains(name), "{name}");
        assert!(!plan.env.0.contains_key(*name), "{name}");
    }

    // Names the rule does not pick stay where they were.
    assert!(plan.env.0.contains_key("KEYBOARD") && plan.env.0.contains_key("TOKEN_LIMIT"));
}

#[test]
fn every_writer_refuses_the_sentinel_with_other_arguments() {
    let (state, _dir, _data, work) = with_agent("writers", "neore");

    // The writer of the local window.
    for args in [r#"[]"#, r#"["agent","--x"]"#, r#"["--stdio"]"#] {
        let error = state
            .acp_update(update(&format!(
                r#"{{"op":"saveAgent","key":"neore","label":"Neore","command":"@neore-host","args":{args}}}"#
            )))
            .unwrap_err();

        assert!(
            error.contains("takes exactly the argument"),
            "{args}: {error}"
        );
    }

    // The save of the same agent with exactly `["agent"]` still works, and the agent was not changed by the refusals.
    assert!(state
        .acp_update(update(
            r#"{"op":"saveAgent","key":"neore","label":"Neore","command":"@neore-host","args":["agent"]}"#
        ))
        .is_ok());
    assert!(state.acp_spawn_plan("neore", work.to_str()).is_ok());

    // The writers of the two installs end in `commit_install`, which validates the agent it is about to record.
    let mut agent = AcpAgent {
        args: vec!["agent".into(), "--x".into()],
        command: SENTINEL_COMMAND.into(),
        env: EnvVars::default(),
        install: Some(AcpInstall {
            index_integrity: None,
            publisher: "Example".into(),
            registry_env: Vec::new(),
            sha256: "0".repeat(64),
            source: "https://example.com/a".into(),
            tree_sha256: None,
            version: "1.0.0".into(),
        }),
        key: "installed".into(),
        label: "Installed".into(),
    };
    let folder = state.install_root().join("installed").join("1.0.0");

    fs::create_dir_all(&folder).unwrap();

    assert!(state
        .commit_install(&mut agent, &folder, &folder)
        .unwrap_err()
        .contains("takes exactly the argument"));
}

#[test]
fn a_registry_install_writes_a_path_so_it_cannot_make_the_sentinel() {
    test_keychain::install();

    let dir = TestDir::at("acp-first-party-install");

    fs::create_dir_all(&dir).unwrap();

    let state = DeviceState::new(&dir, Box::new(|_| {}));
    let stage = state.acp_install_stage().unwrap();
    let archive = Path::new(&stage).join("download");

    fs::write(&archive, b"agent").unwrap();

    state
        .acp_install(crate::acp_install::InstallRequest {
            archive: archive.to_string_lossy().into_owned(),
            args: vec!["agent".into()],
            cmd: "agent".into(),
            env: BTreeMap::new(),
            format: crate::acp_install::ArchiveFormat::Raw,
            key: "registry".into(),
            label: "Registry".into(),
            publisher: "Example Inc.".into(),
            sha256: to_hex(&Sha256::digest(b"agent")),
            source: "https://example.com/agent".into(),
            version: "1.0.0".into(),
        })
        .unwrap();

    let view = state.acp_view();
    let agent = &view.agents[0];

    assert!(Path::new(&agent.command).is_absolute(), "{}", agent.command);
    assert!(!agent.first_party);
    assert_ne!(agent.command, SENTINEL_COMMAND);
}

#[test]
fn the_view_says_which_agent_is_first_party_so_the_desktop_compares_no_strings() {
    let (state, _dir, _data, work) = with_agent("view", "neore-3");

    state
        .acp_update(update(
            r#"{"op":"saveAgent","key":"plain","label":"Plain","command":"@neore-host","args":["agent"]}"#,
        ))
        .unwrap();
    state
        .acp_update(update(
            r#"{"op":"saveAgent","key":"mine","label":"Mine","command":"/opt/neore-host","args":["agent"]}"#,
        ))
        .unwrap();

    let view = state.acp_view();
    let flags: Vec<(&str, bool)> = view
        .agents
        .iter()
        .map(|agent| (agent.key.as_str(), agent.first_party))
        .collect();

    // The sentinel under any key; a person's own program with the same name is not it.
    assert_eq!(flags, [("neore-3", true), ("plain", true), ("mine", false)]);
    assert!(work.exists());
}

/// The probe folder this thread made last, and whether it is still there.
fn last_probe() -> Option<(PathBuf, bool)> {
    LAST_PROBE.with(|last| {
        last.borrow().clone().map(|folder| {
            let exists = folder.exists();

            (folder, exists)
        })
    })
}

#[test]
fn a_probe_that_cannot_start_leaves_no_scratch_folder_behind() {
    // A binary that does not match the manifest: refused before the probe's folder is made.
    let (state, dir, _data, _work) = with_agent("probe-leak-hash", "neore");

    fs::write(
        dir.join("bundle").join(host_file(this_machine())),
        b"swapped",
    )
    .unwrap();
    LAST_PROBE.with(|last| *last.borrow_mut() = None);
    assert!(state.acp_spawn_plan("neore", None).is_err());
    assert_eq!(
        last_probe(),
        None,
        "a folder was made for a start that could not happen"
    );

    // Keys that do not fit the first line: refused after the folder was made, so the plan removes it again.
    let (state, _dir, _data, _work) = with_agent("probe-leak-keys", "neore");

    state
        .change_settings(|settings| {
            for index in 0..20 {
                settings
                    .acp_env
                    .0
                    .insert(format!("BIG_{index}_KEY"), "x".repeat(8 * 1024));
            }

            Ok(())
        })
        .unwrap();
    LAST_PROBE.with(|last| *last.borrow_mut() = None);
    assert!(state.acp_spawn_plan("neore", None).is_err());

    let (folder, exists) = last_probe().expect("the probe made its folder");

    assert!(!exists, "{} was left behind", folder.display());
}

/// What the main process receives: the flag, the keys to mask and the finished first line, only for the first-party agent.
#[test]
fn the_plan_the_desktop_receives_carries_the_flag_the_keys_and_the_first_line() {
    let (state, _dir, _data, work) = with_agent("wire", "neore");

    set_vars(&state);

    let plan = state.acp_spawn_plan("neore", work.to_str()).unwrap();
    let wire = serde_json::to_value(&plan).unwrap();

    assert_eq!(wire["firstParty"], true);
    assert_eq!(
        wire["secrets"],
        json!({ "ANTHROPIC_API_KEY": KEY, "GATEWAY_token": "tok-test-planted" })
    );
    // One writer of the line's format: Rust. The desktop writes it as it is.
    assert_eq!(
        wire["secretsLine"],
        format!("{}\n", serde_json::to_string(&wire["secrets"]).unwrap())
    );
    assert!(wire["env"].get("ANTHROPIC_API_KEY").is_none());
    assert!(
        !format!("{plan:?}").contains(KEY),
        "a Debug of the plan printed a key"
    );

    // Another agent: no keys, no line.
    state
        .acp_update(update(
            r#"{"op":"saveAgent","key":"plain","label":"Plain","command":"/bin/plain","args":[]}"#,
        ))
        .unwrap();
    state
        .acp_update(AcpUpdate::Grant {
            agent_key: "plain".into(),
            folder: work.to_string_lossy().into_owned(),
        })
        .unwrap();

    let wire = serde_json::to_value(state.acp_spawn_plan("plain", work.to_str()).unwrap()).unwrap();

    assert_eq!(wire["firstParty"], false);
    assert!(wire.get("secrets").is_none() && wire.get("secretsLine").is_none());
}
