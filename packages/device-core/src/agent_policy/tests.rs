use super::*;
use crate::test_dir::TestDir;

fn json(roots: &[&Path]) -> String {
    serde_json::json!({ "roots": roots, "dataDir": null }).to_string()
}

#[test]
fn a_start_names_the_folder_of_saved_sessions_whatever_home_the_person_gives_the_agent() {
    let tmp = absolute("tmp");
    let policy = AgentPolicy {
        roots: vec![tmp],
        data_dir: None,
        ..AgentPolicy::default()
    };
    let chosen = crate::agent_sessions::Folder::at(
        std::path::Path::new(&absolute("chosen")).join("sessions"),
    );
    let mut env = std::collections::BTreeMap::from([
        ("HOME".to_owned(), "/Users/me/agent-home".to_owned()),
        (
            crate::agent_sessions::FOLDER_VARIABLE.to_owned(),
            "/Users/me/elsewhere".to_owned(),
        ),
    ]);

    prepare_with(&[], &mut env, policy.clone(), None, Some(&chosen)).unwrap();

    // The person's HOME stays for the agent's tools; the folder is the starter's, and a value that was already there is replaced.
    assert_eq!(env["HOME"], "/Users/me/agent-home");
    assert_eq!(
        env[crate::agent_sessions::FOLDER_VARIABLE],
        chosen.path().to_string_lossy()
    );

    // A machine that names no folder leaves none, and none left over from the person's list.
    prepare_with(&[], &mut env, policy, None, None).unwrap();

    assert!(!env.contains_key(crate::agent_sessions::FOLDER_VARIABLE));
}

#[test]
fn a_missing_or_doubtful_policy_is_refused() {
    let tmp = absolute("tmp");
    let mut cases = vec![
        "".to_owned(),
        "{}".to_owned(),
        "not json".to_owned(),
        r#"{"roots":[],"dataDir":null}"#.to_owned(),
        r#"{"roots":["relative/dir"],"dataDir":null}"#.to_owned(),
        // A missing dataDir is an error, not a check switched off.
        serde_json::json!({ "roots": [&tmp] }).to_string(),
    ];

    for extra in [
        serde_json::json!({ "extra": 1 }),
        serde_json::json!({ "secrets": "env" }),
        serde_json::json!({ "shell": { "network": "everything" } }),
        serde_json::json!({ "shell": { "unknown": true } }),
    ] {
        let mut policy = serde_json::json!({ "roots": [&tmp], "dataDir": null });

        policy
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        cases.push(policy.to_string());
    }

    // The control: without the extra field the same policy is accepted, so each refusal above is for its extra.
    assert!(AgentPolicy::parse(
        &serde_json::json!({ "roots": [&tmp], "dataDir": null }).to_string()
    )
    .is_ok());

    for text in cases {
        assert!(AgentPolicy::parse(&text).is_err(), "{text}");
    }
}

#[test]
fn the_error_never_quotes_the_policy() {
    let text =
        serde_json::json!({ "roots": [absolute("tmp")], "dataDir": null, "sk-secret-value": 1 })
            .to_string();
    let error = AgentPolicy::parse(&text).unwrap_err();

    assert!(
        error.contains("unknown"),
        "the refusal should be for the unknown field: {error}"
    );
    assert!(!error.contains("sk-secret"), "{error}");
}

/// An absolute path on this platform: `/a` on Unix, `C:\a` on Windows.
fn absolute(name: &str) -> String {
    if cfg!(windows) {
        format!(r"C:\{name}")
    } else {
        format!("/{name}")
    }
}

fn strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|&text| text.to_owned()).collect()
}

