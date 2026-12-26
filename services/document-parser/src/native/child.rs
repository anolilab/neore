//! `server --extract-slice`: one extraction in a child process of the server's own binary.
//!
//! A malformed or hostile file can exhaust memory or CPU inside xberg, a native PDF or XML reader
//! or Tesseract. In a child that ends one slice: the limits below are the process's own
//! (`RLIMIT_AS`, `RLIMIT_CPU`), and the server reads the exit status. The child reads the file,
//! extracts it on the same code as the Worker (`extract_document_with`), and writes to stdout:
//!
//! 1. a header line `{"ok":true,"empty":false}` or `{"ok":false}`, and
//! 2. the payload line: the finished `slice` event, or the `error` event, as JSON.
//!
//! The server forwards the payload line as it is, without parsing a slice's text.
//!
//! The child counts its XML budgets for the whole process (not per thread): xberg on tokio moves
//! a parse to threads of its own, so the thread that starts a request is not the one that parses
//! it. That is correct here because a child handles exactly one slice of one job.

use std::{
    io::{BufRead, Read, Write},
    process::ExitCode,
};

use serde::{Deserialize, Serialize};
use xberg::cancellation::CancellationToken;

use super::{
    ContentFormat, ErrorEvent, ExtractOptions, ExtractResponse, extract_document_with, format_arg,
    limits, parse_format,
};

/// What the server tells the child: one JSON line on its stdin (not argv, which any process of the
/// instance can read), and then the pipe stays open until the child should stop.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChildArgs {
    pub path: String,
    pub mime: String,
    #[serde(with = "format_name")]
    pub format: ContentFormat,
    pub ocr: bool,
    pub max_pages: usize,
    pub timeout_secs: u64,
    pub memory_limit: u64,
    pub cpu_limit_secs: u64,
    /// The pages of the document this slice holds; `None` for a document that is read whole.
    pub range: Option<(u32, u32)>,
    /// The file is the whole document, not a cut of it: page furniture is judged on all its
    /// pages. A PDF read in one slice is whole, though it has a range.
    pub whole: bool,
}

mod format_name {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    use super::{ContentFormat, format_arg, parse_format};

    pub fn serialize<S: Serializer>(format: &ContentFormat, out: S) -> Result<S::Ok, S::Error> {
        out.serialize_str(format_arg(*format))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(input: D) -> Result<ContentFormat, D::Error> {
        let name = String::deserialize(input)?;

        parse_format(Some(&name)).ok_or_else(|| D::Error::custom("unknown format"))
    }
}

impl ChildArgs {
    /// The line the server writes to the child's stdin.
    pub fn to_line(&self) -> Vec<u8> {
        let mut line = serde_json::to_vec(self).unwrap_or_default();

        line.push(b'\n');
        line
    }

    fn from_line(line: &str) -> Option<Self> {
        serde_json::from_str(line.trim()).ok()
    }
}

/// Sets `RLIMIT_AS` (address space, so thread stacks and allocator arenas count) and
/// `RLIMIT_CPU`, `RLIMIT_FSIZE` (the largest file the process may write), and turns core dumps off.
/// A limit of 0 leaves that one alone.
pub fn apply_rlimits(memory: u64, cpu_secs: u64, file_bytes: u64) {
    fn set(resource: libc::__rlimit_resource_t, soft: u64, hard: u64) {
        let limit = libc::rlimit {
            rlim_cur: soft as libc::rlim_t,
            rlim_max: hard as libc::rlim_t,
        };

        // SAFETY: `setrlimit` reads a valid, initialised `rlimit` and touches nothing else. It is
        // also async-signal-safe, so a `pre_exec` hook may call it.
        unsafe {
            libc::setrlimit(resource, &limit);
        }
    }

    if memory > 0 {
        set(libc::RLIMIT_AS, memory, memory);
    }

    if cpu_secs > 0 {
        // The soft limit sends SIGXCPU; the hard limit, a few seconds on, SIGKILL.
        set(libc::RLIMIT_CPU, cpu_secs, cpu_secs + 5);
    }

    if file_bytes > 0 {
        set(libc::RLIMIT_FSIZE, file_bytes, file_bytes);
    }

    set(libc::RLIMIT_CORE, 0, 0);
}

#[derive(Serialize)]
struct SliceEvent<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    from: u32,
    to: u32,
    #[serde(flatten)]
    response: &'a ExtractResponse,
}

fn has_text(response: &ExtractResponse) -> bool {
    !response.content.trim().is_empty()
        || response
            .pages
            .iter()
            .flatten()
            .any(|page| !page.content.trim().is_empty())
}

