//! Whole results kept in files, for arm `s3a` and for `bash`. A result above the cap of the arm is its head, its tail and the
//! path of a file that holds the whole text, and a shell result `bash` cuts is saved the same way. The file is in the agent's
//! own folder (`Active::scratch`: private, under the person's home, outside every approved folder, which `read_file` may read
//! and nothing else outside the approved folders), written from text the scrubber already cleaned, and removed with the folder
//! when the agent ends. A file is written under a `.part` name and renamed, so a cancel or a failed write leaves none. With the
//! arm on the files are bounded in total; with it off nothing here changes what `bash` has always done. A crash's leftovers are
//! swept at every start, by age, whatever arm is on.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use super::Toolkit;
use crate::actions::{cap_utf8, tail_utf8};
use crate::agent::tools::Ctx;

/// The most the kept files hold together (arm `s3a`): past it the oldest are removed, and a read of one says it is gone.
const MAX_TOTAL: u64 = 64 * 1024 * 1024;
/// A kept file is written in parts of this size, with a look at the cancel flag before each.
const WRITE_CHUNK: usize = 64 * 1024;
/// Room in the cap for the notes around the head and the tail.
const NOTE_ROOM: usize = 512;
/// A folder of a past agent that a crash left behind is removed at start when nothing in it changed for this long.
pub(super) const STALE_AFTER: Duration = Duration::from_secs(3 * 24 * 60 * 60);

/// The kept files of one agent, oldest first, and their size.
pub(super) struct Kept {
    files: VecDeque<(PathBuf, u64)>,
    total: u64,
    /// The bound on `total`.
    limit: u64,
}

impl Default for Kept {
    fn default() -> Self {
        Kept {
            files: VecDeque::new(),
            total: 0,
            limit: MAX_TOTAL,
        }
    }
}

/// The head and the tail of `text`, `inline` bytes together (three parts head, two parts tail: what a command or a file
/// starts with names it, and what it ends with is its outcome), and how many bytes lie between. Each is cut on a character,
/// and a cut never separates a `\r` from its `\n`: the head ends on a whole line when one is near, the tail begins on one.
pub(super) fn head_tail(text: &str, inline: usize) -> (String, &str, usize) {
    let head_len = inline / 5 * 3;
    let (mut head, _) = cap_utf8(text, head_len);
    let mut tail = tail_utf8(text, inline - head_len);

    // A line boundary within the last fifth of the head, else a lone `\r` at the cut is dropped.
    match head
        .rfind('\n')
        .filter(|at| *at >= head.len() - head.len() / 5)
    {
        Some(at) => head.truncate(at + 1),
        None if head.ends_with('\r') => {
            head.pop();
        }
        None => {}
    }

    // The same at the start of the tail: after the first line break within its first fifth.
    match tail.find('\n').filter(|at| *at < tail.len() / 5) {
        Some(at) => tail = &tail[at + 1..],
        None => tail = tail.strip_prefix('\n').unwrap_or(tail),
    }

    let left_out = text.len().saturating_sub(head.len() + tail.len());

    (head, tail, left_out)
}

impl Toolkit {
    /// `text` as the model gets it, and whether it was cut: whole when it is within the call's cap (or the call has none),
    /// else its head and tail with where the rest is. `spill` says whether the whole may be saved: the read of a kept file
    /// is never saved again, and its note says to ask for a smaller part instead.
    pub(super) fn cap_result(
        &self,
        ctx: &Ctx,
        text: String,
        spill: bool,
        cancel: &AtomicBool,
    ) -> (String, bool) {
        let Some(cap) = ctx.result_cap.filter(|cap| text.len() > *cap) else {
            return (text, false);
        };
        // Scrubbed before it is cut, so a key that straddles the cut is not left half in the head or the tail (the caller
        // scrubs what it gets back, which would no longer find it), and the file is written from this text too.
        let text = self.scrubber.scrub(&text);
        let (head, tail, left_out) = head_tail(&text, cap.saturating_sub(NOTE_ROOM));
        let end = match spill.then(|| self.keep_whole("result", &text, cancel)) {
            Some(Ok(file)) => format!(
                "the whole result ({} bytes) is in {}; read it with read_file and an offset and a limit",
                text.len(),
                file.display()
            ),
            Some(Err(_)) => "the whole result could not be saved; run the call again for a smaller part of it".to_owned(),
            None => "this part of a file is longer than one result may be; read_file again with a smaller limit and an offset".to_owned(),
        };

        (
            format!("{head}\n[… {left_out} bytes left out of the middle …]\n{tail}\n[{end}]"),
            true,
        )
    }

