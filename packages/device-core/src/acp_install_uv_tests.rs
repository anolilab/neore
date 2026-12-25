use super::*;
use crate::hmac::to_hex;
use crate::test_dir::TestDir;
use pretty_assertions::assert_eq;
use sha2::{Digest, Sha256};
use std::io::{Cursor, Write};
use std::os::unix::fs::PermissionsExt;

const FILE: &str = "fixture_agent-1.0.0-py3-none-any.whl";
const METADATA: &str = "Metadata-Version: 2.4\nName: Fixture.Agent\nVersion: 1.0.0\nRequires-Dist: httpx>=0.28\n\nSome text: x @ y\n";
const ENTRY_POINTS: &str =
    "[console_scripts]\nfixture-agent = fixture_agent:main\nother = fixture_agent:other\n";
const PROGRAM: &str = "import sys, fixture_agent\nprint(\"program\", sys.argv[1:], sys.flags.isolated, sys.dont_write_bytecode)\n";

fn state(name: &str) -> (DeviceState, TestDir) {
    crate::store::test_keychain::install();

    let dir = TestDir::at(&format!("acp-uv-{name}"));
    fs::create_dir_all(&dir).unwrap();

    (DeviceState::new(&dir, Box::new(|_| {})), dir)
}

fn wheel(metadata: &str, extra: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    let files = [
        ("fixture_agent.py", "NAME = 'fixture'\n"),
        ("fixture_agent-1.0.0.dist-info/METADATA", metadata),
        (
            "fixture_agent-1.0.0.dist-info/entry_points.txt",
            ENTRY_POINTS,
        ),
    ];

    for (name, text) in files.iter().chain(extra) {
        zip.start_file(*name, options).unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }

    zip.finish().unwrap().into_inner()
}

fn executable(path: &Path, text: &str) -> PathBuf {
    fs::write(path, text).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();

    path.to_path_buf()
}

/// A stand-in `uv` that records its arguments and environment and unpacks the wheel as a real one lays it out, so the flow is
/// tested without a network; `then` runs last, in the target folder.
fn fake_uv(dir: &Path, then: &str) -> PathBuf {
    executable(
        &dir.join("uv"),
        &format!(
            "#!/bin/sh\necho \"$@\" > '{log}'\nenv > '{env}'\nfor wheel; do :; done\ntarget=''\nwhile [ $# -gt 0 ]; do [ \"$1\" = --target ] && target=\"$2\"; shift; done\nunzip -q \"$wheel\" -d \"$target\"\nmkdir \"$target/bin\"\ncat > \"$target/bin/fixture-agent\" <<'PY'\n{PROGRAM}PY\ncd \"$target\"\n{then}\n",
            log = dir.join("uv-args.log").display(),
            env = dir.join("uv-env.log").display(),
        ),
    )
}

fn request(state: &DeviceState, dir: &Path, bytes: &[u8], python: &Path) -> UvInstallRequest {
    let archive = Path::new(&state.acp_install_stage().unwrap()).join("download");

    fs::write(&archive, bytes).unwrap();

    UvInstallRequest {
        archive: archive.to_string_lossy().into_owned(),
        args: vec!["--acp".into()],
        env: BTreeMap::new(),
        file_name: FILE.into(),
        key: "fixture".into(),
        label: "Fixture".into(),
        package: "fixture-agent".into(),
        publisher: "Example Inc.".into(),
        python: python.to_string_lossy().into_owned(),
        python_identity: tool_identity(python).unwrap(),
        sha256: to_hex(&Sha256::digest(bytes)),
        source: format!("https://files.pythonhosted.org/packages/aa/bb/{FILE}"),
        uv: dir.join("uv").to_string_lossy().into_owned(),
        uv_identity: tool_identity(&dir.join("uv")).unwrap(),
        version: "1.0.0".into(),
    }
}

/// The state, its folder and a request that installs, over `uv` and a stand-in Python.
fn ready(name: &str, bytes: &[u8]) -> (DeviceState, TestDir, UvInstallRequest) {
    let (state, dir) = state(name);

    fake_uv(&dir, "");

    let python = executable(&dir.join("python3.13"), "#!/bin/sh\n");
    let request = request(&state, &dir, bytes, &python);

    (state, dir, request)
}

