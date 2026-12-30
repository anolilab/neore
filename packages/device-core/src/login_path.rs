//! The `PATH` of the person's login shell, for the coding agents.
//!
//! An app started from the Dock, or a host started by `sshd`, does not have the `PATH` the person's terminal has, so the
//! tools the agent's commands look for (node, cargo, brew's) would not be found. **The side that starts the agent reads
//! it, never the agent**: the core at plan time on a computer, `neore-host` at agent start on a server.
//!
//! The shell is the one in the account database, not `$SHELL` (unset on a server). It runs detached, as a login and
//! interactive shell, from the home folder, with standard input closed and a time limit, and prints a fixed marker line
//! followed by `printenv PATH` (`printenv`, not `echo`: fish joins `PATH` with spaces under `echo`), and the same for the socket of the person's
//! ssh agent, which only an agent they let use it is given ([`agent_socket`]). The rc files print
//! to standard output too, so only the text after the last marker is taken. On a timeout or any failure there is no
//! answer and the caller keeps the `PATH` it has. Nothing is read on Windows.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::Duration;

/// How long the shell may take.
#[cfg(unix)]
const TIMEOUT: Duration = Duration::from_secs(5);

/// Printed before the `PATH`, so what the rc files print is told apart from it.
#[cfg(unix)]
const MARKER: &str = "NEORE_LOGIN_PATH:";

/// Printed before the ssh agent's socket, which many people set in their rc files (1Password, Secretive, `gpg-agent`).
#[cfg(unix)]
const SOCKET_MARKER: &str = "NEORE_LOGIN_SSH:";

/// Around all its variables, which come last: they may be more than is read.
#[cfg(unix)]
const VARIABLES_MARKER: &str = "NEORE_LOGIN_ENV:";
#[cfg(unix)]
const END_MARKER: &str = "NEORE_LOGIN_END:";

/// The most of its output that is read: a `PATH` is short.
#[cfg(unix)]
const MAX_OUTPUT_BYTES: u64 = 64 * 1024;

/// What the login shell says: its `PATH`, the ssh agent its rc files name, and what git is told there.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LoginShell {
    /// The variables git goes by ([`crate::request_rules::counts`]); `None` where not all could be read.
    pub git: Option<BTreeMap<String, String>>,
    pub path: Option<String>,
    pub ssh_auth_sock: Option<String>,
}

/// The login shell's answer for this account, empty where it cannot be read. Cached for the run: the first answer is kept, and a failure is
/// not retried.
#[cfg(not(any(test, feature = "test-support")))]
fn login_shell() -> LoginShell {
    static CACHE: std::sync::OnceLock<LoginShell> = std::sync::OnceLock::new();

    CACHE
        .get_or_init(|| {
            account_shell()
                .and_then(|(shell, home)| read_from(&shell, &home))
                .unwrap_or_default()
        })
        .clone()
}

/// A test never runs the real person's shell: it names a stand-in ([`test_shell`]), or gets no answer.
#[cfg(any(test, feature = "test-support"))]
fn login_shell() -> LoginShell {
    let home = std::env::var_os("HOME").map_or_else(|| std::path::PathBuf::from("/"), Into::into);

    test_shell::get()
        .and_then(|shell| read_from(&shell, &home))
        .unwrap_or_default()
}

/// The login shell's `PATH` for this account, or `None` where it cannot be read.
pub fn login_path() -> Option<String> {
    login_shell().path
}

/// What the person's terminals tell git in their variables, one entry for each way a terminal starts their shell, or `None` where one could not be asked. The first answer
/// of the run, as every other here: what they change in their rc files later counts once the app starts again.
#[cfg(all(unix, not(any(test, feature = "test-support"))))]
pub fn git_environments() -> Option<Vec<BTreeMap<String, String>>> {
    static CACHE: std::sync::OnceLock<Option<Vec<BTreeMap<String, String>>>> =
        std::sync::OnceLock::new();

    CACHE
        .get_or_init(|| {
            let (shell, home) = account_shell()?;

            with_other_start(login_shell().git?, &shell, &home)
        })
        .clone()
}

#[cfg(all(unix, any(test, feature = "test-support")))]
pub fn git_environments() -> Option<Vec<BTreeMap<String, String>>> {
    login_shell().git.map(|git| vec![git])
}

