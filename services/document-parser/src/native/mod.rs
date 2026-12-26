//! The native server: the same extraction as the Worker, in a container, on any file size.
//!
//! One job per instance is the deployment model (plan 041, decision 1a), and the API is shaped
//! for a Durable Object driving it:
//!
//! - `GET /health`: also `placement` (country, location, region from the runtime's `CLOUDFLARE_*` variables, or null).
//! - `PUT /jobs/{id}/parts/{n}`: one part of the file (at most 64 MiB), streamed to disk.
//! - `POST /jobs/{id}/extract?format=plain|markdown&mime=…&ocr=0|1&parts=N`: assembles the parts
//!   and streams NDJSON events: `meta`, one `slice` per slice, then `done` or `error`.
//! - `DELETE /jobs/{id}`: cancel the job and delete its files.
//!
//! Every extraction runs in a child process of this same binary (`--extract-slice`, see
//! `child.rs`), under `RLIMIT_AS` and `RLIMIT_CPU`, so a bad file ends one child and not the server.
//! The README's "Native server" section is the reference for the API and the limits.

mod child;
pub(crate) mod email;
#[cfg(test)]
mod formats_tests;
mod inputs;
mod job;
#[cfg(all(test, feature = "ocr"))]
mod ocr_tests;
#[cfg(feature = "ocr")]
mod orientation;

