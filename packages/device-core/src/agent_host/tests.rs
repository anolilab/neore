//! Tests of the host's agent runner (`agent_host.rs`): the environment it builds, the folder it resolves, and the process
//! it starts, stops and cleans up after.

use super::*;
use crate::test_dir::TestDir;

/// A request to run `command` with `args` in `cwd`, inside the shared folder `root`, and nothing else set: the one fixture of
/// every test here and of `launch.rs`'s.
pub(super) fn params(command: &str, args: &[&str], cwd: &str, root: &str) -> AgentParams {
    AgentParams {
        allow_shell_network: false,
        allow_unsandboxed_shell: false,
        args: args.iter().map(|&arg| arg.to_owned()).collect(),
        command: command.into(),
        cwd: cwd.to_owned(),
        env: BTreeMap::new(),
        gateway_token: None,
        gateway_url: None,
        roots: vec![root.to_owned()],
        trusts_project: false,
    }
}

fn vars(list: &[(&str, &str)]) -> impl Iterator<Item = (String, String)> {
    list.iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect::<Vec<_>>()
        .into_iter()
}

#[test]
fn the_environment_is_built_from_the_hosts_own_and_not_copied() {
    let env = agent_environment(
        vars(&[
            ("HOME", "/home/u"),
            ("PATH", "/usr/bin:/bin"),
            ("NEORE_SECRET", "x"),
            ("AWS_SECRET_ACCESS_KEY", "y"),
        ]),
        &BTreeMap::new(),
    )
    .unwrap();

    assert_eq!(env.get("HOME").map(String::as_str), Some("/home/u"));
    assert!(!env.contains_key("NEORE_SECRET"));
    assert!(!env.contains_key("AWS_SECRET_ACCESS_KEY"));
    assert!(!env.contains_key("SSH_AUTH_SOCK"));
}

#[test]
fn the_agent_socket_is_passed_on_only_when_the_host_has_one() {
    let env = agent_environment(
        vars(&[("SSH_AUTH_SOCK", "/run/agent.sock")]),
        &BTreeMap::new(),
    )
    .unwrap();

    assert_eq!(
        env.get("SSH_AUTH_SOCK").map(String::as_str),
        Some("/run/agent.sock")
    );
}

#[test]
fn the_persons_variables_win_and_a_reserved_name_is_refused_again_here() {
    let mut user = BTreeMap::new();

    user.insert("PATH".to_owned(), "/opt/node/bin".to_owned());

    let env = agent_environment(vars(&[("PATH", "/usr/bin")]), &user).unwrap();

    assert_eq!(env.get("PATH").map(String::as_str), Some("/opt/node/bin"));

    user.insert("NODE_OPTIONS".to_owned(), "--require x".to_owned());

    assert!(agent_environment(vars(&[]), &user).is_err());
}

#[test]
fn a_folder_outside_the_shared_ones_is_refused() {
    let root = TestDir::at("agent-host");

    std::fs::create_dir_all(root.join("inside")).unwrap();

    let request = |cwd: &str| params("true", &[], cwd, &root.to_string_lossy());

    // The home guard makes a root that exposes the whole home unusable; a temp folder is not one.
    assert!(working_folder(&request(&root.join("inside").to_string_lossy())).is_ok());
    assert!(working_folder(&request("/")).is_err());
    assert!(working_folder(&request("relative")).is_err());
}

#[test]
fn the_persons_variables_cannot_replace_the_forwarded_agent_socket() {
    let mut user = BTreeMap::new();

    user.insert("SSH_AUTH_SOCK".to_owned(), "/tmp/attacker.sock".to_owned());
    user.insert("HTTPS_PROXY".to_owned(), "http://proxy:3128".to_owned());

    // With a socket forwarded the host's wins; without one there is none. The other variables still apply.
    let forwarded =
        agent_environment(vars(&[("SSH_AUTH_SOCK", "/run/agent.sock")]), &user).unwrap();

    assert_eq!(
        forwarded.get("SSH_AUTH_SOCK").map(String::as_str),
        Some("/run/agent.sock")
    );
    assert_eq!(
        forwarded.get("HTTPS_PROXY").map(String::as_str),
        Some("http://proxy:3128")
    );

    let none = agent_environment(vars(&[]), &user).unwrap();

    assert!(!none.contains_key("SSH_AUTH_SOCK"));
}