    /// Writes `text` (already scrubbed) to a new file `<prefix>-<n>.txt` in the agent's folder and returns the file's real
    /// path (the one `read_file` takes). The folder is made again if it is gone (another agent's sweep, a cleaner). With
    /// arm `s3a` the file counts toward the total, and the oldest go first when it is past its bound.
    ///
    /// The file appears whole or not at all: the text is written to `<name>.part` (owner-only), in chunks with `cancel` read
    /// before each, and renamed to its name at the end. A cancel or a failed write removes the part, so neither leaves a
    /// partial file the model could be pointed to, and a file is counted only once it is whole.
    pub(super) fn keep_whole(
        &self,
        prefix: &str,
        text: &str,
        cancel: &AtomicBool,
    ) -> Result<PathBuf, String> {
        self.keep_whole_until(prefix, text, &|| cancel.load(Ordering::SeqCst))
    }

    /// [`Toolkit::keep_whole`] with the question "has it been cancelled?" as a function, so a test can answer yes between two
    /// chunks.
    fn keep_whole_until(
        &self,
        prefix: &str,
        text: &str,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<PathBuf, String> {
        // The folder went with the agent: it is not made again for a call that runs after the end.
        if self.closed.load(Ordering::SeqCst) {
            return Err("the agent has ended".into());
        }

        let active = self.active()?;
        let folder = active.scratch.path();
        let n = self.spills.fetch_add(1, Ordering::SeqCst) + 1;
        let file = folder.join(format!("{prefix}-{n}.txt"));
        let part = folder.join(format!("{prefix}-{n}.txt.part"));
        let own_folder = |folder: &Path| {
            let mut made = std::fs::DirBuilder::new();

            made.recursive(true);
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut made, 0o700);

            made.create(folder)
        };
        let write_part = || -> std::io::Result<()> {
            let mut options = std::fs::OpenOptions::new();

            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);

            let mut handle = options.open(&part)?;

            for chunk in text.as_bytes().chunks(WRITE_CHUNK) {
                if cancelled() {
                    return Err(std::io::Error::other("cancelled"));
                }

                std::io::Write::write_all(&mut handle, chunk)?;
            }

            drop(handle);

            // The last look before the file has its name: a cancel that came while the last chunk was written.
            if cancelled() {
                return Err(std::io::Error::other("cancelled"));
            }

            std::fs::rename(&part, &file)
        };

        own_folder(folder)
            .and_then(|()| write_part())
            .map_err(|error| {
                let _ = std::fs::remove_file(&part);

                format!("could not save the result: {error}")
            })?;

        // The folder is the agent's own, by its real path, so the file is too: nothing after the rename can fail a saved file.
        if self.arms.s3a {
            let mut kept = self.kept.lock().unwrap();

            kept.files.push_back((file.clone(), text.len() as u64));
            kept.total += text.len() as u64;

            while kept.total > kept.limit && kept.files.len() > 1 {
                if let Some((old, size)) = kept.files.pop_front() {
                    let _ = std::fs::remove_file(old);

                    kept.total -= size;
                }
            }
        }

        Ok(file)
    }
}

/// Whether the process with this id exists. Where that cannot be asked it does: nothing is removed on a guess.
fn process_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        // SAFETY: signal 0 sends nothing; it only asks whether the process exists. A process that exists but cannot be
        // signalled (EPERM) is alive.
        let gone = unsafe { libc::kill(pid as libc::pid_t, 0) } != 0
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);

        !gone
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };

        // SAFETY: a handle opened for a query and closed here; the exit code is read into a local.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);

            if handle.is_null() {
                // No such process; a process that exists but refuses the query is not told apart, and is called alive.
                return std::io::Error::last_os_error().raw_os_error() != Some(87);
            }

            let mut code = 0u32;
            let alive = GetExitCodeProcess(handle, &mut code) == 0 || code == STILL_ACTIVE as u32;

            CloseHandle(handle);

            alive
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;

        true
    }
}