use std::{
    collections::{HashMap, HashSet},
    convert::Infallible,
    path::PathBuf,
    process::ExitCode,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    Router,
    body::Body,
    extract::{DefaultBodyLimit, Path as UrlPath, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::{
    io::AsyncWriteExt,
    sync::{mpsc, watch},
};
use xberg::SecurityLimits;

// `super`, not `crate`: the server binary compiles `lib.rs` as a module of its own.
use super::{
    ExtractFailure, ExtractOptions, extract_document_with,
    shape::{ContentFormat, ErrorBody, ExtractResponse, normalize_mime, parse_format},
};

pub use child::run as run_extract_slice;

/// How many threads each pool of a child may have, whatever the host reports. Every thread reserves
/// address space (a stack, and under glibc a 64 MiB malloc arena), and the child runs under
/// `RLIMIT_AS`. `available_parallelism()` already honours the affinity mask and the cgroup CPU
/// quota (rounded down: 2.5 cores is 2).
pub fn cpu_budget() -> usize {
    std::thread::available_parallelism()
        .map_or(1, std::num::NonZero::get)
        .clamp(1, 4)
}

/// A body refused before xberg read it (`inputs::check`).
#[derive(Debug)]
pub struct InputRefusal {
    pub(crate) status: u16,
    pub(crate) reason: &'static str,
    pub(crate) error: &'static str,
    pub(crate) details: String,
}

/// The type to read `body` as, or the refusal (see `inputs`).
pub(crate) fn check_input(body: &[u8], mime: &str) -> Result<String, ExtractFailure> {
    inputs::check(body, mime).map(|checked| checked.mime)
}

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;

/// The most pages of one document: xberg's `max_pages` on the Worker is 600, here 20,000.
/// Checked from the PDF's page count before any slice is cut.
pub const MAX_PAGES: usize = 20_000;
/// The most pages of one job that go to Tesseract (a scanned page costs about 2.4 s at half a vCPU).
pub const MAX_OCR_PAGES: usize = 2_000;
/// The largest body of one `PUT /jobs/{id}/parts/{n}`, under the 100 MiB request-body cap of a
/// Durable Object's call to its container.
pub const MAX_PART_BYTES: u64 = 64 * MIB;
/// xberg's archive and content limits per slice: 2 GiB inflated, 512 MiB of text (the Worker's
/// are 48 MiB and 32 MiB).
const MAX_ARCHIVE_BYTES: usize = (2 * GIB) as usize;
const MAX_CONTENT_BYTES: usize = (512 * MIB) as usize;

/// The security limits of a native extraction. `slides.rs` has its own reread budget, so raising
/// `max_archive_size` here does not loosen it.
pub fn limits(max_pages: usize) -> SecurityLimits {
    SecurityLimits {
        max_pages: Some(max_pages),
        max_archive_size: MAX_ARCHIVE_BYTES,
        max_content_size: MAX_CONTENT_BYTES,
        ..SecurityLimits::default()
    }
}

/// The server's settings. Every field has an environment variable (`Config::from_env`); the
/// defaults are the deployment's, and the others exist for the tests and for a smaller instance.
#[derive(Debug, Clone)]
pub struct Config {
    pub bind: String,
    pub port: u16,
    /// Where jobs keep their files: `<jobs_dir>/<id>/{parts,in,slice-N.pdf}`.
    pub jobs_dir: PathBuf,
    /// Pages of a PDF slice, and the same when the job runs OCR.
    pub slice_pages: u32,
    pub ocr_slice_pages: u32,
    /// Wall time of one slice (xberg's `extraction_timeout_secs`; the server kills the child 30 s later).
    pub slice_timeout: Duration,
    pub job_timeout: Duration,
    /// How often a `ping` event goes out while a job runs. A client that has gone is noticed when a
    /// write fails, and a slice can be silent for two minutes.
    pub ping_interval: Duration,
    /// `RLIMIT_AS` and `RLIMIT_CPU` of each child, and of qpdf.
    pub memory_limit: u64,
    pub cpu_limit_secs: u64,
    pub max_pages: usize,
    pub max_ocr_pages: usize,
    /// The program that runs a slice: this binary, unless overridden.
    pub child_exe: PathBuf,
    pub qpdf: PathBuf,
    /// A job's files: its parts, and what is read of them. A job is one file, so this is the file.
    pub max_job_bytes: u64,
    /// The most parts a job may have; by default its size in full parts, and one more for a short last one.
    pub max_parts: u32,
    /// How long a body may go without a chunk before its upload is dropped.
    pub put_idle_timeout: Duration,
    /// The most time one part's upload may take, however steadily it arrives.
    pub put_timeout: Duration,
    /// How long a job that was uploaded to and never extracted is kept.
    pub upload_ttl: Duration,
    /// The most of a child's stdout the server holds.
    pub max_child_output: u64,
    /// Wall time of one qpdf call.
    pub qpdf_timeout: Duration,
}

fn env_or<T: std::str::FromStr>(name: &str, default: T) -> T {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

impl Config {
    pub fn from_env() -> Self {
        let max_job_bytes = env_or("DOC_PARSER_MAX_JOB_BYTES", 2 * GIB);

        Self {
            bind: env_or("BIND", "0.0.0.0".to_owned()),
            port: env_or("PORT", 8080),
            jobs_dir: PathBuf::from(env_or("DOC_PARSER_JOBS_DIR", "/tmp/jobs".to_owned())),
            slice_pages: env_or("DOC_PARSER_SLICE_PAGES", 200).max(1),
            ocr_slice_pages: env_or("DOC_PARSER_OCR_SLICE_PAGES", 10).max(1),
            slice_timeout: Duration::from_secs(env_or("DOC_PARSER_SLICE_TIMEOUT_SECS", 120)),
            job_timeout: Duration::from_secs(env_or("DOC_PARSER_JOB_TIMEOUT_SECS", 2 * 60 * 60)),
            ping_interval: Duration::from_secs(env_or("DOC_PARSER_PING_SECS", 5).max(1)),
            memory_limit: env_or("DOC_PARSER_MEMORY_LIMIT_BYTES", 3 * GIB),
            cpu_limit_secs: env_or("DOC_PARSER_CPU_LIMIT_SECS", 600),
            max_pages: env_or("DOC_PARSER_MAX_PAGES", MAX_PAGES),
            max_ocr_pages: env_or("DOC_PARSER_MAX_OCR_PAGES", MAX_OCR_PAGES),
            child_exe: std::env::var_os("DOC_PARSER_CHILD_EXE")
                .map(PathBuf::from)
                .or_else(|| std::env::current_exe().ok())
                .unwrap_or_else(|| PathBuf::from("server")),
            qpdf: PathBuf::from(env_or("DOC_PARSER_QPDF", "qpdf".to_owned())),
            max_job_bytes,
            max_parts: env_or(
                "DOC_PARSER_MAX_PARTS",
                u32::try_from(max_job_bytes / MAX_PART_BYTES + 1).unwrap_or(u32::MAX),
            ),
            put_idle_timeout: Duration::from_secs(
                env_or("DOC_PARSER_PUT_IDLE_TIMEOUT_SECS", 60).max(1),
            ),
            put_timeout: Duration::from_secs(env_or("DOC_PARSER_PUT_TIMEOUT_SECS", 15 * 60).max(1)),
            upload_ttl: Duration::from_secs(env_or("DOC_PARSER_UPLOAD_TTL_SECS", 15 * 60).max(1)),
            max_child_output: env_or("DOC_PARSER_MAX_CHILD_OUTPUT_BYTES", 600 * MIB),
            qpdf_timeout: Duration::from_secs(env_or("DOC_PARSER_QPDF_TIMEOUT_SECS", 300)),
        }
    }

    fn slice_size(&self, ocr: bool) -> u32 {
        if ocr {
            self.ocr_slice_pages
        } else {
            self.slice_pages
        }
    }
}

/// An `error` event, or the JSON body of a refusal: `{ type, status, reason, error, … }`, built
/// from the Worker's `ErrorBody` so a caller reads the same fields on both.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorEvent {
    #[serde(rename = "type")]
    kind: &'static str,
    status: u16,
    reason: String,
    #[serde(flatten)]
    body: ErrorBody,
    /// A finished event from a child process, sent as it is.
    #[serde(skip)]
    raw: Option<serde_json::Value>,
}

impl ErrorEvent {
    fn new(status: u16, reason: &str, error: &str) -> Self {
        Self::from_body(status, reason, ErrorBody::new(error, None))
    }

    fn from_body(status: u16, reason: &str, mut body: ErrorBody) -> Self {
        // `reason` is a field of the event itself; the flattened body must not repeat it.
        body.reason = None;

        Self {
            kind: "error",
            status,
            reason: reason.to_owned(),
            body,
            raw: None,
        }
    }

    /// An `error` event a child wrote: sent on unchanged.
    fn from_value(value: serde_json::Value) -> Self {
        let mut event = Self::new(500, "extraction_failed", "Extraction failed");

        event.reason = value["reason"]
            .as_str()
            .unwrap_or("extraction_failed")
            .to_owned();
        event.raw = Some(value);
        event
    }

    pub(crate) fn from_failure(failure: &ExtractFailure, max_pages: usize) -> Self {
        Self::from_body(
            failure.status(),
            failure.reason(),
            failure.body_for(max_pages),
        )
    }

    fn with_details(mut self, details: &str) -> Self {
        self.body.details = Some(details.to_owned());
        self
    }

    fn with_scanned(mut self, scanned: bool) -> Self {
        self.body.scanned = Some(scanned);
        self
    }

    fn with_max_pages(mut self, max_pages: usize) -> Self {
        self.body.max_pages = Some(max_pages);
        self
    }

    fn line(&self) -> Vec<u8> {
        let mut line = match &self.raw {
            Some(raw) => serde_json::to_vec(raw),
            None => serde_json::to_vec(self),
        }
        .unwrap_or_default();

        line.push(b'\n');
        line
    }
}

/// Whether `id` may name a job directory: letters, digits, `_` and `-`, 1 to 64 of them. Nothing
/// that is a path separator or a dot gets through, so no id leaves the jobs directory.
pub fn valid_job_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// A part number: plain decimal digits, at most six.
fn parse_part_number(value: &str) -> Option<u32> {
    if value.is_empty() || value.len() > 6 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }

    value.parse().ok()
}

type Running = Arc<Mutex<HashMap<String, watch::Sender<bool>>>>;
type Jobs = Arc<Mutex<HashMap<String, JobMeta>>>;

/// What the server knows of a job whose files are on its disk. There is at most one: the instance
/// is one job's (plan 041, decision 1a), and a second id is refused while this one exists.
struct JobMeta {
    /// Bytes on disk for the job's parts, including the part being written.
    bytes: u64,
    /// The size of each finished part, by number.
    sizes: HashMap<u32, u64>,
    /// Uploads in progress.
    puts: u32,
    /// The part numbers of those: a second upload of one of them is refused.
    inflight: HashSet<u32>,
    extracting: bool,
    touched: Instant,
    /// Which creation of this id it is. A job that was deleted and made again is another job, and
    /// what an upload of the first still does must not reach it.
    generation: u64,
}

/// Counts creations of jobs, and the temporary files of uploads.
static SERIAL: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
struct AppState {
    config: Arc<Config>,
    /// The jobs whose extraction is in progress, and the flag that cancels each.
    running: Running,
    jobs: Jobs,
}

/// A job's entries in `running` and `jobs`, removed when the job ends however it ends. It must be
/// dropped after the job's directory is removed: a new job is let in once the entry is gone.
struct Registration {
    running: Running,
    jobs: Jobs,
    id: String,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Ok(mut running) = self.running.lock() {
            running.remove(&self.id);
        }

        if let Ok(mut jobs) = self.jobs.lock() {
            jobs.remove(&self.id);
        }
    }
}