/// Bash reads other files as a login shell (a terminal on a Mac, `ssh`) than without that (a terminal on Linux), and neither the other's unless one names it. Other shells read
/// as a login shell all they read without.
#[cfg(unix)]
#[cfg_attr(any(test, feature = "test-support"), allow(dead_code))]
fn with_other_start(
    login: BTreeMap<String, String>,
    shell: &Path,
    home: &Path,
) -> Option<Vec<BTreeMap<String, String>>> {
    if shell.file_name().is_none_or(|name| name != "bash") {
        return Some(vec![login]);
    }

    Some(vec![login, read_as(&["-i"], shell, home)?.git?])
}

/// Windows gives this process the variables a terminal has.
#[cfg(all(not(unix), not(any(test, feature = "test-support"))))]
pub fn git_environments() -> Option<Vec<BTreeMap<String, String>>> {
    Some(vec![std::env::vars_os()
        .map(|(name, value)| {
            (
                name.to_string_lossy().to_uppercase(),
                value.to_string_lossy().into_owned(),
            )
        })
        .filter(|(name, _)| crate::request_rules::counts(name))
        .collect()])
}

/// Not those of whoever runs the test.
#[cfg(all(not(unix), any(test, feature = "test-support")))]
pub fn git_environments() -> Option<Vec<BTreeMap<String, String>>> {
    Some(vec![BTreeMap::new()])
}

/// The socket of the person's ssh agent, for a coding agent they let use it: the one this process has, unless that is the empty default macOS
/// gives every app (`com.apple.launchd…`) and the login shell names another; else the login shell's. Only a socket that is there.
pub fn agent_socket() -> Option<String> {
    choose_socket(std::env::var("SSH_AUTH_SOCK").ok(), || {
        login_shell().ssh_auth_sock
    })
}

fn choose_socket(own: Option<String>, login: impl FnOnce() -> Option<String>) -> Option<String> {
    let is_default = |socket: &str| socket.contains("com.apple.launchd.");

    match own.filter(|socket| is_socket(socket)) {
        Some(own) if !is_default(&own) => Some(own),
        own => login().filter(|socket| is_socket(socket)).or(own),
    }
}

#[cfg(unix)]
fn is_socket(path: &str) -> bool {
    use std::os::unix::fs::FileTypeExt;

    Path::new(path).is_absolute()
        && std::fs::metadata(path).is_ok_and(|meta| meta.file_type().is_socket())
}

#[cfg(not(unix))]
fn is_socket(_path: &str) -> bool {
    false
}

/// Gives an agent that is not Neore's own (which gets the answer in its policy) the `PATH` the person's terminal has: the login shell's
/// entries, then those `env` had and it does not name, all absolute and none inside `folder`, where the agent works
/// ([`clean_path`](crate::agent_policy::clean_path)): the agent's command and its tools are looked up there, and the folder must not
/// answer for them. Without an answer from the shell `env` stays as it is.
///
/// Not for an agent whose `PATH` the person set: theirs is the last word.
pub fn extend_path(env: &mut BTreeMap<String, String>, folder: &Path, login: Option<String>) {
    let Some(login) = login else {
        return;
    };
    let mut entries: Vec<PathBuf> = std::env::split_paths(&OsString::from(login)).collect();

    for entry in std::env::split_paths(&OsString::from(
        env.get("PATH").cloned().unwrap_or_default(),
    )) {
        if !entries.contains(&entry) {
            entries.push(entry);
        }
    }

    let Ok(joined) = std::env::join_paths(entries) else {
        return;
    };

    if let Ok(path) =
        crate::agent_policy::clean_path(&joined, &[folder.to_path_buf()]).into_string()
    {
        env.insert("PATH".to_owned(), path);
    }
}