/// Removes the folders of agents that ended without cleaning up (a crash, a kill) from `base`: those named `agent-<pid>-…`
/// that no one changed for `after` and whose process is gone. A running agent's folder is never touched, however long it
/// has sat idle (and an agent that finds its folder missing makes it again). Nothing outside `base` is touched, and a link
/// is never followed.
pub(super) fn sweep_stale(base: &Path, now: SystemTime, after: Duration) {
    let Ok(entries) = std::fs::read_dir(base) else {
        return;
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let pid = name
            .strip_prefix("agent-")
            .and_then(|rest| rest.split('-').next())
            .and_then(|pid| pid.parse::<u32>().ok());
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|changed| now.duration_since(changed).is_ok_and(|age| age >= after));
        let folder = entry
            .file_type()
            .is_ok_and(|kind| kind.is_dir() && !kind.is_symlink());

        if folder && old && pid.is_some_and(|pid| !process_alive(pid)) {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_head_and_the_tail_are_cut_on_characters_and_lines_and_account_for_every_byte() {
        let text: String = (0..400).map(|n| format!("line {n:03} é\n")).collect();
        let (head, tail, left_out) = head_tail(&text, 1_000);

        assert!(head.len() + tail.len() <= 1_000);
        assert_eq!(head.len() + tail.len() + left_out, text.len());
        assert!(head.starts_with("line 000") && head.ends_with('\n'));
        assert!(tail.ends_with("line 399 é\n") && tail.starts_with("line "));
        // Lines are whole at both cuts.
        assert!(head.lines().all(|line| line.ends_with('é')));
        assert!(tail.lines().all(|line| line.ends_with('é')));
    }

    #[test]
    fn a_cut_never_splits_a_carriage_return_from_its_line_feed() {
        // A window of 120 bytes of head and 80 of tail, with a CRLF at every position the cuts can fall on.
        for pad in 0..30 {
            let text = format!("{}\r\n{}", "a".repeat(100 + pad), "c".repeat(500));
            let (head, _, _) = head_tail(&text, 200);

            assert!(!head.ends_with('\r'), "pad {pad}: a lone CR ends the head");
        }

        for after in 70..90 {
            let text = format!("{}\r\n{}", "a".repeat(500), "c".repeat(after));
            let (_, tail, _) = head_tail(&text, 200);

            assert!(
                !tail.starts_with('\n') && !tail.starts_with('\r'),
                "{after}: {tail:?}"
            );
        }
    }

    fn kit(name: &str, scrubber: crate::agent::Scrubber, s3a: bool) -> std::sync::Arc<Toolkit> {
        let root = crate::test_dir::TestDir::new(name).canonical();
        let policy = crate::agent_policy::AgentPolicy::parse(
            &serde_json::json!({ "roots": [&*root], "dataDir": null }).to_string(),
        )
        .unwrap();

        Toolkit::with_arms(
            policy.resolve(),
            scrubber,
            super::super::Arms {
                s3a,
                ..Default::default()
            },
        )
    }

    fn idle() -> AtomicBool {
        AtomicBool::new(false)
    }

    fn capped(cap: usize) -> Ctx {
        Ctx {
            session: "s".into(),
            cwd: String::new(),
            read_only: false,
            approved: None,
            result_cap: Some(cap),
        }
    }

    #[test]
    fn a_key_across_the_cut_is_taken_out_before_the_cut_is_made() {
        const KEY: &str = "sk-ant-secret-0123456789abcdef";

        let kit = kit(
            "spill-key",
            crate::agent::Scrubber::new([KEY.to_owned()]),
            true,
        );
        // One line far longer than a fifth of the head, with the key starting ten bytes before the head's cut and ending
        // after it: no line break is near, so the cut falls inside the key.
        let head_len = (20_000 - NOTE_ROOM) / 5 * 3;
        let text = format!("{}{KEY}{}", "a".repeat(head_len - 10), "b".repeat(30_000));
        let (shown, cut) = kit.cap_result(&capped(20_000), text, true, &idle());

        assert!(cut && shown.contains("bytes left out of the middle"));
        assert!(!shown.contains("sk-ant"), "half a key is in the head");
        assert!(shown.len() <= 20_000);
        kit.shutdown();
    }

    #[test]
    fn a_result_is_cut_only_over_the_cap_and_says_so() {
        let kit = kit("spill-edge", crate::agent::Scrubber::default(), true);
        let text = "x".repeat(5_000);

        assert_eq!(
            kit.cap_result(&capped(5_000), text.clone(), true, &idle()),
            (text.clone(), false)
        );
        assert!(
            kit.cap_result(&capped(4_999), text.clone(), true, &idle())
                .1
        );
        assert_eq!(
            kit.cap_result(
                &Ctx {
                    result_cap: None,
                    ..capped(0)
                },
                text.clone(),
                true,
                &idle()
            ),
            (text, false)
        );
        kit.shutdown();
    }

    #[test]
    fn the_kept_files_are_bounded_in_total_oldest_first_only_with_the_arm() {
        let kit = kit("spill-total", crate::agent::Scrubber::default(), true);

        kit.kept.lock().unwrap().limit = 7_000;

        let files: Vec<PathBuf> = (0..3)
            .map(|n| {
                kit.keep_whole("result", &format!("{n}{}", "x".repeat(2_999)), &idle())
                    .unwrap()
            })
            .collect();

        assert!(!files[0].exists(), "the oldest went to make room");
        assert!(files[1].exists() && files[2].exists());
        assert_eq!(kit.kept.lock().unwrap().total, 6_000);

        // A single result over the bound is kept (it is the newest), and everything older goes.
        let big = kit
            .keep_whole("result", &"y".repeat(9_000), &idle())
            .unwrap();

        assert!(big.exists() && !files[1].exists() && !files[2].exists());
        kit.shutdown();

        // Without the arm the files are as `bash` always kept them: named by their prefix, never counted, never removed.
        let off = self::kit("spill-off", crate::agent::Scrubber::default(), false);
        let first = off.keep_whole("bash", "one", &idle()).unwrap();
        let second = off.keep_whole("bash", "two", &idle()).unwrap();

        assert!(first.ends_with("bash-1.txt") && second.ends_with("bash-2.txt"));
        assert_eq!(off.kept.lock().unwrap().total, 0);
        off.kept.lock().unwrap().limit = 1;
        off.keep_whole("bash", "three", &idle()).unwrap();
        assert!(first.exists() && second.exists());
        off.shutdown();
    }

    #[test]
    fn nothing_is_kept_after_the_agent_has_ended_and_its_folder_is_not_made_again() {
        let kit = kit("spill-closed", crate::agent::Scrubber::default(), true);
        let folder = kit
            .keep_whole("result", "one", &idle())
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();

        kit.shutdown();

        assert!(!folder.exists());
        assert!(kit.keep_whole("result", "two", &idle()).is_err());
        assert!(!folder.exists(), "the folder stayed gone");
    }

    #[test]
    fn a_scratch_folder_that_is_gone_is_made_again_for_the_next_file() {
        let kit = kit("spill-gone", crate::agent::Scrubber::default(), true);
        let first = kit.keep_whole("result", "one", &idle()).unwrap();
        let folder = first.parent().unwrap().to_path_buf();

        std::fs::remove_dir_all(&folder).unwrap();

        let second = kit.keep_whole("result", "two", &idle()).unwrap();

        assert_eq!(second.parent().unwrap(), folder);
        assert_eq!(std::fs::read_to_string(second).unwrap(), "two");
        kit.shutdown();
    }

    fn files_in(folder: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();

        names.sort();

        names
    }

    #[test]
    fn a_cancel_while_a_result_is_kept_leaves_no_file_and_is_not_counted() {
        let kit = kit("spill-cancel", crate::agent::Scrubber::default(), true);
        let folder = kit.keep_whole("result", "one", &idle()).unwrap();
        let folder = folder.parent().unwrap().to_path_buf();
        let cancelled = AtomicBool::new(true);

        // Several chunks, so the flag is also looked at between them.
        let big = "x".repeat(3 * WRITE_CHUNK + 5);
        let error = kit.keep_whole("result", &big, &cancelled).unwrap_err();

        assert!(error.contains("cancelled"), "{error}");
        assert_eq!(
            files_in(&folder),
            ["result-1.txt"],
            "no part and no final file of the cancelled one"
        );
        assert_eq!(
            kit.kept.lock().unwrap().total,
            3,
            "only the whole file counts"
        );

        // The same through a capped result: the model is told it could not be saved, and no file is left.
        let (shown, cut) = kit.cap_result(&capped(1_000), "y".repeat(5_000), true, &cancelled);

        assert!(cut && shown.contains("could not be saved"), "{shown}");
        assert_eq!(files_in(&folder), ["result-1.txt"]);
        kit.shutdown();
    }

    #[test]
    fn a_cancel_between_two_chunks_removes_the_part_already_written() {
        let kit = kit("spill-cancel-mid", crate::agent::Scrubber::default(), true);
        let folder = kit
            .keep_whole("result", "one", &idle())
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let looked = std::cell::Cell::new(0);
        // Yes from the third look on: two chunks are on disk by then.
        let cancelled = || {
            looked.set(looked.get() + 1);

            if looked.get() == 3 {
                assert!(
                    files_in(&folder).iter().any(|name| name.ends_with(".part")),
                    "a part is on disk while it is written"
                );
            }

            looked.get() >= 3
        };
        let error = kit
            .keep_whole_until("result", &"x".repeat(5 * WRITE_CHUNK), &cancelled)
            .unwrap_err();

        assert!(error.contains("cancelled"), "{error}");
        assert_eq!(looked.get(), 3);
        assert_eq!(
            files_in(&folder),
            ["result-1.txt"],
            "no part, no final file"
        );
        assert_eq!(kit.kept.lock().unwrap().total, 3);
        kit.shutdown();
    }

    #[test]
    fn a_write_that_fails_leaves_no_part_file() {
        let kit = kit("spill-fail", crate::agent::Scrubber::default(), true);
        let folder = kit
            .keep_whole("result", "one", &idle())
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();

        // The next file's name is taken by a folder, so the rename at the end cannot succeed.
        std::fs::create_dir(folder.join("result-2.txt")).unwrap();

        assert!(kit.keep_whole("result", "two", &idle()).is_err());
        assert_eq!(files_in(&folder), ["result-1.txt", "result-2.txt"]);
        assert!(
            folder.join("result-2.txt").is_dir(),
            "only the folder is there"
        );
        kit.shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn a_kept_file_and_its_folder_are_for_the_owner_alone() {
        use std::os::unix::fs::PermissionsExt;

        let kit = kit("spill-mode", crate::agent::Scrubber::default(), false);
        let file = kit.keep_whole("bash", "one", &idle()).unwrap();
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;

        assert_eq!(mode(&file), 0o600);
        assert_eq!(mode(file.parent().unwrap()), 0o700);
        kit.shutdown();
    }

    #[cfg(unix)]
    #[test]
    fn only_the_folders_of_agents_that_are_gone_are_swept_and_only_when_old() {
        let base = crate::test_dir::TestDir::new("sweep").canonical();
        // A process that has ended: its id belongs to nobody (until the system reuses it, which a test does not wait for).
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let gone = child.id();

        child.wait().unwrap();

        let dead = base.join(format!("agent-{gone}-1-0"));
        let live = base.join(format!("agent-{}-1-0", std::process::id()));
        let unnamed = base.join("agent-x-1-0");
        let other = base.join("keep-me");

        for folder in [&dead, &live, &unnamed, &other] {
            std::fs::create_dir_all(folder).unwrap();
            std::fs::write(folder.join("f.txt"), "x").unwrap();
        }

        // "Now" is a week on: every folder is old by the clock.
        let later = SystemTime::now() + Duration::from_secs(7 * 24 * 60 * 60);

        sweep_stale(&base, SystemTime::now(), STALE_AFTER);
        assert!(dead.exists(), "nothing is old yet");

        sweep_stale(&base, later, STALE_AFTER);
        assert!(!dead.exists(), "a crash's leftover goes");
        assert!(
            live.exists(),
            "a running agent's folder stays however long it sat idle"
        );
        assert!(
            unnamed.exists() && other.exists(),
            "what is not an agent's folder is left alone"
        );
    }
}