/// One upload in progress. While it lives the job counts it; when it ends without a finished part
/// (a broken connection, a refusal) its bytes are given back and its temporary file is removed, and
/// a job left with no part at all is forgotten, so a failed first upload does not hold the instance.
/// It only touches the job of its own generation.
struct PutGuard {
    jobs: Jobs,
    id: String,
    number: u32,
    dir: PathBuf,
    generation: u64,
    /// This upload's own file: no other upload of the part writes to it.
    temp: PathBuf,
    written: u64,
    committed: bool,
}

impl PutGuard {
    /// Counts `n` more bytes of this part against the job; `false` over `limit`, or when the job
    /// is no longer the one this upload began on.
    fn add(&mut self, n: u64, limit: u64) -> bool {
        let Ok(mut jobs) = self.jobs.lock() else {
            return false;
        };
        let Some(meta) = jobs.get_mut(&self.id) else {
            return false;
        };

        if meta.generation != self.generation || meta.bytes + n > limit {
            return false;
        }

        meta.bytes += n;
        self.written += n;
        true
    }

    /// Installs the finished upload as the part, replacing the one before it, if the job is still
    /// this upload's. Under the lock, so a deleted and recreated job is never written to.
    fn install(&mut self) -> std::io::Result<()> {
        let gone = || std::io::Error::other("the job was deleted");
        let mut jobs = self.jobs.lock().map_err(|_| gone())?;
        let meta = jobs.get_mut(&self.id).ok_or_else(gone)?;

        if meta.generation != self.generation {
            return Err(gone());
        }

        std::fs::rename(
            &self.temp,
            self.dir.join("parts").join(self.number.to_string()),
        )?;

        self.committed = true;

        if let Some(old) = meta.sizes.insert(self.number, self.written) {
            meta.bytes = meta.bytes.saturating_sub(old);
        }

        Ok(())
    }
}

impl Drop for PutGuard {
    fn drop(&mut self) {
        let mut forget = None;

        if let Ok(mut jobs) = self.jobs.lock()
            && let Some(meta) = jobs.get_mut(&self.id)
            && meta.generation == self.generation
        {
            meta.puts = meta.puts.saturating_sub(1);
            meta.inflight.remove(&self.number);
            meta.touched = Instant::now();

            if !self.committed {
                meta.bytes = meta.bytes.saturating_sub(self.written);
            }

            if meta.puts == 0 && meta.sizes.is_empty() && !meta.extracting {
                jobs.remove(&self.id);

                // Under the lock, as DELETE does: an id made again meanwhile has a place of its own.
                if let Some(jobs_dir) = self.dir.parent() {
                    forget = retire_files(jobs_dir, &self.id);
                }
            }
        }

        if !self.committed {
            let _ = std::fs::remove_file(&self.temp);
        }

        if let Some(gone) = forget {
            let _ = std::fs::remove_dir_all(gone);
        }
    }
}

