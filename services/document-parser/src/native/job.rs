//! One extraction job: assemble the parts, slice a long PDF with qpdf, read each slice in a child
//! process, and stream the events.

// The `Err` of these functions is an event that ends the job: built once, on the failure path.
#![allow(clippy::result_large_err)]

use std::{
    convert::Infallible,
    os::unix::process::ExitStatusExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use serde::Deserialize;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    sync::{mpsc, watch},
};

use super::{
    Config, ContentFormat, ErrorEvent, Registration,
    child::{ChildArgs, apply_rlimits},
    page_refusal, plan_slices, resume_slices,
};

/// How long a child may run past xberg's own `extraction_timeout_secs` before the server kills it.
const KILL_GRACE: Duration = Duration::from_secs(30);
/// The tail of a child's stderr the server keeps, to tell a memory failure from a crash.
const STDERR_TAIL: usize = 8 * 1024;

pub struct Params {
    pub format: ContentFormat,
    pub mime: String,
    pub ocr: bool,
    /// The number of parts the file was sent in.
    pub parts: u32,
    /// The first page to read, 1 for a whole read: a resumed job skips the pages before it.
    pub from_page: u32,
}

/// The way out of a job's event stream: bytes to the client, and the cancel flag.
pub struct Ctl {
    events: mpsc::Sender<Result<Vec<u8>, Infallible>>,
    cancelled: watch::Receiver<bool>,
}

impl Ctl {
    pub fn new(
        events: mpsc::Sender<Result<Vec<u8>, Infallible>>,
        cancelled: watch::Receiver<bool>,
    ) -> Self {
        Self { events, cancelled }
    }

    /// Sends one NDJSON line. `false` when the client has gone.
    async fn send_line(&self, mut line: Vec<u8>) -> bool {
        if line.last() != Some(&b'\n') {
            line.push(b'\n');
        }

        self.events.send(Ok(line)).await.is_ok()
    }

    async fn send_json(&self, value: serde_json::Value) -> bool {
        self.send_line(serde_json::to_vec(&value).unwrap_or_default())
            .await
    }

    /// An error is sent for as long as the client reads, and no longer than a few seconds: one
    /// that has stopped reading must not hold the job after it has failed.
    async fn send_error(&self, event: ErrorEvent) {
        let _ = tokio::time::timeout(Duration::from_secs(5), self.send_line(event.line())).await;
    }

    /// Resolves when `DELETE /jobs/{id}` cancels the job, or when the client goes away (the
    /// response body, and with it the receiver, is dropped).
    async fn cancelled(&self) {
        let mut cancelled = self.cancelled.clone();

        tokio::select! {
            () = self.events.closed() => {}
            _ = cancelled.wait_for(|cancelled| *cancelled) => {}
        }
    }
}

/// Why a job stopped before its `done`.
enum Stop {
    /// The client left or cancelled: nobody is listening, so there is no event to send.
    Cancelled,
    /// The job's own failure, already sent as an `error` event.
    Failed,
}

struct JobDir(PathBuf);