#[test]
fn only_the_sentinel_with_exactly_the_agent_argument_is_first_party() {
    assert!(first_party("@neore-host", &strings(&["agent"])));

    for (command, args) in [
        ("@neore-host", strings(&[])),
        ("@neore-host", strings(&["agent", "--policy", "{}"])),
        ("@neore-host", strings(&["agent", "x"])),
        ("@neore-host", strings(&["--stdio"])),
        ("@neore-host", strings(&["Agent"])),
        ("@NEORE-HOST", strings(&["agent"])),
        ("neore-host", strings(&["agent"])),
        ("/opt/neore/neore-host", strings(&["agent"])),
        ("claude", strings(&["agent"])),
    ] {
        assert!(!first_party(command, &args), "{command} {args:?}");
    }
}

#[test]
fn the_secret_rule_names_keys_tokens_secrets_and_passwords_in_any_case() {
    for name in [
        "ANTHROPIC_API_KEY",
        "openai_api_key",
        "NEORE_GATEWAY_TOKEN",
        "My_Secret",
        "DB_PASSWORD",
    ] {
        assert!(is_secret_name(name), "{name}");
    }

    for name in [
        "KEY",
        "PATH",
        "HOME",
        "KEYBOARD",
        "ANTHROPIC_BASE_URL",
        "MODEL",
        "TOKEN_COUNT",
    ] {
        assert!(!is_secret_name(name), "{name}");
    }
}

#[test]
fn the_first_line_is_always_written_and_never_over_the_limit() {
    let mut secrets = std::collections::BTreeMap::new();

    // An empty object is a line too: a start that promised one reads one.
    assert_eq!(preamble_line(&secrets).unwrap(), "{}\n");

    secrets.insert("A_KEY".to_owned(), "sk-test-planted".to_owned());
    assert_eq!(
        preamble_line(&secrets).unwrap(),
        "{\"A_KEY\":\"sk-test-planted\"}\n"
    );

    secrets.insert("B_KEY".to_owned(), "x".repeat(MAX_PREAMBLE_BYTES));

    let error = preamble_line(&secrets).unwrap_err();

    assert!(
        !error.contains("sk-test-planted") && !error.contains("xxxx"),
        "{error}"
    );
}

#[test]
fn the_policy_is_appended_to_the_registered_arguments() {
    let policy = AgentPolicy::parse(&json(&[Path::new(&absolute("work"))])).unwrap();
    let args = with_policy(&strings(&["agent"]), &policy).unwrap();

    assert_eq!(args[..2], strings(&["agent", "--policy"]));
    assert_eq!(args.len(), 3);
    assert_eq!(AgentPolicy::parse(&args[2]).unwrap(), policy);
}

#[test]
fn a_policy_reads_every_field() {
    let (a, b, d) = (absolute("a"), absolute("b"), absolute("d"));
    let login_path = absolute("bin");
    let text = serde_json::json!({
        "roots": [a, b],
        "shell": { "allowUnsandboxed": true, "network": "dependencies" },
        "loginPath": login_path,
        "secrets": "stdin",
        "dataDir": d,
    })
    .to_string();
    let policy = AgentPolicy::parse(&text).unwrap();

    assert_eq!(policy.roots, [a, b]);
    assert!(policy.shell.allow_unsandboxed);
    assert_eq!(policy.shell.network, NetworkTier::Dependencies);
    assert_eq!(policy.login_path.as_deref(), Some(login_path.as_str()));
    assert_eq!(policy.secrets, Some(Secrets::Stdin));
    assert_eq!(policy.data_dir.as_deref(), Some(d.as_str()));
}

#[test]
fn the_agents_tools_ask_for_powershell_where_there_is_a_choice() {
    let dir = TestDir::new("policy-dialect").canonical();
    let resolved = AgentPolicy::parse(&json(&[&dir]))
        .unwrap()
        .resolve()
        .unwrap();

    assert_eq!(
        resolved.confinement.dialect,
        crate::shell::Dialect::PowerShell
    );
    assert_eq!(
        crate::actions::Confinement::default().dialect,
        crate::shell::Dialect::Native,
        "the chat-side tools keep `cmd`"
    );
}