/// Takes a job's files out of its place at once, under the lock that decides who has the id, and
/// deletes them afterwards: an id made again meanwhile has an empty place of its own.
fn retire_files(jobs_dir: &std::path::Path, id: &str) -> Option<PathBuf> {
    let dir = jobs_dir.join(id);
    let gone = jobs_dir.join(format!(".gone-{}", SERIAL.fetch_add(1, Ordering::Relaxed)));

    std::fs::rename(&dir, &gone).ok().map(|()| gone)
}

/// Forgets, and deletes the files of, every job that was uploaded to and never extracted for
/// `ttl`: the caller that was to extract it is gone.
async fn expire_uploads(state: AppState) {
    let every =
        (state.config.upload_ttl / 2).clamp(Duration::from_millis(250), Duration::from_secs(30));
    let mut ticks = tokio::time::interval(every);

    loop {
        ticks.tick().await;

        let expired: Vec<(String, Option<PathBuf>)> = state.jobs.lock().map_or_else(
            |_| Vec::new(),
            |mut jobs| {
                let ids: Vec<String> = jobs
                    .iter()
                    .filter(|(_, meta)| {
                        !meta.extracting
                            && meta.puts == 0
                            && meta.touched.elapsed() > state.config.upload_ttl
                    })
                    .map(|(id, _)| id.clone())
                    .collect();

                ids.into_iter()
                    .map(|id| {
                        jobs.remove(&id);

                        let gone = retire_files(&state.config.jobs_dir, &id);

                        (id, gone)
                    })
                    .collect()
            },
        );

        for (id, gone) in expired {
            eprintln!("job {id}: expired without an extract");

            if let Some(gone) = gone {
                let _ = tokio::fs::remove_dir_all(gone).await;
            }
        }
    }
}

fn refuse(status: StatusCode, error: &str) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        serde_json::json!({ "error": error }).to_string(),
    )
        .into_response()
}

/// Where the runtime put this container, from the variables Cloudflare sets inside it
/// (`CLOUDFLARE_COUNTRY_A2`, `CLOUDFLARE_LOCATION`, `CLOUDFLARE_REGION`). `None` when none is set, as
/// on a laptop. Read from the server's own environment, which the child's `env_clear` does not touch.
fn placement(var: impl Fn(&str) -> Option<String>) -> Option<serde_json::Value> {
    let get = |name: &str| var(name).filter(|value| !value.is_empty());
    let (country, location, region) = (
        get("CLOUDFLARE_COUNTRY_A2"),
        get("CLOUDFLARE_LOCATION"),
        get("CLOUDFLARE_REGION"),
    );

    if country.is_none() && location.is_none() && region.is_none() {
        return None;
    }

    Some(serde_json::json!({ "country": country, "location": location, "region": region }))
}

async fn health(State(state): State<AppState>) -> Response {
    let active = state.running.lock().map_or(0, |running| running.len());

    (
        [(header::CONTENT_TYPE, "application/json")],
        serde_json::json!({
            "status": "ok",
            "activeJobs": active,
            "ocr": cfg!(feature = "ocr"),
            "placement": placement(|name| std::env::var(name).ok()),
        })
        .to_string(),
    )
        .into_response()
}