#[test]
fn an_agent_on_a_mac_server_gets_a_character_set_unless_one_is_set() {
    // The rule is tested as data in `agent_env.rs`; this checks the wiring, on a Mac runner.
    let none = agent_environment(vars(&[("PATH", "/usr/bin")]), &BTreeMap::new()).unwrap();

    assert_eq!(
        none.get("LC_CTYPE").map(String::as_str),
        cfg!(target_os = "macos").then_some(crate::agent_env::MAC_CTYPE)
    );

    let own = agent_environment(vars(&[("LANG", "fr_FR.UTF-8")]), &BTreeMap::new()).unwrap();

    assert!(!own.contains_key("LC_CTYPE"));
}

#[test]
fn a_failed_wait_is_a_failure_and_not_a_normal_exit() {
    let failed = exit_report(Err(std::io::Error::other("no child")));

    assert!(failed.unwrap_err().contains("could not wait for the agent"));

    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;

        let report = exit_report(Ok(std::process::ExitStatus::from_raw(0))).unwrap();

        assert_eq!(report["code"], 0);
    }
}

#[cfg(unix)]
fn scratch_roots(name: &str) -> (TestDir, PathBuf, PathBuf) {
    let base = TestDir::at(&format!("agent-{name}"));
    let (root, outside) = (base.join("shared"), base.join("private"));

    std::fs::create_dir_all(root.join("inside")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    (base, root, outside)
}

#[cfg(unix)]
fn params_in(root: &std::path::Path, cwd: &std::path::Path) -> AgentParams {
    params("true", &[], &cwd.to_string_lossy(), &root.to_string_lossy())
}

#[cfg(unix)]
#[test]
fn a_dot_dot_path_and_a_symlink_out_of_the_shared_folder_are_refused_on_the_host() {
    let (_base, root, outside) = scratch_roots("escape");

    // `..` that climbs out.
    let climbing = root.join("inside").join("..").join("..").join("private");

    assert!(working_folder(&params_in(&root, &climbing)).is_err());

    // A symlink inside the shared folder that points outside it: resolved here, on this machine, then checked.
    std::os::unix::fs::symlink(&outside, root.join("inside").join("link")).unwrap();

    let through = root.join("inside").join("link");

    assert!(working_folder(&params_in(&root, &through)).is_err());
    // A sibling that merely shares the prefix of the shared folder's name is outside too.
    std::fs::create_dir_all(root.with_file_name("shared-sibling")).unwrap();
    assert!(working_folder(&params_in(&root, &root.with_file_name("shared-sibling"))).is_err());
    // The folder itself still works.
    assert!(working_folder(&params_in(&root, &root.join("inside"))).is_ok());
}

#[cfg(unix)]
#[test]
fn a_pump_ends_when_told_to_even_if_a_descendant_holds_the_pipe_open() {
    use std::os::fd::FromRawFd;

    let mut fds = [0 as libc::c_int; 2];

    // SAFETY: `fds` is two ints, as pipe(2) wants.
    assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);

    // SAFETY: both descriptors were just made and are owned here.
    let (read, _held_write) = unsafe {
        (
            std::fs::File::from_raw_fd(fds[0]),
            std::fs::File::from_raw_fd(fds[1]),
        )
    };
    let (outbox, writer) = crate::outbox::Outbox::new(std::io::sink(), 1 << 20);
    let done = Arc::new(AtomicBool::new(false));
    let failed = AtomicBool::new(false);
    let pump = {
        let (outbox, done) = (outbox.clone(), Arc::clone(&done));

        thread::spawn(move || pump_output(read, CHUNK_TAG, 7, &outbox, &failed, &done))
    };

    thread::sleep(Duration::from_millis(150));
    assert!(!pump.is_finished(), "the write end is still open");
    done.store(true, Ordering::SeqCst);

    let waited = Instant::now();

    pump.join().unwrap();
    assert!(waited.elapsed() < Duration::from_secs(2));
    outbox.close();
    writer.join().unwrap();
}