impl Drop for JobDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub async fn run(
    config: Arc<Config>,
    id: String,
    params: Params,
    ctl: Ctl,
    registration: Registration,
) {
    // Declared first, so it is dropped last: the directory is removed, and then the instance
    // takes another job. The files go when the job ends, however it ends: done, failed,
    // cancelled, or the task dropped.
    let _registration = registration;
    let dir = JobDir(config.jobs_dir.join(&id));

    // A client that has gone away is noticed when a write to it fails, and a slice is silent for
    // as long as it runs: a ping now and then makes that a few seconds, not a slice.
    let pinger = tokio::spawn({
        let events = ctl.events.clone();
        let every = config.ping_interval;

        async move {
            let mut ticks = tokio::time::interval(every);

            // The first tick is at once; the first ping is `every` later.
            ticks.tick().await;

            loop {
                ticks.tick().await;

                if events
                    .send(Ok(b"{\"type\":\"ping\"}\n".to_vec()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }
    });
    let outcome = tokio::select! {
        outcome = drive(&config, &dir.0, &params, &ctl) => outcome,
        () = ctl.cancelled() => Err(Stop::Cancelled),
        () = tokio::time::sleep(config.job_timeout) => {
            ctl.send_error(
                ErrorEvent::new(422, "job_timeout", "Reading this document took too long")
                    .with_details(&format!("A job may run for {} seconds.", config.job_timeout.as_secs())),
            )
            .await;

            Err(Stop::Failed)
        }
    };

    pinger.abort();

    if matches!(outcome, Err(Stop::Cancelled)) {
        eprintln!("job {id}: cancelled");
    }
}

async fn drive(config: &Config, dir: &Path, params: &Params, ctl: &Ctl) -> Result<(), Stop> {
    let input = match assemble(dir, params.parts).await {
        Ok(input) => input,
        Err(event) => {
            ctl.send_error(event).await;

            return Err(Stop::Failed);
        }
    };
    let is_pdf = params.mime == "application/pdf";
    // A PDF qpdf cannot count (corrupt, encrypted) is read whole: xberg's own failure then gives
    // the status, from the same mapping as every other document.
    let pages = if is_pdf {
        count_pages(config, &input).await
    } else {
        None
    };

    if let Some(pages) = pages
        && let Some(refusal) = page_refusal(config, pages, params.ocr)
    {
        ctl.send_error(refusal).await;

        return Err(Stop::Failed);
    }

    let size = config.slice_size(params.ocr);
    // The refusals above judge the whole document; a resume only narrows what is read.
    let planned = match pages {
        Some(pages) if pages > size => plan_slices(pages, size),
        Some(pages) => vec![(1, pages)],
        None => Vec::new(),
    };
    let slices: Vec<Option<(u32, u32)>> = match pages {
        Some(_) => resume_slices(planned, params.from_page)
            .into_iter()
            .map(Some)
            .collect(),
        None => vec![None],
    };
    // A document of one slice is read in place, unless a resume starts inside it: then the rest is cut
    // out, so the child numbers its pages from the cut's own range.
    let sliced = pages.is_some_and(|pages| pages > size || params.from_page > 1);
    // Without a page count xberg's own cap is all that counts pages, so an OCR job gets the OCR cap.
    let max_pages = if pages.is_none() && params.ocr {
        config.max_pages.min(config.max_ocr_pages)
    } else {
        config.max_pages
    };

    if !ctl
        .send_json(serde_json::json!({
            "type": "meta",
            "pages": pages,
            "slices": slices.len(),
            "mimeType": params.mime,
            "ocr": params.ocr,
        }))
        .await
    {
        return Err(Stop::Cancelled);
    }

    let mut any_text = false;
    let mut read_pages = 0u64;

    for (index, range) in slices.into_iter().enumerate() {
        let slice_path = if sliced {
            let (from, to) = range.expect("a sliced document has page ranges");
            let path = dir.join(format!("slice-{index}.pdf"));

            if let Err(event) = cut_slice(config, &input, &path, from, to).await {
                ctl.send_error(event).await;

                return Err(Stop::Failed);
            }

            path
        } else {
            input.clone()
        };
        let child = ChildArgs {
            path: slice_path.to_string_lossy().into_owned(),
            mime: params.mime.clone(),
            format: params.format,
            ocr: params.ocr,
            max_pages,
            timeout_secs: config.slice_timeout.as_secs(),
            memory_limit: config.memory_limit,
            cpu_limit_secs: config.cpu_limit_secs,
            range,
            whole: !sliced,
        };
        let result = run_child(config, &child).await;

        if sliced {
            // Read: its text is in the event, and the disk is the instance's.
            let _ = tokio::fs::remove_file(&slice_path).await;
        }

        let output = match result {
            Ok(output) => output,
            Err(event) => {
                ctl.send_error(event).await;

                return Err(Stop::Failed);
            }
        };

        any_text |= !output.empty;
        read_pages += range.map_or(0, |(from, to)| u64::from(to - from + 1));

        if !ctl.send_line(output.payload).await {
            return Err(Stop::Cancelled);
        }
    }

    // A resumed job's earlier slices were stored by the caller: only a whole read can find no text.
    if !any_text && params.from_page <= 1 {
        // Every slice was empty: a scan, or a document with no text. One empty slice among text
        // is only a blank stretch and was sent as it was.
        ctl.send_error(
            ErrorEvent::new(422, "no_text", "No text in this document")
                .with_details(if is_pdf && pages.is_some() {
                    "This PDF has pages but no text; it may be a scan."
                } else {
                    "This document has no text."
                })
                .with_scanned(is_pdf && pages.is_some()),
        )
        .await;

        return Err(Stop::Failed);
    }

    ctl.send_json(serde_json::json!({ "type": "done", "pages": pages, "readPages": read_pages }))
        .await;

    Ok(())
}

/// Joins `parts/0 … parts/N-1` into `<dir>/in`, deleting each part once copied so the disk holds
/// the file about once.
async fn assemble(dir: &Path, count: u32) -> Result<PathBuf, ErrorEvent> {
    let parts = dir.join("parts");
    let bad = |reason: &str, error: &str| ErrorEvent::new(400, reason, error);
    let mut numbers = Vec::new();
    let mut entries = tokio::fs::read_dir(&parts)
        .await
        .map_err(|_| bad("no_parts", "No parts uploaded for this job"))?;

    while let Ok(Some(entry)) = entries.next_entry().await {
        // `<n>.tmp` is a part still arriving: not one.
        if let Some(number) = entry
            .file_name()
            .to_str()
            .filter(|name| !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_digit()))
            .and_then(|name| name.parse::<u32>().ok())
        {
            numbers.push(number);
        }
    }

    numbers.sort_unstable();

    if count == 0 || numbers.len() != count as usize || numbers.iter().copied().ne(0..count) {
        return Err(bad(
            "missing_part",
            "The parts are not 0 up to the number of parts, each once",
        ));
    }

    let input = dir.join("in");
    let mut output = tokio::fs::File::create(&input)
        .await
        .map_err(|_| ErrorEvent::new(500, "no_disk", "Could not store the document"))?;

    for number in numbers {
        let part = parts.join(number.to_string());
        let mut file = tokio::fs::File::open(&part)
            .await
            .map_err(|_| bad("missing_part", "A part is missing"))?;

        tokio::io::copy(&mut file, &mut output)
            .await
            .map_err(|_| ErrorEvent::new(500, "no_disk", "Could not store the document"))?;

        let _ = tokio::fs::remove_file(&part).await;
    }

    output
        .flush()
        .await
        .map_err(|_| ErrorEvent::new(500, "no_disk", "Could not store the document"))?;

    Ok(input)
}

/// A qpdf with the same memory and CPU limits as a child, and no file bigger than a job may be. It
/// parses untrusted PDF in C++, with nothing of the server's environment.
fn qpdf(config: &Config) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(&config.qpdf);
    let (memory, cpu, file) = (
        config.memory_limit,
        config.cpu_limit_secs,
        config.max_job_bytes,
    );

    clean_env(&mut command);
    command.stdin(Stdio::null()).kill_on_drop(true);

    // SAFETY: the hook calls only `setrlimit`, which is async-signal-safe.
    unsafe {
        command.pre_exec(move || {
            apply_rlimits(memory, cpu, file);

            Ok(())
        });
    }

    command
}

/// A child process gets `PATH` and what Tesseract needs to find its data, and nothing else.
fn clean_env(command: &mut tokio::process::Command) {
    command.env_clear();

    for key in [
        "PATH",
        "TESSDATA_PREFIX",
        "OMP_THREAD_LIMIT",
        "DOC_PARSER_OCR_LANGUAGES",
        // Where the page-orientation model is (`orientation.rs`), and that it is not fetched.
        "HF_HOME",
        "HF_HUB_CACHE",
        "HUGGINGFACE_HUB_CACHE",
        "HF_HUB_OFFLINE",
        "HUGGINGFACE_HUB_OFFLINE",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }

    // Threads and allocator arenas count against `RLIMIT_AS`, so neither follows the host's cores.
    // xberg builds its shared tokio runtime (`run_on_large_stack`) before it reads its thread
    // budget, so that runtime takes its worker count from this variable. `MALLOC_ARENA_MAX` is
    // for qpdf; the child also calls `mallopt` itself, which comes to the same.
    command.env("TOKIO_WORKER_THREADS", super::cpu_budget().to_string());
    command.env("MALLOC_ARENA_MAX", "2");
}

struct QpdfRun {
    code: Option<i32>,
    stdout: Vec<u8>,
    stderr: String,
}

/// Runs qpdf with `args`: its stdout is read (at most a few KiB) only when `want_stdout`, its
/// stderr is kept by its tail, and the whole call has a wall time. Dropping the future kills it.
async fn run_qpdf(
    config: &Config,
    args: &[&std::ffi::OsStr],
    want_stdout: bool,
) -> Result<QpdfRun, ErrorEvent> {
    let failed = || ErrorEvent::new(500, "extraction_failed", "Extraction failed");
    let mut command = qpdf(config);

    command
        .args(args)
        .stdout(if want_stdout {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stderr(Stdio::piped());

    let mut child = command.spawn().map_err(|error| {
        eprintln!("cannot start {}: {error}", config.qpdf.display());

        failed()
    })?;
    let stderr = child.stderr.take().ok_or_else(failed)?;
    let stdout = child.stdout.take();
    let work = async {
        tokio::join!(
            child.wait(),
            async {
                match stdout {
                    Some(stdout) => read_capped(stdout, 4096).await.0,
                    None => Vec::new(),
                }
            },
            read_tail(stderr)
        )
    };

    match tokio::time::timeout(config.qpdf_timeout, work).await {
        Ok((status, stdout, stderr)) => Ok(QpdfRun {
            code: status.map_err(|_| failed())?.code(),
            stdout,
            stderr,
        }),
        Err(_) => {
            let _ = child.kill().await;

            Err(
                ErrorEvent::new(422, "timeout", "Reading this document took too long")
                    .with_details(&format!(
                        "A call to qpdf may take {} seconds.",
                        config.qpdf_timeout.as_secs()
                    )),
            )
        }
    }
}

async fn count_pages(config: &Config, input: &Path) -> Option<u32> {
    let run = run_qpdf(
        config,
        &[
            "--no-warn".as_ref(),
            "--show-npages".as_ref(),
            input.as_os_str(),
        ],
        true,
    )
    .await
    .ok()?;

    // Exit 3 is "succeeded, with warnings": the count is on stdout all the same.
    if !matches!(run.code, Some(0 | 3)) {
        return None;
    }

    String::from_utf8_lossy(&run.stdout)
        .trim()
        .parse()
        .ok()
        .filter(|pages| *pages > 0)
}

/// Writes pages `from` to `to` of `input` to `output`, dropping the objects they do not use.
async fn cut_slice(
    config: &Config,
    input: &Path,
    output: &Path,
    from: u32,
    to: u32,
) -> Result<(), ErrorEvent> {
    let range = format!("{from}-{to}");
    let run = run_qpdf(
        config,
        &[
            "--no-warn".as_ref(),
            // The streams are copied as they are, not recompressed: the same slice in a quarter of
            // the time (0.26 s against 0.91 s for 200 pages of a 42 MB file), and the same size.
            "--stream-data=preserve".as_ref(),
            "--empty".as_ref(),
            "--pages".as_ref(),
            input.as_os_str(),
            range.as_ref(),
            "--".as_ref(),
            output.as_os_str(),
        ],
        false,
    )
    .await?;

    // qpdf exits 3 for "succeeded, with warnings".
    if matches!(run.code, Some(0 | 3)) {
        return Ok(());
    }

    eprintln!(
        "qpdf failed on pages {from}-{to}: {:?} {}",
        run.code,
        run.stderr.trim()
    );

    Err(ErrorEvent::new(
        422,
        "unreadable",
        "Could not parse this document",
    ))
}

struct ChildOutput {
    empty: bool,
    /// The `slice` event, as the child wrote it.
    payload: Vec<u8>,
}

#[derive(Deserialize)]
struct Header {
    ok: bool,
    #[serde(default)]
    empty: bool,
}

/// Reads `stream` to its end, keeping at most `cap` bytes (the rest is read and dropped, so the
/// child never blocks on a full pipe).
async fn read_capped(mut stream: impl AsyncRead + Unpin, cap: u64) -> (Vec<u8>, bool) {
    let mut kept = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    let mut over = false;

    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                if (kept.len() + read) as u64 > cap {
                    over = true;
                } else if !over {
                    kept.extend_from_slice(&chunk[..read]);
                }
            }
        }
    }

    (kept, over)
}