/// `(text, accepted)`: a root or data folder is a whole path, or the policy is refused.
#[cfg(windows)]
#[test]
fn a_policy_takes_whole_windows_paths_only() {
    for (path, accepted) in [
        (r"C:\work", true),
        (r"c:/work", true),
        (r"\\?\C:\work", true),
        (r"\work", false),
        ("C:work", false),
        ("work", false),
        (r"..\work", false),
    ] {
        let text = serde_json::json!({ "roots": [path], "dataDir": null }).to_string();

        assert_eq!(AgentPolicy::parse(&text).is_ok(), accepted, "{path}");
    }
}

/// The app's data folder is judged by its real path: in another letter case, with slashes, through a junction, or in
/// its verbatim or ordinary form, a root that holds it is refused.
#[cfg(windows)]
#[test]
fn every_spelling_of_a_data_folder_inside_a_root_is_refused() {
    let dir = TestDir::new("policy-userdata-windows").canonical();
    let work = dir.join("work");
    let data = work.join("userData");

    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("device.json"), "{}").unwrap();

    let junction = dir.join("jct");
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(crate::winpath::plain(&junction))
        .arg(crate::winpath::plain(&data))
        .output()
        .unwrap();

    assert!(made.status.success(), "mklink /J failed: {made:?}");

    let plain = crate::winpath::plain(&data).to_string_lossy().into_owned();

    for spelling in [
        data.to_string_lossy().into_owned(),
        plain.clone(),
        plain.to_uppercase(),
        plain.to_lowercase(),
        plain.replace('\\', "/"),
        junction.to_string_lossy().into_owned(),
    ] {
        let mut policy = AgentPolicy::parse(&json(&[&work])).unwrap();

        policy.data_dir = Some(spelling.clone());

        assert!(
            policy.resolve().is_err(),
            "a root that holds the data folder was accepted when the folder was spelled {spelling}"
        );
    }

    // A data folder elsewhere is fine, and its settings file is then protected.
    let elsewhere = TestDir::new("policy-userdata-windows-elsewhere").canonical();
    let mut policy = AgentPolicy::parse(&json(&[&work])).unwrap();

    policy.data_dir = Some(elsewhere.to_string_lossy().into_owned());
    assert!(policy.resolve().is_ok());
}

#[test]
fn a_minted_token_goes_on_the_line_and_its_address_into_the_policy() {
    let mut env: std::collections::BTreeMap<String, String> = [
        ("ANTHROPIC_API_KEY", "sk-test-planted"),
        ("NEORE_MODEL_ROUTE", "gateway"),
        // Not a name a person can set (it is reserved), but the starter does not rely on that.
        ("NEORE_GATEWAY_TOKEN", "gk_test_person_set"),
        ("neore_gateway_token", "gk_test_person_lower"),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_owned(), value.to_owned()))
    .collect();
    let policy = AgentPolicy::parse(&json(&[Path::new(&absolute("work"))])).unwrap();
    let gateway = GatewayStart::checked("gk_test_planted", "https://gateway.example").unwrap();
    let prepared = prepare(
        &strings(&["agent"]),
        &mut env,
        policy.clone(),
        Some(&gateway),
    )
    .unwrap();

    assert_eq!(
        prepared.secrets.get(GATEWAY_TOKEN_NAME).map(String::as_str),
        Some("gk_test_planted")
    );
    assert_eq!(prepared.secrets.len(), 2);
    // Not one of the person's own values reached the line or stayed in the environment.
    assert!(!prepared.line.contains("gk_test_person"));
    // (The folder of saved sessions is the starter's own, set by `prepare` itself.)
    assert_eq!(
        env.keys()
            .filter(|name| *name != crate::agent_sessions::FOLDER_VARIABLE)
            .cloned()
            .collect::<Vec<_>>(),
        ["NEORE_MODEL_ROUTE"]
    );
    assert_eq!(
        AgentPolicy::parse(&prepared.args[2])
            .unwrap()
            .gateway_url
            .as_deref(),
        Some("https://gateway.example")
    );
    // Names and sizes only.
    assert!(!format!("{prepared:?}").contains("gk_test"));
    assert!(!format!("{gateway:?}").contains("gk_test"));
}