fn installed(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir.join("acp-agents/fixture"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .collect()
}

#[test]
fn a_verified_wheel_is_installed_from_wheels_alone_and_pinned_with_its_hashes() {
    let bytes = wheel(METADATA, &[]);
    let (state, dir, request) = ready("install", &bytes);
    let python = request.python.clone();
    let sha256 = request.sha256.clone();

    state.acp_install_uv(request).unwrap();

    let args = fs::read_to_string(dir.join("uv-args.log")).unwrap();

    for flag in [
        "--only-binary :all:",
        "--no-config",
        "--no-sources",
        "--no-python-downloads",
        "--default-index https://pypi.org/simple",
        FILE,
    ] {
        assert!(args.contains(flag), "{flag} in {args}");
    }

    // Built from nothing: `UV_INDEX_URL`, `PYTHONPATH` and the like never reach uv. The shell adds the last three itself.
    let env = fs::read_to_string(dir.join("uv-env.log")).unwrap();
    let names = env.lines().filter_map(|line| line.split_once('='));

    for (name, _) in names {
        assert!(
            ["PATH", "HOME", "TMPDIR", "PWD", "SHLVL", "_"].contains(&name)
                || PASSED_ENV.contains(&name)
                || CERTIFICATE_ENV.contains(&name),
            "{name} reached uv"
        );
    }

    let folders = installed(&dir);
    let agent = state.settings().acp_agents[0].clone();
    let pin = agent.install.clone().unwrap();

    assert_eq!(folders.len(), 1);
    assert!(folders[0]
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("pypi-1.0.0-"));
    assert_eq!(agent.command, python);
    assert_eq!(
        agent.args,
        [
            folders[0].join("launch.py").to_string_lossy().as_ref(),
            "--acp"
        ]
    );
    assert_eq!(pin.index_integrity, Some(format!("sha256:{sha256}")));
    assert_eq!(pin.tree_sha256, Some(tree_hash(&folders[0]).unwrap()));

    // The check before every start is the one every installed package gets.
    let plan = state.acp_spawn_plan("fixture", None).unwrap();

    drop(crate::acp::probe_scratch(&plan));
    fs::write(folders[0].join("packages/fixture_agent.py"), "changed").unwrap();

    assert!(state
        .acp_spawn_plan("fixture", None)
        .unwrap_err()
        .contains("no longer matches the files"));
}

#[test]
fn what_is_not_the_pinned_wheel_is_refused_before_uv_runs_and_nothing_stays() {
    type Change = fn(&mut UvInstallRequest);
    let good = wheel(METADATA, &[]);
    let cases: [(&str, Vec<u8>, Change, &str); 9] = [
        (
            "hash",
            good.clone(),
            |r| r.sha256 = "0".repeat(64),
            "does not match the hash",
        ),
        (
            "no hash",
            good.clone(),
            |r| r.sha256.clear(),
            "no usable SHA-256",
        ),
        (
            "sdist",
            good.clone(),
            |r| r.file_name = "fixture_agent-1.0.0.tar.gz".into(),
            "not a wheel",
        ),
        (
            "other version",
            good.clone(),
            |r| r.file_name = "fixture_agent-1.0.1-py3-none-any.whl".into(),
            "not a wheel",
        ),
        (
            "path in name",
            good.clone(),
            |r| r.file_name = "../fixture_agent-1.0.0-py3-none-any.whl".into(),
            "not a wheel",
        ),
        (
            "uv replaced",
            good.clone(),
            |r| r.uv_identity = "0:0".into(),
            "uv is not the file",
        ),
        (
            "python replaced",
            good,
            |r| r.python_identity = "0:0".into(),
            "Python is not the file",
        ),
        (
            "another package",
            wheel(&METADATA.replace("Fixture.Agent", "other"), &[]),
            |_| {},
            "not the name and version",
        ),
        (
            "address",
            wheel(
                &METADATA.replace("httpx>=0.28", "helper @ git+https://example.org/x"),
                &[],
            ),
            |_| {},
            "depends on helper from an address",
        ),
    ];

    for (name, bytes, change, expected) in cases {
        let (state, dir, mut request) =
            ready(&format!("refuse-{}", name.replace(' ', "-")), &bytes);

        change(&mut request);

        let error = state.acp_install_uv(request).unwrap_err();

        assert!(error.contains(expected), "{name}: {error}");
        assert!(!dir.join("uv-args.log").exists(), "{name}: uv ran");
        assert!(installed(&dir).is_empty(), "{name}: files stayed");
        assert!(state.settings().acp_agents.is_empty(), "{name}: registered");
    }
}

#[test]
fn two_descriptions_in_one_wheel_are_refused() {
    let bytes = wheel(
        METADATA,
        &[("fixture_agent-1.0.0.DIST-INFO/METADATA", METADATA)],
    );
    let (state, _dir, request) = ready("two", &bytes);

    assert!(state
        .acp_install_uv(request)
        .unwrap_err()
        .contains("more than one package"));
}

#[test]
fn a_program_that_is_a_link_or_missing_is_refused() {
    for (name, then) in [
        (
            "link",
            "rm bin/fixture-agent; ln -s /bin/sh bin/fixture-agent",
        ),
        ("missing", "rm bin/fixture-agent"),
    ] {
        let (state, dir, _) = ready(&format!("program-{name}"), &wheel(METADATA, &[]));

        fake_uv(&dir, then);

        let request = request(&state, &dir, &wheel(METADATA, &[]), &dir.join("python3.13"));

        assert!(state
            .acp_install_uv(request)
            .unwrap_err()
            .contains("was not installed"));
        assert!(installed(&dir).is_empty());
    }
}

/// `python3` where this system keeps it, if it has one that runs.
fn real_python() -> Option<PathBuf> {
    let output = Command::new("python3")
        .args(["-I", "-c", "import sys; print(sys.executable)"])
        .output()
        .ok()
        .filter(|output| output.status.success())?;

    Some(PathBuf::from(
        String::from_utf8(output.stdout).ok()?.trim().to_owned(),
    ))
}

#[test]
fn the_launcher_runs_only_what_was_installed_and_leaves_the_folder_as_it_was_hashed() {
    let Some(python) = real_python() else {
        assert!(std::env::var_os("CI").is_none(), "CI has a python3");

        return;
    };
    let (state, dir) = state("launch");

    fake_uv(&dir, "");

    let request = request(&state, &dir, &wheel(METADATA, &[]), &python);

    state.acp_install_uv(request).unwrap();

    // A module of the same name where Python would look first without the launcher's flags.
    let planted = dir.join("planted");

    fs::create_dir(&planted).unwrap();
    fs::write(
        planted.join("fixture_agent.py"),
        "raise SystemExit('planted')",
    )
    .unwrap();

    let agent = state.settings().acp_agents[0].clone();
    let output = Command::new(&agent.command)
        .args(&agent.args)
        .current_dir(&planted)
        .env("PYTHONPATH", &planted)
        .output()
        .unwrap();

    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "program ['--acp'] 1 True\n",
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );

    let plan = state.acp_spawn_plan("fixture", None).unwrap();

    drop(crate::acp::probe_scratch(&plan));
}