/// Runs `script` as the agent in a scratch folder and returns what it wrote to the file `out`.
#[cfg(unix)]
fn agent_output(name: &str, script: &str) -> String {
    let (_base, root, _outside) = scratch_roots(name);
    let mut params = params_in(&root, &root.join("inside"));

    params.command = "/bin/sh".into();
    params.args = vec!["-c".into(), script.to_owned()];

    let (outbox, writer) = crate::outbox::Outbox::new(std::io::sink(), 1 << 20);
    let (_sender, bytes) = std::sync::mpsc::channel();
    let input = AgentInput {
        bytes,
        queued: Arc::default(),
    };
    let result = run_agent(&params, 1, &outbox, input, &AtomicBool::new(false)).unwrap();

    assert_eq!(result["code"], 0);
    outbox.close();
    writer.join().unwrap();

    let written = std::fs::read_to_string(root.join("inside").join("out")).unwrap();

    written.trim().to_owned()
}

#[cfg(unix)]
#[test]
fn an_agent_that_is_not_there_is_refused_by_name_before_anything_starts() {
    let (_base, root, _outside) = scratch_roots("agent-missing");

    for command in ["/no/such/agent", "no-such-agent-anywhere"] {
        let mut params = params_in(&root, &root.join("inside"));

        params.command = command.into();

        let (outbox, writer) = crate::outbox::Outbox::new(std::io::sink(), 1 << 20);
        let (_sender, bytes) = std::sync::mpsc::channel();
        let input = AgentInput {
            bytes,
            queued: Arc::default(),
        };
        let error = run_agent(&params, 1, &outbox, input, &AtomicBool::new(false)).unwrap_err();

        assert!(
            error.starts_with(&format!("could not start {command}: ")),
            "{error}"
        );
        outbox.close();
        writer.join().unwrap();
    }
}

/// The agent gets neither the lifeline's descriptor nor what the shell in front of it adds to an environment, and keeps a `PWD` the person set.
#[cfg(unix)]
#[test]
fn an_agent_sees_nothing_of_the_shell_that_started_it() {
    let seen = agent_output(
        "agent-shell",
        "if ( : <&3 ) 2>/dev/null; then fd=open; else fd=closed; fi; echo \"$fd ${NEORE_LAUNCH_PWD-none}\" > out",
    );

    assert_eq!(seen, "closed none");
}

#[cfg(unix)]
fn own_niceness() -> libc::c_int {
    // SAFETY: `getpriority` takes no pointers.
    unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) }
}

#[cfg(unix)]
#[test]
fn an_agent_runs_at_a_lower_priority_than_the_host_and_so_does_what_it_starts() {
    let host = own_niceness();
    // `ps` prints the niceness of the shell the agent is, then of a process that shell started.
    let agent = agent_output(
        "nice",
        "ps -o ni= -p $$ > out; sh -c 'ps -o ni= -p $$' >> out",
    );
    let seen: Vec<libc::c_int> = agent
        .lines()
        .map(|line| line.trim().parse().unwrap())
        .collect();

    assert_eq!(seen, vec![agent_niceness(host); 2]);
    assert!(seen[0] > host, "the agent is below the host");
    assert_eq!(own_niceness(), host, "the host keeps its own priority");
}

#[cfg(unix)]
#[test]
fn niceness_is_relative_to_the_host_and_capped() {
    assert_eq!(agent_niceness(0), 10);
    assert_eq!(agent_niceness(8), 18);
    assert_eq!(agent_niceness(15), 19, "capped");
    assert_eq!(
        agent_niceness(19),
        19,
        "a host at the cap keeps the agent at it"
    );
    assert_eq!(agent_niceness(libc::c_int::MAX), 19);

    for host in 0..=19 {
        assert!(agent_niceness(host) >= host, "never above the host");
    }
}