/// The account's shell and home folder, from the account database.
#[cfg(unix)]
#[cfg_attr(any(test, feature = "test-support"), allow(dead_code))]
fn account_shell() -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;

    let mut buffer = vec![0u8; 16 * 1024];
    // SAFETY: `passwd` is plain data; `getpwuid_r` fills it and the buffer, which both outlive the reads below.
    let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: every pointer is to memory this function owns, the length is the buffer's.
    let status = unsafe {
        libc::getpwuid_r(
            libc::getuid(),
            &mut entry,
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            &mut found,
        )
    };

    if status != 0 || found.is_null() || entry.pw_shell.is_null() || entry.pw_dir.is_null() {
        return None;
    }

    // SAFETY: both are NUL-terminated strings inside `buffer`, valid until it is dropped.
    let (shell, home) = unsafe { (CStr::from_ptr(entry.pw_shell), CStr::from_ptr(entry.pw_dir)) };

    Some((
        std::path::PathBuf::from(std::ffi::OsStr::from_bytes(shell.to_bytes())),
        std::path::PathBuf::from(std::ffi::OsStr::from_bytes(home.to_bytes())),
    ))
}

#[cfg(not(unix))]
#[cfg_attr(any(test, feature = "test-support"), allow(dead_code))]
fn account_shell() -> Option<(std::path::PathBuf, std::path::PathBuf)> {
    None
}

/// The text after the last line in `stdout` that begins with `marker`, or `None` when there is none.
#[cfg(unix)]
fn after_marker(stdout: &str, marker: &str) -> Option<String> {
    let text = stdout
        .lines()
        .rev()
        .find_map(|line| line.trim_end().strip_prefix(marker))?
        .trim();

    (!text.is_empty() && !text.contains('\0')).then(|| text.to_owned())
}

/// The variables git goes by, from what `env` printed between the last two markers. A value can go over several lines: what does not begin a variable goes on with the
/// one before. A line in a value can also look like a variable: `None` where one git goes by comes twice, since nobody can say then which it is.
#[cfg(unix)]
fn git_variables(stdout: &str) -> Option<BTreeMap<String, String>> {
    let (rest, _) = stdout.rsplit_once(&format!("\n{END_MARKER}"))?;
    let (_, printed) = rest.rsplit_once(&format!("\n{VARIABLES_MARKER}\n"))?;
    let mut found: Vec<(&str, String)> = Vec::new();

    for line in printed.lines() {
        let begun = line.split_once('=').filter(|(name, _)| {
            name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        });

        match (begun, found.last_mut()) {
            (Some((name, value)), _) => found.push((name, value.to_owned())),
            (None, Some((_, value))) => {
                value.push('\n');
                value.push_str(line);
            }
            (None, None) => {}
        }
    }

    let mut variables = BTreeMap::new();

    for (name, value) in found {
        if crate::request_rules::counts(name) && variables.insert(name.to_owned(), value).is_some()
        {
            return None;
        }
    }

    Some(variables)
}

/// Runs `shell` as a login, interactive shell in `home` and returns its `PATH` and its ssh agent's socket. The shell gets this process's own
/// environment, which on a Dock start is bare: what it reads from its rc files is the point.
///
/// The shell is a session leader of its own (`setsid`: no controlling terminal to stall on), and standard output is read
/// by a thread that is never waited for to the end: an rc file can start a background job that keeps the pipe open long
/// after the shell is gone, and neither it nor the shell may hold the caller (or every later start behind the cache).
/// The answer is what had arrived when the shell exited (plus a moment for the last bytes), or nothing at the time limit.
///
/// **Known limit:** a job an rc file starts under job control (an interactive shell has it) gets a process group of its
/// own and is not ended with the shell's, so the reader thread and the job can outlive this call; a job without job
/// control is in the shell's group and goes with it.
#[cfg(unix)]
pub fn read_from(shell: &Path, home: &Path) -> Option<LoginShell> {
    read_as(&["-l", "-i"], shell, home)
}