#[test]
fn without_a_mint_no_token_is_written_and_a_mint_needs_the_route_chosen() {
    let policy = AgentPolicy::parse(&json(&[Path::new(&absolute("work"))])).unwrap();
    let gateway = GatewayStart::checked("gk_test_planted", "https://gateway.example").unwrap();
    let env_of = |pairs: &[(&str, &str)]| -> std::collections::BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    };

    // No mint: a variable under the token's name is dropped, so it cannot stand in for one, and there is no address.
    let mut env = env_of(&[
        ("NEORE_MODEL_ROUTE", "gateway"),
        ("NEORE_GATEWAY_TOKEN", "gk_test_person_set"),
    ]);
    let prepared = prepare(&strings(&["agent"]), &mut env, policy.clone(), None).unwrap();

    assert!(prepared.secrets.is_empty());
    assert_eq!(prepared.line, "{}\n");
    assert_eq!(
        AgentPolicy::parse(&prepared.args[2]).unwrap().gateway_url,
        None
    );

    // A mint for a start whose route was not chosen (or was asked for as anything else) is refused, naming nothing.
    for route in [None, Some("direct"), Some("")] {
        let mut env = env_of(&[]);

        if let Some(route) = route {
            env.insert("NEORE_MODEL_ROUTE".into(), route.into());
        }

        let error = prepare(
            &strings(&["agent"]),
            &mut env,
            policy.clone(),
            Some(&gateway),
        )
        .unwrap_err();

        assert!(!error.contains("gk_test"), "{error}");
    }

    // The control, and the value in any letter case.
    let mut env = env_of(&[("NEORE_MODEL_ROUTE", " Gateway ")]);

    assert!(prepare(
        &strings(&["agent"]),
        &mut env,
        policy.clone(),
        Some(&gateway)
    )
    .is_ok());
}

#[test]
fn a_policy_with_an_address_the_check_would_refuse_is_invalid() {
    let tmp = absolute("tmp");
    let with = |url: &str| {
        serde_json::json!({ "roots": [&tmp], "dataDir": null, "gatewayUrl": url }).to_string()
    };

    assert_eq!(
        AgentPolicy::parse(&with("https://gateway.example"))
            .unwrap()
            .gateway_url
            .as_deref(),
        Some("https://gateway.example")
    );

    for bad in [
        "http://gateway.example",
        "https://gateway.example/",
        "https://a:b@gateway.example",
        "",
    ] {
        assert!(AgentPolicy::parse(&with(bad)).is_err(), "{bad}");
    }
}

#[test]
fn a_folder_that_contains_the_apps_data_folder_is_refused() {
    let dir = TestDir::new("policy-userdata");
    let work = dir.join("work");
    let data = work.join("userData");

    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("device.json"), "{}").unwrap();

    let with_data = |roots: &[&Path], data: &Path| {
        let mut policy = AgentPolicy::parse(&json(roots)).unwrap();

        policy.data_dir = Some(data.to_string_lossy().into_owned());
        policy.resolve()
    };

    // The shared folder holds the data folder: refused. A link to it counts, and so does the folder itself.
    assert!(with_data(&[&work], &data)
        .unwrap_err()
        .contains("data folder"));
    assert!(with_data(&[&data], &data).is_err());

    #[cfg(unix)]
    {
        let link = dir.join("link");

        std::os::unix::fs::symlink(&data, &link).unwrap();
        assert!(with_data(&[&work], &link).is_err());
    }

    // A data folder elsewhere is fine, and its settings file is then protected.
    let elsewhere = TestDir::new("policy-userdata-elsewhere");
    let resolved = with_data(&[&work], &elsewhere.join("")).unwrap();

    assert!(resolved
        .confinement
        .protect_files
        .unwrap()
        .iter()
        .any(|file| file.ends_with("device.json")));
}