async fn put_part(
    State(state): State<AppState>,
    UrlPath((id, number)): UrlPath<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let config = &state.config;
    let Some(number) = valid_job_id(&id)
        .then(|| parse_part_number(&number))
        .flatten()
        .filter(|number| *number < config.max_parts)
    else {
        return refuse(StatusCode::BAD_REQUEST, "Invalid job id or part number");
    };
    let declared = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());

    if declared.is_some_and(|length| length > MAX_PART_BYTES) {
        return refuse(StatusCode::PAYLOAD_TOO_LARGE, "A part is at most 64 MiB");
    }

    let generation;

    // Let the upload in: the job exists, or it is the only one. One job per instance, and no part
    // once its extraction has started.
    {
        let Ok(mut jobs) = state.jobs.lock() else {
            return refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Server state unavailable",
            );
        };

        if !jobs.contains_key(&id) && !jobs.is_empty() {
            return refuse(StatusCode::CONFLICT, "Another job is on this instance");
        }

        let meta = jobs.entry(id.clone()).or_insert_with(|| JobMeta {
            bytes: 0,
            sizes: HashMap::new(),
            puts: 0,
            inflight: HashSet::new(),
            extracting: false,
            touched: Instant::now(),
            generation: SERIAL.fetch_add(1, Ordering::Relaxed),
        });

        if meta.extracting {
            return refuse(StatusCode::CONFLICT, "The job is already extracting");
        }

        // A caller that retries a part its first try of is still sending (it gave up on its side)
        // gets a 409, and the first try stands: two uploads of one part never interleave.
        if meta.inflight.contains(&number) {
            return refuse(StatusCode::CONFLICT, "This part is already being uploaded");
        }

        if declared.is_some_and(|length| meta.bytes + length > config.max_job_bytes) {
            let forget = meta.puts == 0 && meta.sizes.is_empty();

            if forget {
                jobs.remove(&id);
            }

            return refuse(StatusCode::PAYLOAD_TOO_LARGE, "A job is at most 2 GiB");
        }

        meta.puts += 1;
        meta.inflight.insert(number);
        meta.touched = Instant::now();
        generation = meta.generation;
    }

    let dir = config.jobs_dir.join(&id);
    let parts = dir.join("parts");
    let mut guard = PutGuard {
        jobs: state.jobs.clone(),
        id: id.clone(),
        number,
        dir: dir.clone(),
        generation,
        temp: parts.join(format!(
            "{number}.{}.tmp",
            SERIAL.fetch_add(1, Ordering::Relaxed)
        )),
        written: 0,
        committed: false,
    };
    // The directory is made under the lock that says whose the id is: a DELETE that came between
    // the admission and here has already forgotten the job, and leaves no empty directory.
    let created = {
        use std::os::unix::fs::DirBuilderExt;

        let Ok(jobs) = state.jobs.lock() else {
            return refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Server state unavailable",
            );
        };

        if !jobs
            .get(&id)
            .is_some_and(|meta| meta.generation == generation)
        {
            return refuse(StatusCode::CONFLICT, "The job is gone");
        }

        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&parts)
    };

    if let Err(error) = created {
        eprintln!(
            "part {id}/{number}: cannot create {}: {error}",
            parts.display()
        );

        return refuse(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not store the part",
        );
    }

    let partial = guard.temp.clone();

    // The idle timeout stops a body that goes quiet, and this one a body that trickles.
    let spooled = tokio::time::timeout(
        config.put_timeout,
        spool(
            body,
            &partial,
            &mut guard,
            config.max_job_bytes,
            config.put_idle_timeout,
        ),
    )
    .await
    .unwrap_or(Err(SpoolError::Idle));

    match spooled {
        Ok(0) => refuse(StatusCode::BAD_REQUEST, "A part has at least one byte"),
        Ok(bytes) => match guard.install() {
            Ok(()) => (
                [(header::CONTENT_TYPE, "application/json")],
                serde_json::json!({ "part": number, "bytes": bytes }).to_string(),
            )
                .into_response(),
            Err(error) => {
                eprintln!("part {id}/{number}: not stored: {error}");

                refuse(StatusCode::CONFLICT, "The job is gone")
            }
        },
        Err(SpoolError::TooLarge) => {
            refuse(StatusCode::PAYLOAD_TOO_LARGE, "A part is at most 64 MiB")
        }
        Err(SpoolError::JobTooLarge) => {
            refuse(StatusCode::PAYLOAD_TOO_LARGE, "A job is at most 2 GiB")
        }
        Err(SpoolError::Idle) => {
            eprintln!(
                "part {id}/{number}: no data for {:?}",
                config.put_idle_timeout
            );

            refuse(StatusCode::REQUEST_TIMEOUT, "The part stopped arriving")
        }
        Err(SpoolError::Io(error)) => {
            // A broken upload: the half-written file is not a part.
            eprintln!("part {id}/{number}: {error}");

            refuse(StatusCode::BAD_REQUEST, "The part did not arrive")
        }
    }
}

enum SpoolError {
    TooLarge,
    JobTooLarge,
    /// No chunk of the body for the idle timeout.
    Idle,
    Io(std::io::Error),
}

/// Streams the body to `path` chunk by chunk, so no part is ever held in memory, and stops at the
/// part cap and at the job's byte budget whatever `Content-Length` said.
async fn spool(
    body: Body,
    path: &std::path::Path,
    guard: &mut PutGuard,
    job_limit: u64,
    idle: Duration,
) -> Result<u64, SpoolError> {
    let mut file = tokio::fs::File::create(path)
        .await
        .map_err(SpoolError::Io)?;
    let mut stream = body.into_data_stream();
    let mut total = 0u64;

    // A body that stops arriving ends the upload: it would hold the instance for as long as the
    // connection is left open.
    while let Some(chunk) = tokio::time::timeout(idle, stream.next())
        .await
        .map_err(|_| SpoolError::Idle)?
    {
        let chunk = chunk.map_err(|error| SpoolError::Io(std::io::Error::other(error)))?;

        total += chunk.len() as u64;

        if total > MAX_PART_BYTES {
            return Err(SpoolError::TooLarge);
        }

        if !guard.add(chunk.len() as u64, job_limit) {
            return Err(SpoolError::JobTooLarge);
        }

        file.write_all(&chunk).await.map_err(SpoolError::Io)?;
    }

    file.flush().await.map_err(SpoolError::Io)?;

    Ok(total)
}

#[derive(Debug, Deserialize)]
struct ExtractQuery {
    format: Option<String>,
    mime: Option<String>,
    ocr: Option<String>,
    /// How many parts the file was sent in (numbered from 0). Required: the caller knows, and a
    /// part that never arrived is then a refusal and not a shorter file.
    parts: u32,
    /// Where a resumed job goes on: the first page to read. Pages before it are skipped when slicing
    /// and the page numbers stay the document's. Absent or 1 reads everything.
    #[serde(rename = "fromPage")]
    from_page: Option<u32>,
}