/// What a debug build does on request, for the server's tests of a child that dies or hangs. A
/// release build has no such mime types.
#[cfg(debug_assertions)]
fn test_hook(mime: &str, path: &str, cancel: &CancellationToken) {
    match mime {
        "application/x-test-crash" => std::process::abort(),
        // More address space than any limit allows: the allocator gives up and the process aborts.
        "application/x-test-alloc" => {
            let huge: Vec<u8> = Vec::with_capacity(1 << 40);

            std::hint::black_box(&huge);
        }
        "application/x-test-slow" => {
            // The pid, so the test can see that cancelling killed this process.
            let _ = std::fs::write(format!("{path}.pid"), std::process::id().to_string());
            // Where a reader's temporary files would go.
            let _ = std::fs::write(
                format!("{path}.tmpdir"),
                std::env::var("TMPDIR").unwrap_or_default(),
            );

            // Until cancelled (the server closed our stdin, or died), or two minutes.
            for _ in 0..2_400 {
                if cancel.is_cancelled() {
                    std::process::exit(1);
                }

                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
        _ => {}
    }
}

#[cfg(not(debug_assertions))]
fn test_hook(_: &str, _: &str, _: &CancellationToken) {}

fn emit(header: &str, payload: &[u8]) -> ExitCode {
    let mut stdout = std::io::stdout().lock();
    let written = stdout
        .write_all(header.as_bytes())
        .and_then(|()| stdout.write_all(b"\n"))
        .and_then(|()| stdout.write_all(payload))
        .and_then(|()| stdout.write_all(b"\n"))
        .and_then(|()| stdout.flush());

    if written.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

/// The child's `main`: its arguments are the first line of its stdin.
pub fn run() -> ExitCode {
    let mut line = String::new();
    let parsed = std::io::stdin()
        .lock()
        .read_line(&mut line)
        .ok()
        .and_then(|_| ChildArgs::from_line(&line));
    let Some(args) = parsed else {
        eprintln!("document-parser: bad --extract-slice arguments");

        return ExitCode::from(2);
    };

    // Before the runtime and its threads exist: every byte they map counts. Arenas first, so the
    // threads that come later share two instead of reserving one each.
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: `mallopt` only sets an allocator parameter, and no other thread exists yet.
    unsafe {
        libc::mallopt(libc::M_ARENA_MAX, 2);
    }
    apply_rlimits(args.memory_limit, args.cpu_limit_secs, 0);

    roxmltree::use_process_wide_namespace_budget();
    quick_xml::events::attributes::use_process_wide_attribute_counters();

    // The server holds our stdin open for as long as it wants the work. If it closes it (a
    // cancel), or dies, the read ends and the extraction is cancelled: no orphan keeps a core.
    let cancel = CancellationToken::new();
    let watcher = cancel.clone();

    std::thread::spawn(move || {
        let mut byte = [0u8; 1];

        while matches!(std::io::stdin().read(&mut byte), Ok(read) if read > 0) {}

        watcher.cancel();
    });

    test_hook(&args.mime, &args.path, &cancel);

    let body = match std::fs::read(&args.path) {
        Ok(body) => body,
        Err(error) => {
            eprintln!("document-parser: cannot read {}: {error}", args.path);

            // `fs::read` reserves the whole file first: under `RLIMIT_AS` that can be the failure.
            let event = if error.kind() == std::io::ErrorKind::OutOfMemory {
                ErrorEvent::new(
                    422,
                    "memory_limit",
                    "This document needs more memory than a slice may use",
                )
            } else {
                ErrorEvent::new(500, "extraction_failed", "Extraction failed")
            };

            return emit(
                r#"{"ok":false}"#,
                &serde_json::to_vec(&event).unwrap_or_default(),
            );
        }
    };
    let options = ExtractOptions {
        cancel: Some(cancel),
        limits: limits(args.max_pages),
        timeout_secs: Some(args.timeout_secs),
        ocr: args.ocr,
        allow_empty: true,
        whole: args.whole,
        page_offset: args.range.map_or(0, |(from, _)| from - 1),
    };
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("document-parser: no runtime: {error}");

            return ExitCode::FAILURE;
        }
    };
    let result = runtime.block_on(extract_document_with(
        body,
        args.mime.clone(),
        args.format,
        &options,
    ));

    // What the child's own tests read: how many threads and how much address space it used.
    #[cfg(debug_assertions)]
    {
        let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
        let field = |name: &str| {
            status
                .lines()
                .find_map(|line| line.strip_prefix(name))
                .and_then(|rest| rest.trim_start_matches(':').split_whitespace().next())
                .unwrap_or("0")
                .to_owned()
        };

        // Beside the job's directory, which is gone when the job ends.
        let job = std::path::Path::new(&args.path).parent();
        let _ = std::fs::write(
            job.and_then(|job| {
                Some(
                    job.parent()?
                        .join(format!("{}.status", job.file_name()?.to_str()?)),
                )
            })
            .unwrap_or_default(),
            format!(
                "{} {} {}",
                field("Threads"),
                field("VmPeak"),
                std::env::var("TOKIO_WORKER_THREADS").unwrap_or_default()
            ),
        );
    }

    match result {
        Ok(mut response) => {
            let (from, to) = args.range.unwrap_or_else(|| whole_range(&response));
            let empty = !has_text(&response);

            response.offset_pages(from - 1);

            let event = SliceEvent {
                kind: "slice",
                from,
                to,
                response: &response,
            };

            emit(
                if empty {
                    r#"{"ok":true,"empty":true}"#
                } else {
                    r#"{"ok":true,"empty":false}"#
                },
                &serde_json::to_vec(&event).unwrap_or_default(),
            )
        }
        Err(failure) => {
            // Never xberg's own wording: it can quote the document.
            if let Some(label) = failure.log_label() {
                eprintln!("extraction failed: {label}");
            }

            let mut event = ErrorEvent::from_failure(&failure, args.max_pages);

            if event.reason == "timeout" {
                event.status = 422;
                event.body.error = "Reading this document took too long".to_owned();
            }

            emit(
                r#"{"ok":false}"#,
                &serde_json::to_vec(&event).unwrap_or_default(),
            )
        }
    }
}

/// The pages a whole-document read covers: the last page xberg returned, or the frames of an
/// image, which has no `pages` in the response but has an outcome for each frame (a 3-frame TIFF
/// is three pages, and the runner keeps problems only in `[from, to]`).
fn whole_range(response: &ExtractResponse) -> (u32, u32) {
    let last = response
        .pages
        .iter()
        .flatten()
        .map(|page| page.page_number)
        .max()
        .unwrap_or(1);
    let frames = response
        .page_outcomes
        .as_ref()
        .map_or(0, |outcomes| outcomes.total());

    (1, last.max(frames))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(range: Option<(u32, u32)>) -> ChildArgs {
        ChildArgs {
            path: "/tmp/jobs/a/slice-0.pdf".to_owned(),
            mime: "application/pdf".to_owned(),
            format: ContentFormat::Markdown,
            ocr: true,
            max_pages: 20_000,
            timeout_secs: 120,
            memory_limit: 3 << 30,
            cpu_limit_secs: 600,
            range,
            whole: range.is_none(),
        }
    }

    #[test]
    fn the_child_reads_back_the_line_the_server_sends() {
        let line = String::from_utf8(args(Some((201, 400))).to_line()).unwrap();

        assert!(line.ends_with('\n') && line.matches('\n').count() == 1);

        let parsed = ChildArgs::from_line(&line).unwrap();

        assert_eq!(parsed.path, "/tmp/jobs/a/slice-0.pdf");
        assert_eq!(parsed.format, ContentFormat::Markdown);
        assert!(parsed.ocr);
        assert_eq!(parsed.range, Some((201, 400)));
        assert_eq!(parsed.memory_limit, 3 << 30);
    }

    #[test]
    fn a_missing_range_means_the_document_is_read_whole_and_junk_is_refused() {
        let line = String::from_utf8(args(None).to_line()).unwrap();

        assert_eq!(ChildArgs::from_line(&line).unwrap().range, None);
        assert!(ChildArgs::from_line("{}").is_none());
        assert!(ChildArgs::from_line(&line.replace("markdown", "html")).is_none());
    }

    #[test]
    fn a_whole_read_of_a_three_frame_image_covers_three_pages() {
        let mut response = ExtractResponse {
            content: String::new(),
            pages: None,
            mime_type: "image/tiff".to_owned(),
            tables: Vec::new(),
            metadata: serde_json::json!({}),
            warnings: Vec::new(),
            page_outcomes: None,
        };

        assert_eq!(whole_range(&response), (1, 1));

        response.page_outcomes = Some(Default::default());

        if let Some(outcomes) = response.page_outcomes.as_mut() {
            outcomes.succeeded = 1;
            outcomes.degraded = 2;
        }

        assert_eq!(whole_range(&response), (1, 3));
    }
}
