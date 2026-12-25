//! Native HTTP server around `extract_document`, for the container image (spike).
//!
//! `POST /extract?format=plain|markdown&slice=N&slicer=qpdf|lopdf`
//!   - no `slice`: the body goes to a temp file, then one `extract_document`; the reply is the
//!     same JSON as the Worker's.
//!   - `slice=N` on a PDF: the file is cut into N-page slices (qpdf, or lopdf in a child
//!     process), each extracted in turn, and one NDJSON line per slice is streamed back.
//!
//! `POST /upload`: streams the body to disk and reports the byte count (body-size probe).
//! `GET /health`. Subcommand `server slice <in.pdf> <outdir> <pages>`: the lopdf slicer.
//!
//! A client disconnect drops the response body; that cancels the xberg token, which stops the
//! page loop of the slice in hand.

#![allow(dead_code)]

#[path = "lib.rs"]
mod parser;

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicU64, Ordering},
};

use axum::{
    Router,
    body::Body,
    extract::{DefaultBodyLimit, Query, Request},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::StreamExt;
use parser::{
    extract_document_with,
    shape::{ContentFormat, normalize_mime, parse_format},
};
use serde::Deserialize;
use tokio::{io::AsyncWriteExt, sync::mpsc};
use xberg::cancellation::CancellationToken;

static JOBS: AtomicU64 = AtomicU64::new(0);

#[derive(Deserialize)]
struct Params {
    format: Option<String>,
    slice: Option<u32>,
    slicer: Option<String>,
}

/// Cancels on drop: a handler future dropped by a disconnect still stops the work.
struct CancelOnDrop(CancellationToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// Removes the job's temp directory when the job ends, however it ends.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fail(status: StatusCode, message: impl Into<String>) -> Response {
    (status, message.into()).into_response()
}

/// Streams the request body to `path` chunk by chunk; returns the byte count.
async fn spool(body: Body, path: &Path) -> std::io::Result<u64> {
    let mut file = tokio::fs::File::create(path).await?;
    let mut stream = body.into_data_stream();
    let mut total = 0u64;

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(std::io::Error::other)?;

        total += chunk.len() as u64;
        file.write_all(&chunk).await?;
    }

    file.flush().await?;

    Ok(total)
}

fn new_job_dir() -> std::io::Result<TempDir> {
    let dir = std::env::temp_dir().join(format!(
        "job-{}-{}",
        std::process::id(),
        JOBS.fetch_add(1, Ordering::Relaxed)
    ));

    std::fs::create_dir_all(&dir)?;

    Ok(TempDir(dir))
}