async fn extract(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
    Query(query): Query<ExtractQuery>,
) -> Response {
    if !valid_job_id(&id) {
        return refuse(StatusCode::BAD_REQUEST, "Invalid job id");
    }

    let Some(format) = parse_format(query.format.as_deref()) else {
        return refuse(StatusCode::BAD_REQUEST, "Unknown format");
    };
    let ocr = match query.ocr.as_deref() {
        None | Some("0" | "false") => false,
        Some("1" | "true") => true,
        Some(_) => return refuse(StatusCode::BAD_REQUEST, "ocr is 0 or 1"),
    };

    if ocr && !cfg!(feature = "ocr") {
        return refuse(StatusCode::BAD_REQUEST, "This image has no OCR");
    }

    if query.parts == 0 || query.parts > state.config.max_parts {
        return refuse(
            StatusCode::BAD_REQUEST,
            "parts is 1 up to the most parts a job has",
        );
    }

    let from_page = query.from_page.unwrap_or(1);

    if from_page == 0 {
        return refuse(StatusCode::BAD_REQUEST, "fromPage is 1 or more");
    }

    // The job must have been uploaded to, with no upload still running, and not be extracting.
    {
        let Ok(mut jobs) = state.jobs.lock() else {
            return refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Server state unavailable",
            );
        };
        let Some(meta) = jobs.get_mut(&id) else {
            return refuse(StatusCode::NOT_FOUND, "No parts uploaded for this job");
        };

        if meta.extracting {
            return refuse(StatusCode::CONFLICT, "The job is already extracting");
        }

        if meta.puts > 0 {
            return refuse(StatusCode::CONFLICT, "A part is still arriving");
        }

        meta.extracting = true;
    }

    let (cancel, cancelled) = watch::channel(false);
    let registration = {
        let Ok(mut running) = state.running.lock() else {
            return refuse(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Server state unavailable",
            );
        };

        running.insert(id.clone(), cancel);

        Registration {
            running: state.running.clone(),
            jobs: state.jobs.clone(),
            id: id.clone(),
        }
    };
    // One line in flight: a client that reads slowly holds the job, not the server's memory.
    let (events, receiver) = mpsc::channel::<Result<Vec<u8>, Infallible>>(1);
    let params = job::Params {
        format,
        mime: normalize_mime(query.mime.as_deref()),
        ocr,
        parts: query.parts,
        from_page: from_page.max(1),
    };

    tokio::spawn(job::run(
        state.config.clone(),
        id,
        params,
        job::Ctl::new(events, cancelled),
        registration,
    ));

    // The receiver lives in the response body: a client that goes away drops it, which the job
    // sees as `Sender::closed` and cancels.
    let stream = futures_util::stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|item| (item, receiver))
    });

    (
        [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(stream),
    )
        .into_response()
}

async fn delete_job(State(state): State<AppState>, UrlPath(id): UrlPath<String>) -> Response {
    if !valid_job_id(&id) {
        return refuse(StatusCode::BAD_REQUEST, "Invalid job id");
    }

    // A job that is running keeps its entry until it has gone, so no other takes its place, and
    // is cancelled; one that is not is forgotten. Its files are moved aside under the same lock,
    // so a job made again with this id at once has an empty place of its own.
    let gone = {
        let running = state.running.lock();
        let mut jobs = state.jobs.lock();

        match (running, jobs.as_mut()) {
            (Ok(running), Ok(jobs)) => {
                let is_running = running.get(&id).inspect(|cancel| {
                    let _ = cancel.send(true);
                });

                if is_running.is_none() {
                    jobs.remove(&id);
                }

                retire_files(&state.config.jobs_dir, &id)
            }
            _ => None,
        }
    };

    if let Some(gone) = gone {
        let _ = tokio::fs::remove_dir_all(gone).await;
    }

    StatusCode::NO_CONTENT.into_response()
}

fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/jobs/{id}/parts/{n}", put(put_part))
        .route("/jobs/{id}/extract", post(extract))
        .route("/jobs/{id}", delete(delete_job))
        // The body of a part is counted while it is streamed, not by axum's 2 MB default.
        .layer(DefaultBodyLimit::disable())
        .with_state(state)
}

/// Resolves on SIGTERM or SIGINT, after cancelling every running job so their streams end and the
/// server can stop (`docker stop` sends SIGTERM to PID 1).
async fn shutdown(running: Running) {
    use tokio::signal::unix::{SignalKind, signal};

    let (Ok(mut term), Ok(mut int)) = (
        signal(SignalKind::terminate()),
        signal(SignalKind::interrupt()),
    ) else {
        return std::future::pending().await;
    };

    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }

    if let Ok(running) = running.lock() {
        for cancel in running.values() {
            let _ = cancel.send(true);
        }
    }

    // A client that never reads must not keep the process up.
    tokio::spawn(async {
        tokio::time::sleep(Duration::from_secs(10)).await;
        std::process::exit(0);
    });
}

/// Whether `path` may be the jobs directory, whose contents the server deletes at start: not `/`,
/// not a directory of the system or of a user, which is any path of fewer than two components or
/// the home directory, and no `..`.
fn check_jobs_dir(path: &std::path::Path, home: Option<&std::path::Path>) -> Result<(), String> {
    use std::path::Component;

    let normal = path
        .components()
        .filter(|part| matches!(part, Component::Normal(_)))
        .count();

    if !path.is_absolute()
        || normal < 2
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
        || home.is_some_and(|home| home.components().eq(path.components()))
    {
        return Err(format!(
            "DOC_PARSER_JOBS_DIR {} is not a directory the server may empty: it must be an absolute path of at least two components, not a home directory",
            path.display()
        ));
    }

    Ok(())
}