/// The one published `uvx` agent that starts, through the real uv and index: `cargo test --lib a_real_uv_install -- --ignored`.
#[test]
#[ignore = "downloads some 300 MB from the Python Package Index"]
fn a_real_uv_install_starts_and_still_matches_its_hash() {
    let run = |program: &str, args: &[&str]| {
        let output = Command::new(program).args(args).output().unwrap();

        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    let (state, dir) = state("real");
    let uv = PathBuf::from(run("which", &["uv"]));
    let python = PathBuf::from(run(
        &uv.to_string_lossy(),
        &[
            "python",
            "find",
            "--no-python-downloads",
            "--no-project",
            "--system",
            ">=3.12,<3.16",
        ],
    ));
    let file = "fast_agent_acp-0.10.66-py3-none-any.whl";
    let source = format!("https://files.pythonhosted.org/packages/2a/86/5a2c652a569f0a6e416530582cbd44972a28b486cec9d7ba3f941d04e42f/{file}");
    let bytes = Command::new("curl")
        .args(["-sf", &source])
        .output()
        .unwrap()
        .stdout;

    fake_uv(&dir, "");

    let mut request = request(&state, &dir, &bytes, &python);

    request.args = vec!["-x".into()];
    request.file_name = file.into();
    request.package = "fast-agent-acp".into();
    request.source = source;
    request.uv = uv.to_string_lossy().into_owned();
    request.uv_identity = tool_identity(&uv).unwrap();
    request.version = "0.10.66".into();
    state.acp_install_uv(request).unwrap();

    let agent = state.settings().acp_agents[0].clone();
    let mut child = Command::new(&agent.command)
        .args(&agent.args)
        .current_dir(&*dir)
        .env("HOME", &*dir)
        .env("FAST_AGENT_MODEL", "codexplan")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();

    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(b"{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"initialize\",\"params\":{\"protocolVersion\":1,\"clientCapabilities\":{}}}\n")
        .unwrap();

    let mut answer = String::new();

    std::io::BufRead::read_line(
        &mut std::io::BufReader::new(child.stdout.take().unwrap()),
        &mut answer,
    )
    .unwrap();
    child.kill().unwrap();
    child.wait().unwrap();

    assert!(answer.contains("\"agentInfo\""), "{answer}");
    drop(crate::acp::probe_scratch(
        &state.acp_spawn_plan("fixture", None).unwrap(),
    ));
}