/// The same of a shell that is started with these switches.
#[cfg(unix)]
fn read_as(start: &[&str], shell: &Path, home: &Path) -> Option<LoginShell> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Instant;

    /// How long the last bytes may take to arrive once the shell has exited.
    const LAST_BYTES: Duration = Duration::from_millis(300);

    // `printenv`, after the marker, on its own line: fish and others print `PATH` as one colon-separated line there.
    // An unset socket prints nothing, and its marker then stands alone on its line.
    let script = format!(
        "printf '\\n{SOCKET_MARKER}'; printenv SSH_AUTH_SOCK; printf '\\n{MARKER}'; printenv PATH; \
         printf '\\n{VARIABLES_MARKER}\\n'; env; printf '\\n{END_MARKER}\\n'"
    );
    let mut command = Command::new(shell);

    command
        .args(start)
        .args(["-c", &script])
        // Its rc files start programs of the person's (an agent, a multiplexer) that would keep `APPIMAGE` and take the app's file for their own.
        .env_remove(crate::shell::APP_IMAGE)
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    // SAFETY: `setsid` is async-signal-safe and takes no pointers, which is all that may run between fork and exec.
    unsafe {
        command.pre_exec(|| {
            libc::setsid();

            Ok(())
        });
    }

    let mut child = command.spawn().ok()?;
    let pid = child.id();
    let mut pipe = child.stdout.take()?;
    let (sender, chunks) = mpsc::channel::<Vec<u8>>();

    // Detached: it ends when every holder of the pipe has closed it, which a background job may delay for a long time.
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        let mut total = 0u64;

        while let Ok(read) = pipe.read(&mut buffer) {
            total += read as u64;

            if read == 0
                || total > MAX_OUTPUT_BYTES
                || sender.send(buffer[..read].to_vec()).is_err()
            {
                break;
            }
        }
    });

    let started = Instant::now();
    let mut output = Vec::new();
    let mut exited_at: Option<Instant> = None;

    let answered = loop {
        while let Ok(chunk) = chunks.try_recv() {
            output.extend(chunk);
        }

        match exited_at {
            Some(at) if at.elapsed() >= LAST_BYTES => break true,
            Some(_) => {}
            None => match child.try_wait() {
                Ok(Some(_)) => exited_at = Some(Instant::now()),
                Ok(None) if started.elapsed() < TIMEOUT => {}
                _ => break false,
            },
        }

        std::thread::sleep(Duration::from_millis(10));
    };

    // What the shell started in its own group goes; a job that left it (job control) is not ours to find.
    // SAFETY: plain syscall; the group is the one `setsid` made for the child.
    unsafe {
        libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
    }

    let _ = child.wait();

    if !answered {
        return None;
    }

    let output = String::from_utf8_lossy(&output);
    let path = after_marker(&output, MARKER)?;

    Some(LoginShell {
        git: git_variables(&output),
        path: Some(path),
        ssh_auth_sock: after_marker(&output, SOCKET_MARKER),
    })
}

#[cfg(not(unix))]
pub fn read_from(_shell: &Path, _home: &Path) -> Option<LoginShell> {
    None
}

/// What a test says the login shell is: none by default, so no test runs a person's own shell.
#[cfg(any(test, feature = "test-support"))]
pub mod test_shell {
    use std::path::PathBuf;
    use std::sync::Mutex;

    static SHELL: Mutex<Option<PathBuf>> = Mutex::new(None);

    /// The folder the stand-in shell adds to the `PATH` it was started with.
    pub const TOOLS_DIR: &str = "/opt/person/bin";

    pub fn set(shell: Option<PathBuf>) {
        *SHELL
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = shell;
    }

    pub(super) fn get() -> Option<PathBuf> {
        SHELL
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// A shell that is a script: it prints what an rc file does, runs `body`, and then runs the command it was given
    /// (`-l -i -c <command>`, so the command is the last argument).
    #[cfg(unix)]
    pub fn fake_shell(dir: &std::path::Path, body: &str) -> PathBuf {
        let path = dir.join("fake-shell");

        // Written by another process: a write handle of this one could be copied by a test that forks at that moment, and
        // Linux starts no program that is still open for writing (`ETXTBSY`).
        let written = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "printf '%s' \"$2\" > \"$1\" && chmod 755 \"$1\"",
                "sh",
            ])
            .arg(&path)
            .arg(format!(
                "#!/bin/sh\nfor last; do :; done\n{body}\neval \"$last\"\n"
            ))
            .status()
            .unwrap();

        assert!(written.success());