/// Creates the jobs directory if it is missing, and deletes what the server made in it: its
/// children named like a job id or `.gone-N`, and not the directory itself (a link is removed, not
/// followed).
fn prepare_jobs_dir(path: &std::path::Path) -> std::io::Result<()> {
    let home = std::env::var_os("HOME").map(PathBuf::from);

    check_jobs_dir(path, home.as_deref())
        .map_err(|message| std::io::Error::new(std::io::ErrorKind::InvalidInput, message))?;
    std::fs::create_dir_all(path)?;

    for entry in std::fs::read_dir(path)?.flatten() {
        // Only what the server makes: a job's directory, or one moved aside. A directory that is
        // somebody else's, set here by mistake, is left as it is.
        let name = entry.file_name();
        let ours = name.to_str().is_some_and(|name| {
            valid_job_id(name)
                || name.strip_prefix(".gone-").is_some_and(|serial| {
                    !serial.is_empty() && serial.bytes().all(|byte| byte.is_ascii_digit())
                })
        });

        if !ours {
            continue;
        }

        let child = entry.path();
        let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
        let _ = if is_dir {
            std::fs::remove_dir_all(&child)
        } else {
            std::fs::remove_file(&child)
        };
    }

    Ok(())
}

async fn serve() -> std::io::Result<()> {
    let config = Arc::new(Config::from_env());

    // A missing model would leave turned pages unstraightened without a word, so it stops the server here.
    #[cfg(feature = "ocr")]
    {
        orientation::check(|name| std::env::var(name).ok()).map_err(std::io::Error::other)?;
        orientation::probe(|name| std::env::var(name).ok())
            .await
            .map_err(std::io::Error::other)?;
    }

    let state = AppState {
        config: config.clone(),
        running: Arc::default(),
        jobs: Arc::default(),
    };

    // Whatever a stopped server left is nobody's: the instance starts with an empty disk.
    prepare_jobs_dir(&config.jobs_dir)?;
    tokio::spawn(expire_uploads(state.clone()));

    let listener = tokio::net::TcpListener::bind((config.bind.as_str(), config.port)).await?;

    eprintln!("document-parser listening on {}", listener.local_addr()?);

    let running = state.running.clone();

    axum::serve(listener, router(state))
        .with_graceful_shutdown(shutdown(running))
        .await
}

/// `server --healthcheck`: the Dockerfile's `HEALTHCHECK` (the slim image has no curl).
fn healthcheck() -> ExitCode {
    use std::io::{Read, Write};

    let config = Config::from_env();
    let address = format!("127.0.0.1:{}", config.port);
    let Ok(mut stream) = std::net::TcpStream::connect(&address) else {
        return ExitCode::FAILURE;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut reply = String::new();

    if stream
        .write_all(b"GET /health HTTP/1.0\r\n\r\n")
        .and_then(|()| stream.read_to_string(&mut reply))
        .is_err()
    {
        return ExitCode::FAILURE;
    }

    if reply.starts_with("HTTP/1.0 200") || reply.starts_with("HTTP/1.1 200") {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

/// The server binary's `main`.
pub fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();

    match args.get(1).map(String::as_str) {
        Some("--extract-slice") => run_extract_slice(),
        Some("--healthcheck") => healthcheck(),
        _ => {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            match runtime.block_on(serve()) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) => {
                    eprintln!("document-parser: {error}");
                    ExitCode::FAILURE
                }
            }
        }
    }
}

/// The inclusive page ranges of a PDF of `total` pages, `size` pages each.
fn plan_slices(total: u32, size: u32) -> Vec<(u32, u32)> {
    (1..=total)
        .step_by(size.max(1) as usize)
        .map(|from| (from, from.saturating_add(size - 1).min(total)))
        .collect()
}

/// The slices of `plan_slices` that a job resumed at `from_page` still has to read: those wholly before
/// it are dropped, and one that holds it starts there. Page numbers stay the document's.
fn resume_slices(slices: Vec<(u32, u32)>, from_page: u32) -> Vec<(u32, u32)> {
    slices
        .into_iter()
        .filter(|&(_, to)| to >= from_page)
        .map(|(from, to)| (from.max(from_page), to))
        .collect()
}

/// What a job on `pages` pages is refused for, if anything: the page cap, or the OCR page cap.
fn page_refusal(config: &Config, pages: u32, ocr: bool) -> Option<ErrorEvent> {
    let pages = pages as usize;

    if pages > config.max_pages {
        return Some(
            ErrorEvent::new(422, "too_many_pages", "Too many pages")
                .with_details(&format!(
                    "This document has more than {} pages. Split it into smaller files.",
                    config.max_pages
                ))
                .with_max_pages(config.max_pages),
        );
    }

    if ocr && pages > config.max_ocr_pages {
        return Some(
            ErrorEvent::new(422, "too_many_ocr_pages", "Too many pages to read with OCR")
                .with_details(&format!(
                    "OCR reads at most {} pages of one document.",
                    config.max_ocr_pages
                ))
                .with_max_pages(config.max_ocr_pages),
        );
    }

    None
}