async fn upload(request: Request) -> Response {
    let dir = match new_job_dir() {
        Ok(dir) => dir,
        Err(error) => return fail(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };

    match spool(request.into_body(), &dir.0.join("in")).await {
        Ok(bytes) => format!("{{\"bytes\":{bytes}}}\n").into_response(),
        Err(error) => fail(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

async fn extract(Query(params): Query<Params>, headers: HeaderMap, request: Request) -> Response {
    let Some(format) = parse_format(params.format.as_deref()) else {
        return fail(StatusCode::BAD_REQUEST, "Unknown format");
    };
    let mime = normalize_mime(headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()));
    let dir = match new_job_dir() {
        Ok(dir) => dir,
        Err(error) => return fail(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
    };
    let input = dir.0.join("in");

    if let Err(error) = spool(request.into_body(), &input).await {
        return fail(StatusCode::BAD_REQUEST, error.to_string());
    }

    let token = CancellationToken::new();

    match params.slice {
        Some(pages) if pages > 0 && mime == "application/pdf" => {
            let slicer = params.slicer.unwrap_or_else(|| "qpdf".to_owned());
            let (tx, rx) = mpsc::channel::<Vec<u8>>(4);

            tokio::spawn(async move {
                // The receiver lives in the response body; when the client goes it is dropped,
                // and `closed()` resolves even while a slice is still being extracted. The
                // work then winds down cooperatively through the cancelled token.
                let work = run_slices(dir, input, pages, slicer, format, token.clone(), tx.clone());

                tokio::pin!(work);
                tokio::select! {
                    () = &mut work => {}
                    () = tx.closed() => {
                        eprintln!("client gone: cancelling");
                        token.cancel();
                        work.await;
                    }
                }
            });

            let stream = futures_util::stream::unfold(rx, |mut rx| async move {
                rx.recv().await.map(|line| (Ok::<_, std::io::Error>(line), rx))
            });

            Response::builder()
                .header(header::CONTENT_TYPE, "application/x-ndjson")
                .body(Body::from_stream(stream))
                .unwrap()
        }
        _ => {
            let _guard = CancelOnDrop(token.clone());
            let body = match tokio::fs::read(&input).await {
                Ok(body) => body,
                Err(error) => return fail(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()),
            };

            drop(dir);

            match extract_document_with(body, mime, format, Some(token)).await {
                Ok(response) => (
                    [(header::CONTENT_TYPE, "application/json")],
                    serde_json::to_vec(&response).unwrap(),
                )
                    .into_response(),
                Err(failure) => {
                    eprintln!("extraction failed: {failure:?}");
                    fail(StatusCode::INTERNAL_SERVER_ERROR, "Extraction failed")
                }
            }
        }
    }
}

async fn page_count(input: &Path) -> Result<u32, String> {
    let out = tokio::process::Command::new("qpdf")
        .arg("--show-npages")
        .arg(input)
        .output()
        .await
        .map_err(|e| e.to_string())?;

    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse()
        .map_err(|_| format!("qpdf: {}", String::from_utf8_lossy(&out.stderr)))
}

async fn run_slices(
    dir: TempDir,
    input: PathBuf,
    pages: u32,
    slicer: String,
    format: ContentFormat,
    token: CancellationToken,
    tx: mpsc::Sender<Vec<u8>>,
) {
    let _guard = CancelOnDrop(token.clone());
    let send = |value: serde_json::Value| {
        let tx = tx.clone();

        async move {
            let mut line = serde_json::to_vec(&value).unwrap();

            line.push(b'\n');
            tx.send(line).await.is_ok()
        }
    };
    let total = match page_count(&input).await {
        Ok(total) => total,
        Err(error) => {
            send(serde_json::json!({ "type": "error", "error": error })).await;
            return;
        }
    };
    let ranges: Vec<(u32, u32)> = (1..=total)
        .step_by(pages as usize)
        .map(|from| (from, (from + pages - 1).min(total)))
        .collect();

    if !send(serde_json::json!({ "type": "meta", "pages": total, "slices": ranges.len() })).await {
        return;
    }

    if slicer == "lopdf" {
        let status = tokio::process::Command::new(std::env::current_exe().unwrap())
            .arg("slice")
            .arg(&input)
            .arg(&dir.0)
            .arg(pages.to_string())
            .stdout(Stdio::null())
            .status()
            .await;

        if !status.is_ok_and(|s| s.success()) {
            send(serde_json::json!({ "type": "error", "error": "lopdf slicer failed" })).await;
            return;
        }
    }

    let mut chars = 0usize;

    for (index, (from, to)) in ranges.iter().copied().enumerate() {
        if token.is_cancelled() {
            eprintln!("cancelled before slice {from}-{to}");
            return;
        }

        let slice = dir.0.join(format!("slice-{index}.pdf"));

        if slicer != "lopdf" {
            let status = tokio::process::Command::new("qpdf")
                .arg("--empty")
                .arg("--pages")
                .arg(&input)
                .arg(format!("{from}-{to}"))
                .arg("--")
                .arg(&slice)
                .status()
                .await;

            // qpdf exits 3 for "succeeded with warnings".
            if !status.is_ok_and(|s| matches!(s.code(), Some(0 | 3))) {
                send(serde_json::json!({ "type": "error", "error": "qpdf failed", "from": from }))
                    .await;
                return;
            }
        }

        let started = std::time::Instant::now();
        let body = tokio::fs::read(&slice).await.unwrap_or_default();

        let _ = tokio::fs::remove_file(&slice).await;

        match extract_document_with(body, "application/pdf".into(), format, Some(token.clone()))
            .await
        {
            Ok(response) => {
                let n = response.content.chars().count()
                    + response
                        .pages
                        .iter()
                        .flatten()
                        .map(|p| p.content.chars().count())
                        .sum::<usize>();

                chars += n;

                let line = serde_json::json!({
                    "type": "slice", "from": from, "to": to, "chars": n,
                    "ms": started.elapsed().as_millis() as u64,
                });

                if !send(line).await {
                    return;
                }
            }
            Err(failure) => {
                eprintln!("slice {from}-{to} failed: {failure:?}");
                send(serde_json::json!({ "type": "error", "error": "slice failed", "from": from }))
                    .await;
                return;
            }
        }
    }

    send(serde_json::json!({ "type": "done", "chars": chars })).await;
}

/// The lopdf slicer: loads the PDF once, and for each range clones it, drops the other pages
/// and unreferenced objects, and saves `slice-<i>.pdf`.
fn slice_with_lopdf(input: &Path, outdir: &Path, pages: u32) -> Result<(), String> {
    let doc = lopdf::Document::load(input).map_err(|e| e.to_string())?;
    let total = doc.get_pages().len() as u32;

    for (index, from) in (1..=total).step_by(pages as usize).enumerate() {
        let to = (from + pages - 1).min(total);
        let mut part = doc.clone();
        let drop: Vec<u32> = (1..=total).filter(|p| *p < from || *p > to).collect();

        part.delete_pages(&drop);
        part.prune_objects();
        part.save(outdir.join(format!("slice-{index}.pdf")))
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();

    if args.get(1).map(String::as_str) == Some("slice") {
        let pages = args[4].parse().expect("pages");

        if let Err(error) = slice_with_lopdf(Path::new(&args[2]), Path::new(&args[3]), pages) {
            eprintln!("slice: {error}");
            std::process::exit(1);
        }

        return;
    }

    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/extract", post(extract))
        .route("/upload", post(upload))
        .layer(DefaultBodyLimit::disable());
    let port = std::env::var("PORT").unwrap_or_else(|_| "8080".into());
    let listener = tokio::net::TcpListener::bind(format!("0.0.0.0:{port}"))
        .await
        .unwrap();

    axum::serve(listener, app).await.unwrap();
}