        path
    }

    /// Makes every test of this process see one stand-in login shell: it adds [`TOOLS_DIR`] to whatever `PATH` it
    /// started with. The same shell for all of them, so tests that run side by side agree on the answer.
    #[cfg(unix)]
    pub fn use_fake_login_shell() {
        static FAKE: std::sync::OnceLock<(crate::test_dir::TestDir, PathBuf)> =
            std::sync::OnceLock::new();

        let (_, shell) = FAKE.get_or_init(|| {
            let dir = crate::test_dir::TestDir::new("fake-login-shell");
            let shell = fake_shell(
                &dir,
                // Without what whoever runs the test tells their git.
                &format!(
                    "echo 'last login: today'\nPATH=\"$PATH:{TOOLS_DIR}\"\nexport PATH\n\
                     unset EDITOR PAGER SSH_ASKPASS VISUAL $(env | sed -n 's/^\\(GIT_[A-Z0-9_]*\\)=.*/\\1/p')"
                ),
            );

            (dir, shell)
        });

        set(Some(shell.clone()));
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::test_shell::{fake_shell, TOOLS_DIR};
    use super::*;
    use crate::test_dir::TestDir;

    #[test]
    fn the_answer_is_the_text_after_the_last_marker_whatever_the_rc_files_printed() {
        let path = |text: &str| after_marker(text, MARKER);

        assert_eq!(
            path("welcome\nNEORE_LOGIN_PATH:/a:/b\n").as_deref(),
            Some("/a:/b")
        );
        assert_eq!(
            path("NEORE_LOGIN_PATH:/old\nbanner\nNEORE_LOGIN_PATH:/new\n").as_deref(),
            Some("/new")
        );
        assert_eq!(path("just a banner\n"), None);
        assert_eq!(path("NEORE_LOGIN_PATH:\n"), None);
    }

    #[test]
    fn what_git_is_told_is_every_variable_it_goes_by_with_all_its_lines() {
        let of = |printed: &str| git_variables(&format!("banner\n{printed}"));
        let whole = "\nNEORE_LOGIN_ENV:\nSECRET=x\nGIT_EDITOR=a\nb=c d\n}\nBASH_FUNC_f%%=() {\nPAGER=less\n\nNEORE_LOGIN_END:\n";
        let found = of(whole).unwrap();

        assert_eq!(found.keys().collect::<Vec<_>>(), ["GIT_EDITOR", "PAGER"]);
        assert_eq!(found["GIT_EDITOR"], "a");
        assert_eq!(
            of("\nNEORE_LOGIN_ENV:\nGIT_PAGER=a\n  b\n\nNEORE_LOGIN_END:\n").unwrap()["GIT_PAGER"],
            "a\n  b"
        );
        // Cut off, or never printed.
        assert_eq!(of("\nNEORE_LOGIN_ENV:\nGIT_EDITOR=a\n"), None);
        assert_eq!(of(""), None);
    }

    /// The function a person keeps in a variable can hold a line that looks like another one.
    #[test]
    fn what_comes_twice_is_not_known() {
        let of = |lines: &str| {
            git_variables(&format!(
                "\nNEORE_LOGIN_ENV:\n{lines}\n\nNEORE_LOGIN_END:\n"
            ))
        };

        assert_eq!(of("PAGER=npx x\nNOTE=a\nPAGER=less"), None);
        assert_eq!(of("NOTE=a\nPAGER=less\nPAGER=npx x"), None);
        // Of one git does not go by it says nothing.
        assert_eq!(of("NOTE=a\nX=1\nX=2\nPAGER=less").unwrap().len(), 1);
    }

    /// `/bin/sh` stands in for bash, by its name alone: it says which switches it was started with.
    #[test]
    fn bash_is_asked_as_each_terminal_starts_it() {
        let dir = TestDir::new("login-bash");
        let fake = fake_shell(
            &dir,
            "case \" $* \" in *' -l '*) PAGER=less;; *) PAGER='npx x';; esac; export PAGER",
        );
        let bash = dir.join("bash");

        std::fs::rename(&fake, &bash).unwrap();

        let login = read_from(&bash, &dir).unwrap().git.unwrap();
        let both = with_other_start(login.clone(), &bash, &dir).unwrap();
        let pagers: Vec<_> = both.iter().map(|git| git["PAGER"].as_str()).collect();

        assert_eq!(pagers, ["less", "npx x"]);
        // Any other shell reads as a login shell all it reads without.
        assert_eq!(
            with_other_start(login.clone(), Path::new("/bin/zsh"), &dir),
            Some(vec![login.clone()])
        );
        // One that cannot be asked the second time leaves nothing known.
        std::fs::remove_file(&bash).unwrap();
        assert_eq!(with_other_start(login, &bash, &dir), None);
    }

    #[test]
    fn a_shell_that_sets_what_git_goes_by_is_heard() {
        let dir = TestDir::new("login-git");
        let shell = fake_shell(
            &dir,
            "GIT_CONFIG_GLOBAL=/elsewhere; export GIT_CONFIG_GLOBAL",
        );
        let answer = read_from(&shell, &dir).unwrap();

        assert_eq!(answer.git.unwrap()["GIT_CONFIG_GLOBAL"], "/elsewhere");
        assert!(answer.path.is_some());
    }

    /// The person's own agent, named in their rc files, wins over the empty one macOS gives every app; one this process was started with on
    /// purpose stays; and what is not a socket is no agent.
    #[test]
    fn the_ssh_agent_is_the_one_the_persons_terminal_uses() {
        let dir = TestDir::new("login-ssh");
        let listen = |name: &str| {
            let path = dir.join(name);

            (
                std::os::unix::net::UnixListener::bind(&path).unwrap(),
                path.to_string_lossy().into_owned(),
            )
        };
        // Short names: a socket's path has a small limit.
        let (_own, own) = listen("own");
        let (_mine, mine) = listen("mine");
        let (_apple, apple) = listen("com.apple.launchd.x");
        let file = dir.join("file").to_string_lossy().into_owned();

        std::fs::write(&file, "").unwrap();

        let shell = || Some(mine.clone());

        assert_eq!(
            choose_socket(Some(apple.clone()), shell),
            Some(mine.clone())
        );
        assert_eq!(choose_socket(None, shell), Some(mine.clone()));
        assert_eq!(
            choose_socket(Some(own.clone()), || panic!("not asked")),
            Some(own)
        );
        assert_eq!(
            choose_socket(Some(apple.clone()), || None),
            Some(apple.clone())
        );
        assert_eq!(
            choose_socket(Some(apple.clone()), || Some(file.clone())),
            Some(apple)
        );
        assert_eq!(
            choose_socket(Some(file.clone()), || Some("relative".into())),
            None
        );
        assert_eq!(choose_socket(None, || None), None);
    }

    #[test]
    fn the_login_shell_names_its_ssh_agent_beside_its_path() {
        let dir = TestDir::new("login-ssh-shell");
        let with =
            |body: &str| read_from(&fake_shell(&dir, body), &dir).expect("the shell answers");

        assert_eq!(
            with("echo hi\nSSH_AUTH_SOCK=/run/mine.sock\nexport SSH_AUTH_SOCK")
                .ssh_auth_sock
                .as_deref(),
            Some("/run/mine.sock")
        );

        let without = with("unset SSH_AUTH_SOCK");

        assert_eq!(without.ssh_auth_sock, None);
        assert!(without.path.is_some());
    }

    /// A Dock-style start: the app's own `PATH` is bare (this process has whatever cargo gave it, the stand-in shell
    /// ignores it), and the login shell's `PATH` is read anyway, with the rc output around it left out.
    #[test]
    fn a_login_shell_gives_its_path_to_an_app_that_has_a_bare_one() {
        let dir = TestDir::new("login-path");
        let shell = fake_shell(
            &dir,
            &format!("echo 'last login: today'\nPATH=\"/usr/bin:/bin:{TOOLS_DIR}\"\nexport PATH"),
        );
        let path = read_from(&shell, &dir)
            .and_then(|answer| answer.path)
            .expect("the shell answers");

        assert_eq!(path, format!("/usr/bin:/bin:{TOOLS_DIR}"));
    }

    /// An rc file starts programs of the person's (an agent, a multiplexer): the app's own file does not reach them.
    #[test]
    fn the_login_shell_does_not_inherit_the_file_of_the_appimage() {
        let dir = TestDir::new("login-path-appimage");
        let shell = fake_shell(
            &dir,
            &format!("PATH=\"/usr/bin:/bin:{TOOLS_DIR}:image-${{APPIMAGE:-absent}}\"\nexport PATH"),
        );

        std::env::set_var(crate::shell::APP_IMAGE, "/home/me/Neore.AppImage");

        let path = read_from(&shell, &dir)
            .and_then(|answer| answer.path)
            .expect("the shell answers");

        assert!(path.ends_with(":image-absent"), "{path}");
    }

    /// A background job in the shell's own group is ended with it: nothing of this call is left running.
    #[test]
    fn a_background_job_in_the_shells_group_does_not_outlive_the_call() {
        let dir = TestDir::new("login-path-group");
        let pids = dir.join("job.pid");
        let shell = fake_shell(
            &dir,
            &format!(
                "sleep 3600 &\necho $! > '{}'\nPATH=\"/usr/bin:/bin:{TOOLS_DIR}\"\nexport PATH",
                pids.display()
            ),
        );

        assert!(read_from(&shell, &dir).is_some());

        let job: i32 = std::fs::read_to_string(&pids)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        // SAFETY: signal 0 only asks whether the pid exists.
        let alive = || unsafe { libc::kill(job, 0) } == 0;
        // Reaped by init a moment after the kill.
        let gone = (0..100).any(|_| {
            if alive() {
                std::thread::sleep(std::time::Duration::from_millis(20));

                false
            } else {
                true
            }
        });

        if !gone {
            // SAFETY: plain syscall on a pid this test started.
            unsafe {
                libc::kill(job, libc::SIGKILL);
            }
        }

        assert!(gone, "the background job outlived the call");
    }

    /// An rc file that starts a background job under job control: the job has a process group of its own, outlives the shell
    /// and keeps the shell's standard output open. The answer must not wait for it (a hang here is a hung test).
    #[test]
    fn a_background_job_that_holds_the_pipe_does_not_hold_the_answer() {
        let dir = TestDir::new("login-path-background");
        let pids = dir.join("job.pid");
        let shell = fake_shell(
            &dir,
            &format!(
                "set -m\nsleep 3600 &\necho $! > '{}'\nPATH=\"/usr/bin:/bin:{TOOLS_DIR}\"\nexport PATH",
                pids.display()
            ),
        );
        let path = read_from(&shell, &dir).and_then(|answer| answer.path);
        let job = std::fs::read_to_string(&pids)
            .ok()
            .and_then(|text| text.trim().parse::<i32>().ok());

        // Not left running by this test, whatever the outcome.
        if let Some(job) = job {
            // SAFETY: plain syscall on a pid this test started.
            unsafe {
                libc::kill(job, libc::SIGKILL);
            }
        }

        assert_eq!(path, Some(format!("/usr/bin:/bin:{TOOLS_DIR}")));
        assert!(job.is_some(), "the shell did not start its background job");
    }

    #[test]
    fn an_agent_gets_the_login_shells_path_first_and_nothing_relative_or_from_its_folder() {
        let folder = TestDir::new("login-path-folder");
        let bin = folder.join("node_modules/.bin");

        std::fs::create_dir_all(&bin).unwrap();

        let mut env = BTreeMap::from([(
            "PATH".to_owned(),
            "/usr/bin:/bin:/opt/started/bin".to_owned(),
        )]);

        extend_path(
            &mut env,
            &folder,
            Some(format!(
                "{TOOLS_DIR}:./node_modules/.bin::{}:/usr/bin",
                bin.display()
            )),
        );
        assert_eq!(
            env["PATH"],
            format!("{TOOLS_DIR}:/usr/bin:/bin:/opt/started/bin")
        );

        extend_path(&mut env, &folder, None);
        assert_eq!(
            env["PATH"],
            format!("{TOOLS_DIR}:/usr/bin:/bin:/opt/started/bin")
        );
    }

    #[test]
    fn the_account_database_names_a_shell_and_a_home() {
        let (shell, home) = account_shell().expect("this account is in the database");

        assert!(
            shell.is_absolute(),
            "the account database names no absolute shell"
        );
        assert!(home.is_dir(), "the account database names no existing home");
    }

    #[test]
    fn a_shell_that_does_not_answer_gives_none_and_never_hangs() {
        let dir = TestDir::new("login-path-none");

        assert_eq!(read_from(&dir.join("no-such-shell"), &dir), None);

        // Exits without printing the marker (an rc file that ends the shell early).
        let early = fake_shell(&dir, "exit 0");

        assert_eq!(read_from(&early, &dir), None);
    }
}