// A `ContentFormat` is a value of the child's command line, in `child.rs`.
pub(crate) fn format_arg(format: ContentFormat) -> &'static str {
    match format {
        ContentFormat::Plain => "plain",
        ContentFormat::Markdown => "markdown",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_childs_thread_budget_is_between_one_and_four_cores() {
        assert!((1..=4).contains(&cpu_budget()));
    }

    #[test]
    fn reports_placement_from_the_runtime_variables_or_null() {
        let set = |name: &str| match name {
            "CLOUDFLARE_COUNTRY_A2" => Some("DE".to_owned()),
            "CLOUDFLARE_LOCATION" => Some("fra".to_owned()),
            "CLOUDFLARE_REGION" => Some("WEUR".to_owned()),
            _ => None,
        };

        assert_eq!(
            placement(set),
            Some(serde_json::json!({ "country": "DE", "location": "fra", "region": "WEUR" }))
        );
        assert_eq!(placement(|_| None), None);
        assert_eq!(placement(|_| Some(String::new())), None);
        assert_eq!(
            placement(|name| (name == "CLOUDFLARE_COUNTRY_A2").then(|| "FR".to_owned())),
            Some(serde_json::json!({ "country": "FR", "location": null, "region": null }))
        );
    }

    #[test]
    fn refuses_a_jobs_dir_the_server_must_not_empty() {
        let home = std::path::Path::new("/home/someone");

        for path in [
            "/",
            "/tmp",
            "/home",
            "/home/someone",
            "relative/dir",
            "/tmp/a/../..",
            "",
        ] {
            assert!(
                check_jobs_dir(std::path::Path::new(path), Some(home)).is_err(),
                "{path:?}"
            );
        }

        for path in ["/tmp/jobs", "/var/lib/parser", "/home/someone/jobs"] {
            assert!(
                check_jobs_dir(std::path::Path::new(path), Some(home)).is_ok(),
                "{path:?}"
            );
        }
    }

    #[test]
    fn accepts_plain_job_ids_and_refuses_the_rest() {
        for id in ["a", "job-1", "A_b-9", &"x".repeat(64)] {
            assert!(valid_job_id(id), "{id}");
        }

        for id in [
            "",
            &"x".repeat(65),
            "..",
            ".",
            "a/b",
            "a\\b",
            "../etc",
            "a b",
            "a.b",
            "a\0b",
            "é",
            "a%2Fb",
        ] {
            assert!(!valid_job_id(id), "{id:?}");
        }
    }

    #[test]
    fn parses_only_decimal_part_numbers() {
        assert_eq!(parse_part_number("0"), Some(0));
        assert_eq!(parse_part_number("123456"), Some(123_456));

        for value in ["", "1234567", "-1", "+1", "1.0", "0x1", " 1", "1/2", ".."] {
            assert_eq!(parse_part_number(value), None, "{value:?}");
        }
    }

    #[test]
    fn plans_contiguous_slices_that_cover_every_page() {
        assert_eq!(plan_slices(5, 2), vec![(1, 2), (3, 4), (5, 5)]);
        assert_eq!(plan_slices(4, 2), vec![(1, 2), (3, 4)]);
        assert_eq!(plan_slices(3, 200), vec![(1, 3)]);
        assert_eq!(plan_slices(1, 1), vec![(1, 1)]);
        assert_eq!(resume_slices(plan_slices(5, 2), 1), plan_slices(5, 2));
        assert_eq!(resume_slices(plan_slices(5, 2), 3), vec![(3, 4), (5, 5)]);
        assert_eq!(resume_slices(plan_slices(5, 2), 4), vec![(4, 4), (5, 5)]);
        assert_eq!(resume_slices(plan_slices(5, 2), 6), vec![]);

        let slices = plan_slices(4_397, 200);

        assert_eq!(slices.len(), 22);
        assert_eq!(slices.first(), Some(&(1, 200)));
        assert_eq!(slices.last(), Some(&(4_201, 4_397)));
        assert!(slices.windows(2).all(|pair| pair[0].1 + 1 == pair[1].0));
    }

    #[test]
    fn refuses_a_job_over_the_page_caps() {
        let config = Config::from_env();

        assert!(page_refusal(&config, 20_000, false).is_none());
        assert!(
            page_refusal(&config, 20_001, false)
                .is_some_and(|event| event.reason == "too_many_pages")
        );
        assert!(page_refusal(&config, 2_000, true).is_none());
        assert!(
            page_refusal(&config, 2_001, true)
                .is_some_and(|event| event.reason == "too_many_ocr_pages")
        );
        // Without OCR the longer document is fine.
        assert!(page_refusal(&config, 2_001, false).is_none());
    }

    #[test]
    fn an_error_event_carries_the_workers_error_fields() {
        let event = ErrorEvent::new(422, "too_many_pages", "Too many pages").with_max_pages(20_000);
        let line = String::from_utf8(event.line()).unwrap();
        let value: serde_json::Value = serde_json::from_str(line.trim()).unwrap();

        assert!(line.ends_with('\n'));
        assert_eq!(value["type"], "error");
        assert_eq!(value["status"], 422);
        assert_eq!(value["reason"], "too_many_pages");
        assert_eq!(value["error"], "Too many pages");
        assert_eq!(value["maxPages"], 20_000);
    }

    #[test]
    fn native_limits_raise_the_archive_and_content_caps_only() {
        let limits = limits(MAX_PAGES);

        assert_eq!(limits.max_pages, Some(20_000));
        assert_eq!(limits.max_archive_size, 2 * 1024 * 1024 * 1024);
        assert_eq!(limits.max_content_size, 512 * 1024 * 1024);
        assert_eq!(
            limits.max_compression_ratio,
            SecurityLimits::default().max_compression_ratio
        );
        assert_eq!(
            limits.max_files_in_archive,
            SecurityLimits::default().max_files_in_archive
        );
    }
}