/// The last `STDERR_TAIL` bytes of the child's stderr.
async fn read_tail(mut stream: impl AsyncRead + Unpin) -> String {
    let mut tail: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 8 * 1024];

    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                tail.extend_from_slice(&chunk[..read]);

                if tail.len() > STDERR_TAIL {
                    tail.drain(..tail.len() - STDERR_TAIL);
                }
            }
        }
    }

    String::from_utf8_lossy(&tail).into_owned()
}

/// Runs one extraction in a child process and returns its slice event, or the error event that
/// says why there is none. Dropping the future kills the child.
async fn run_child(config: &Config, args: &ChildArgs) -> Result<ChildOutput, ErrorEvent> {
    let crashed = |reason: &str, error: &str| ErrorEvent::new(500, reason, error);
    let mut command = tokio::process::Command::new(&config.child_exe);

    clean_env(&mut command);

    // Whatever a reader writes to a temporary file (xberg's OCR does) goes into the job's own
    // directory, which is deleted with the job, and not into the instance's `/tmp`.
    if let Some(dir) = Path::new(&args.path).parent() {
        command.env("TMPDIR", dir);
    }

    let mut child = command
        .arg("--extract-slice")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            eprintln!("cannot start {}: {error}", config.child_exe.display());

            crashed("extraction_failed", "Extraction failed")
        })?;
    // Its arguments, then the pipe stays open until the child ends: closing it tells the child to
    // cancel (see `child::run`).
    let Some(mut stdin) = child.stdin.take() else {
        return Err(crashed("extraction_failed", "Extraction failed"));
    };

    if stdin.write_all(&args.to_line()).await.is_err() {
        return Err(crashed("extraction_failed", "Extraction failed"));
    }

    let (stdout, stderr) = match (child.stdout.take(), child.stderr.take()) {
        (Some(stdout), Some(stderr)) => (stdout, stderr),
        _ => return Err(crashed("extraction_failed", "Extraction failed")),
    };
    // Read while waiting: a child that fills a pipe nobody reads never exits.
    let finished = tokio::time::timeout(config.slice_timeout + KILL_GRACE, async {
        tokio::join!(
            child.wait(),
            read_capped(stdout, config.max_child_output),
            read_tail(stderr)
        )
    })
    .await;
    let Ok((status, (output, over), stderr)) = finished else {
        let _ = child.kill().await;

        return Err(
            ErrorEvent::new(422, "timeout", "Reading this document took too long").with_details(
                &format!(
                    "A slice may take {} seconds.",
                    config.slice_timeout.as_secs()
                ),
            ),
        );
    };
    let status = status.map_err(|_| crashed("extraction_failed", "Extraction failed"))?;

    if !status.success() {
        let signal = status.signal();

        eprintln!(
            "slice {:?} ended with {status}: {}",
            args.range,
            stderr
                .trim()
                .lines()
                .take(3)
                .collect::<Vec<_>>()
                .join(" | ")
        );

        // Rust's allocator aborts with this line when `RLIMIT_AS` leaves it no memory.
        // Or a thread that cannot be started for want of address space.
        if [
            "memory allocation of",
            "out of memory",
            "failed to spawn thread",
        ]
        .iter()
        .any(|sign| stderr.contains(sign))
        {
            return Err(ErrorEvent::new(
                422,
                "memory_limit",
                "This document needs more memory than a slice may use",
            )
            .with_details(&format!(
                "A slice may use {} MiB.",
                config.memory_limit >> 20
            )));
        }

        if signal == Some(libc::SIGXCPU) {
            return Err(ErrorEvent::new(
                422,
                "cpu_limit",
                "Reading this document took too much processing time",
            ));
        }

        return Err(crashed("slice_crashed", "Extraction failed"));
    }

    if over {
        return Err(ErrorEvent::new(
            422,
            "output_too_large",
            "The text of this slice is too large",
        ));
    }

    let mut output = output;
    let Some(split) = output.iter().position(|byte| *byte == b'\n') else {
        return Err(crashed("extraction_failed", "Extraction failed"));
    };
    let Ok(header) = serde_json::from_slice::<Header>(&output[..split]) else {
        return Err(crashed("extraction_failed", "Extraction failed"));
    };
    // The payload is what is left in the buffer: moved down, not copied into a second one.
    output.drain(..=split);

    let payload = output;

    if header.ok {
        Ok(ChildOutput {
            empty: header.empty,
            payload,
        })
    } else {
        // The child's own error event: forward its fields, not a second wrapper.
        match serde_json::from_slice::<serde_json::Value>(&payload) {
            Ok(value) => Err(ErrorEvent::from_value(value)),
            Err(_) => Err(crashed("extraction_failed", "Extraction failed")),
        }
    }
}