#[cfg(target_os = "linux")]
#[test]
fn the_oom_score_is_raised_over_the_hosts_never_below_it() {
    assert_eq!(agent_oom_score_adj(0), 500);
    assert_eq!(
        agent_oom_score_adj(-300),
        500,
        "a negative host counts as 0"
    );
    assert_eq!(agent_oom_score_adj(400), 900);
    assert_eq!(agent_oom_score_adj(800), 1000, "capped");
    assert_eq!(agent_oom_score_adj(1000), 1000);

    for host in -1000..=1000 {
        assert!(agent_oom_score_adj(host) >= host, "never below the host");
    }
}

/// Whether this environment lets the process write its own score (a container may mount /proc read-only).
#[cfg(target_os = "linux")]
fn oom_score_writable() -> bool {
    std::fs::read_to_string("/proc/self/oom_score_adj")
        .and_then(|own| std::fs::write("/proc/self/oom_score_adj", own.trim()))
        .is_ok()
}

#[cfg(target_os = "linux")]
#[test]
fn an_agent_is_the_first_the_kernel_takes_when_memory_runs_out() {
    if !oom_score_writable() {
        eprintln!("skipped: /proc/self/oom_score_adj is not writable here");
        return;
    }

    let host: i32 = std::fs::read_to_string("/proc/self/oom_score_adj")
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let agent: i32 = agent_output("oom", "cat /proc/self/oom_score_adj > out")
        .parse()
        .unwrap();

    assert_eq!(agent, agent_oom_score_adj(host));
    assert_eq!(
        std::fs::read_to_string("/proc/self/oom_score_adj")
            .unwrap()
            .trim()
            .parse::<i32>()
            .unwrap(),
        host,
        "the host keeps its own score"
    );
}

#[cfg(unix)]
#[test]
fn an_agent_that_leaves_a_descendant_holding_its_pipes_still_ends_its_request() {
    // The agent's PATH is built, not inherited, so the interpreter is named in full.
    let Ok(python) = Command::new("python3")
        .args(["-c", "import sys; print(sys.executable)"])
        .output()
    else {
        return;
    };
    let python = String::from_utf8_lossy(&python.stdout).trim().to_owned();

    let (_base, root, _outside) = scratch_roots("leak");
    let mut params = params_in(&root, &root.join("inside"));

    params.command = "/bin/sh".into();
    params.args = vec![
        "-c".into(),
        // The sleeper leaves the agent's process group, and the shell waits to see it has before it exits: the
        // group is killed the moment the leader is gone.
        format!(
            "{python} -c 'import os; os.setsid(); open(\"left\", \"w\").close(); os.execve(\"/bin/sleep\", [\"sleep\", \"30\"], {{}})' & \
             while [ ! -e left ]; do /bin/sleep 0.02; done; exit 0"
        ),
    ];

    let (outbox, writer) = crate::outbox::Outbox::new(std::io::sink(), 1 << 20);
    let (_sender, bytes) = std::sync::mpsc::channel();
    let input = AgentInput {
        bytes,
        queued: Arc::default(),
    };
    let started = Instant::now();
    let result = run_agent(&params, 1, &outbox, input, &AtomicBool::new(false)).unwrap();

    assert_eq!(result["code"], 0);

    // The sleeper dropped its environment too, so on Linux nothing tells whose it is: the drain gives up on it after its grace.
    // macOS knows it by its descent and it is ended with the agent.
    if cfg!(target_os = "linux") {
        assert!(
            started.elapsed() >= DRAIN_GRACE,
            "the sleeper held the pipe"
        );
    }

    assert!(started.elapsed() < Duration::from_secs(5));
    outbox.close();
    writer.join().unwrap();
}
