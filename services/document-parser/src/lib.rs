//! The document-parser service: a Rust Worker on the `xberg` crate.
//!
//! `POST /extract` — raw document bytes in the body, the document's MIME type
//! as `Content-Type` → `{ content, mimeType, tables, metadata }`, plus `pages`
//! for a paged document in Markdown mode (`packages/service-sdk/openapi/document-parser.json`). `GET /health` and
//! `GET /health/live` answer liveness.
//!
//! PRIVATE: no workers.dev URL and no route, so the backend's
//! `SERVICE_DOCUMENT_PARSER` service binding is the only way in, and there is no
//! auth here.

mod attributes;
mod diagrams;
mod package;
mod shape;
mod slides;
#[cfg(test)]
mod test_fixtures;

use futures_util::{Stream, StreamExt};
use serde::Serialize;
use worker::{Context, Env, Method, Request, Response, Result, console_error, event};

use xberg::{
    ExtractInput, ExtractionConfig, ExtractionErrorItem, OutputFormat, PageConfig, SecurityLimits,
};

use crate::shape::{
    ContentFormat, ErrorBody, ExtractResponse, ExtractedPage, ExtractedTable, MAX_DOCUMENT_BYTES,
    append_diagram_text, body_capacity, declared_length, declared_length_exceeds, is_docx, is_html,
    is_paged, is_slides, may_be_slides, may_be_xml, normalize_mime, parse_format, prune_nulls,
    retry_as_plain_text, strip_heading_attributes, too_large,
};

/// Linear memory size in bytes. Wasm memory only grows, so this is the isolate's
/// high-water mark — the number to hold against the 128 MB per-isolate limit.
fn wasm_memory_bytes() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        core::arch::wasm32::memory_size(0) * 65_536
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

fn json<T: Serialize>(status: u16, body: &T) -> Result<Response> {
    let response = Response::from_json(body)?.with_status(status);
    let headers = response.headers();

    headers.set("cache-control", "no-store")?;
    headers.set("x-content-type-options", "nosniff")?;

    Ok(response)
}

fn error(status: u16, error: &str, details: Option<String>) -> Result<Response> {
    json(status, &ErrorBody::new(error, details))
}

/// xberg's defaults (500 MB archives, 100 MB content) are sized for a server,
/// not a 128 MB isolate.
fn security_limits() -> SecurityLimits {
    SecurityLimits {
        max_archive_size: 48 * 1024 * 1024,
        max_content_size: 32 * 1024 * 1024,
        ..SecurityLimits::default()
    }
}

/// The extraction config. `Plain` is exactly what the Worker always ran with;
/// `Markdown` changes only the output format, and per-page content for the
/// paged formats (see `ExtractedPage`).
fn config(format: ContentFormat, mime_type: &str) -> ExtractionConfig {
    let mut config = ExtractionConfig {
        // The result cache is file-backed; a Worker has no filesystem and no use for it.
        use_cache: false,
        security_limits: Some(security_limits()),
        // The response holds nothing of a file inside a document: an embedding, an
        // attachment, an archive entry that is not text. Extracting one would only
        // cost, and take a presentation past the check in `slides`.
        max_archive_depth: 0,
        ..ExtractionConfig::default()
    };

    if format == ContentFormat::Markdown {
        if !is_slides(mime_type) {
            config.output_format = OutputFormat::Markdown;
        }

        if is_paged(mime_type) {
            config.pages = Some(PageConfig {
                extract_pages: true,
                ..PageConfig::default()
            });
        }
    }

    config
}

/// Why an extraction produced no response body.
#[derive(Debug)]
pub enum ExtractFailure {
    /// xberg returned no document; the item is its first per-input error.
    Empty(Option<ExtractionErrorItem>),
    Xberg(xberg::XbergError),
    /// The package was not handed to xberg, for this reason.
    Refused(&'static str),
}

impl ExtractFailure {
    /// What the caller sees; xberg's own wording stays in the log.
    fn message(&self) -> &'static str {
        let unsupported = match self {
            Self::Empty(item) => item
                .as_ref()
                .is_some_and(|item| item.error_type == "unsupported_format"),
            Self::Xberg(error) => matches!(error, xberg::XbergError::UnsupportedFormat(_)),
            Self::Refused(_) => false,
        };

        if unsupported {
            "Unsupported format"
        } else {
            "Could not parse this document"
        }
    }

    fn details(&self) -> Option<String> {
        match self {
            Self::Empty(item) => item.as_ref().map(|item| format!("{item:?}")),
            Self::Xberg(error) => Some(error.to_string()),
            Self::Refused(reason) => Some((*reason).to_owned()),
        }
    }
}

async fn run_xberg(
    body: Vec<u8>,
    mime_type: String,
    format: ContentFormat,
) -> xberg::Result<xberg::ExtractionResult> {
    let config = config(format, &mime_type);

    if !retry_as_plain_text(&mime_type) {
        return xberg::extract(ExtractInput::from_bytes(body, mime_type, None), &config).await;
    }

    // Only text is retried, so the clone is of a text file, never a large PDF.
    match xberg::extract(
        ExtractInput::from_bytes(body.clone(), mime_type, None),
        &config,
    )
    .await
    {
        Err(xberg::XbergError::UnsupportedFormat(_)) => {
            xberg::extract(ExtractInput::from_bytes(body, "text/plain", None), &config).await
        }
        other => other,
    }
}

/// Extracts one document and shapes it into the `/extract` response.
pub async fn extract_document(
    body: Vec<u8>,
    mime_type: String,
    format: ContentFormat,
) -> core::result::Result<ExtractResponse, ExtractFailure> {
    // Read before xberg takes the body, so a 25 MB document is never copied.
    let diagrams = if is_docx(&mime_type) {
        diagrams::docx_diagram_text(&body, security_limits().max_files_in_archive)
    } else {
        None
    };

    // Before the attribute check, which reads every part of a package: this one
    // refuses a package whose entries share bytes first, as it would.
    if may_be_slides(&mime_type) {
        slides::check_presentation(&body, &security_limits()).map_err(ExtractFailure::Refused)?;
    }

    if may_be_xml(&mime_type) {
        let scope = if is_html(&mime_type) {
            attributes::Scope::Math
        } else {
            attributes::Scope::All
        };

        attributes::check_document(&body, scope, &security_limits())
            .map_err(ExtractFailure::Refused)?;
    }

    let result = run_xberg(body, mime_type.clone(), format)
        .await
        .map_err(ExtractFailure::Xberg)?;
    let first_error = result.errors.into_iter().next();
    let Some(mut document) = result.results.into_iter().next() else {
        return Err(ExtractFailure::Empty(first_error));
    };

    // xberg fills `pages` for DOCX too (one page, no real pagination), so only
    // the paged formats take their pages from it. Slides keep plain text, so
    // their pages are plain too (see `shape::is_slides`). The pages are moved
    // out, not copied: a paged document's text is held once.
    let markdown = format == ContentFormat::Markdown && !is_slides(&mime_type);
    let paged = format == ContentFormat::Markdown && is_paged(&mime_type);
    let (mut content, pages) = match document.pages.take() {
        Some(pages) if paged && !pages.is_empty() => (
            String::new(),
            Some(
                pages
                    .into_iter()
                    .map(|page| {
                        let text = if markdown {
                            page.content
                        } else {
                            strip_heading_attributes(&page.content)
                        };

                        ExtractedPage::new(page.page_number, text)
                    })
                    .collect(),
            ),
        ),
        _ if markdown => (document.content, None),
        _ => (strip_heading_attributes(&document.content), None),
    };

    // A DOCX is never paged, so its whole text is in `content`.
    if let Some(diagrams) = diagrams {
        debug_assert!(pages.is_none(), "diagram text belongs after the last page");
        append_diagram_text(&mut content, &diagrams);
    }

    Ok(ExtractResponse {
        content,
        pages,
        mime_type: document.mime_type.into_owned(),
        tables: document
            .tables
            .into_iter()
            .map(|table| ExtractedTable {
                markdown: table.markdown,
                page_number: table.page_number,
            })
            .collect(),
        metadata: serde_json::to_value(&document.metadata)
            .map(prune_nulls)
            .unwrap_or(serde_json::Value::Null),
    })
}

/// The body, or `None` once it passes `max` bytes — counted while streaming, so
/// a body without (or lying about) `Content-Length` is cut off at the cap
/// instead of being buffered whole first.
/// Generic over the chunk stream so the cap is tested on the host, without a
/// workerd request; `handle_extract` passes the request's own `ByteStream`.
async fn read_capped<S>(mut stream: S, max: usize, capacity: usize) -> Result<Option<Vec<u8>>>
where
    S: Stream<Item = Result<Vec<u8>>> + Unpin,
{
    let mut body = Vec::with_capacity(capacity);

    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;

        if body.len() + chunk.len() > max {
            return Ok(None);
        }

        body.extend_from_slice(&chunk);
    }

    Ok(Some(body))
}

async fn handle_extract(mut req: Request) -> Result<Response> {
    let formats: Vec<String> = req
        .url()?
        .query_pairs()
        .filter(|(key, _)| key == "format")
        .map(|(_, value)| value.into_owned())
        .collect();
    // A repeated `format` is ambiguous, so it is refused whatever the order.
    let format = match formats.as_slice() {
        [] => parse_format(None),
        [only] => parse_format(Some(only)),
        _ => None,
    };
    let Some(format) = format else {
        return error(
            400,
            "Unknown format",
            Some("Use format=markdown, or omit it for plain text.".to_owned()),
        );
    };

    let headers = req.headers();
    let mime_type = normalize_mime(headers.get("content-type")?.as_deref());

    let content_length = headers.get("content-length")?;

    if declared_length_exceeds(content_length.as_deref(), MAX_DOCUMENT_BYTES) {
        return json(413, &too_large(MAX_DOCUMENT_BYTES));
    }

    let capacity = body_capacity(
        declared_length(content_length.as_deref()),
        MAX_DOCUMENT_BYTES,
    );
    let Some(body) = read_capped(req.stream()?, MAX_DOCUMENT_BYTES, capacity).await? else {
        return json(413, &too_large(MAX_DOCUMENT_BYTES));
    };

    if body.is_empty() {
        return error(400, "Empty request body", None);
    }

    match extract_document(body, mime_type, format).await {
        Ok(response) => json(200, &response),
        Err(failure) => {
            if let Some(details) = failure.details() {
                console_error!("extraction failed: {details}");
            }

            error(500, "Extraction failed", Some(failure.message().to_owned()))
        }
    }
}

#[event(fetch)]
async fn fetch(req: Request, _env: Env, _ctx: Context) -> Result<Response> {
    let path = req.path();

    match (req.method(), path.as_str()) {
        (Method::Get, "/health") => json(
            200,
            &serde_json::json!({ "healthy": true, "status": "ok", "wasmMemoryBytes": wasm_memory_bytes() }),
        ),
        (Method::Get, "/health/live") => json(200, &serde_json::json!({ "status": "live" })),
        (Method::Post, "/extract") => handle_extract(req).await,
        (_, "/extract" | "/health" | "/health/live") => error(405, "Method not allowed", None),
        _ => error(404, "Not found", None),
    }
}

#[cfg(test)]
mod tests {
    //! Real xberg extraction on the host, over the fixtures the workerd suite
    //! (`test/extract.test.ts`) also sends through the built Worker.

    use std::{
        future::Future,
        pin::pin,
        task::{Context, Poll, Waker},
    };

    use futures_util::stream;

    use super::*;
    use crate::{
        shape::{DOCX, PPTX},
        test_fixtures::{self, data_part},
    };

    /// xberg runs without a runtime here (`tokio-runtime` is off), so polling
    /// to completion is enough.
    fn block_on<F: Future>(future: F) -> F::Output {
        let mut future = pin!(future);
        let mut context = Context::from_waker(Waker::noop());

        loop {
            if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
                return value;
            }
        }
    }

    fn fixture(name: &str) -> Vec<u8> {
        std::fs::read(format!(
            "{}/test/fixtures/{name}",
            env!("CARGO_MANIFEST_DIR")
        ))
        .unwrap()
    }

    fn extract(name: &str, mime: &str) -> ExtractResponse {
        extract_as(name, mime, ContentFormat::Plain)
    }

    fn extract_as(name: &str, mime: &str, format: ContentFormat) -> ExtractResponse {
        extract_bytes(fixture(name), mime, format)
    }

    #[test]
    fn extracts_a_pdf() {
        let response = extract("sample.pdf", "application/pdf");

        assert!(response.content.contains("The capybara sits by the river."));
        assert_eq!(response.mime_type, "application/pdf");
    }

    #[test]
    fn extracts_a_docx_without_heading_attributes() {
        let response = extract("sample.docx", DOCX);

        assert!(
            response.content.starts_with("Quarterly Report\n"),
            "{}",
            response.content
        );
        assert!(response.content.contains("zebrafish"));
        assert!(!response.content.contains("style_name"));
        assert_eq!(
            response.tables,
            vec![ExtractedTable {
                markdown: "| Name | Score |\n| --- | --- |\n| Ada | 42 |\n".to_owned(),
                page_number: 1
            }]
        );
    }

    #[test]
    fn extracts_an_xlsx_table() {
        let response = extract(
            "sample.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        );

        assert!(response.content.contains("platypus"));
        assert!(response.tables[0].markdown.contains("| wombat | 3 |"));
    }

    #[test]
    fn extracts_a_pptx() {
        let response = extract("sample.pptx", PPTX);

        assert!(response.content.contains("narwhal"));
    }

    #[test]
    fn reads_unsupported_text_as_plain_text() {
        let response = block_on(extract_document(
            b"print('hello')\n".to_vec(),
            "text/x-python".to_owned(),
            ContentFormat::Plain,
        ))
        .unwrap();

        assert!(response.content.contains("print('hello')"));
    }

    #[test]
    fn plain_output_has_no_pages() {
        let response = extract("sample.pdf", "application/pdf");

        assert!(response.pages.is_none());
        assert!(response.content.contains("The capybara sits by the river."));
    }

    #[test]
    fn plain_config_is_unchanged_by_the_format_option() {
        let plain = config(ContentFormat::Plain, "application/pdf");

        assert_eq!(plain.output_format, OutputFormat::Plain);
        assert!(plain.pages.is_none());
    }

    #[test]
    fn markdown_keeps_docx_headings_and_tables() {
        let response = extract_as("sample.docx", DOCX, ContentFormat::Markdown);

        assert!(
            response.content.starts_with("# Quarterly Report\n\n"),
            "{}",
            response.content
        );
        assert!(response.content.contains("\n## Details\n"));
        assert!(response.content.contains("| Ada | 42 |"));
        assert!(!response.content.contains("style_name"));
        // DOCX has no pagination xberg can see, so it has no pages.
        assert!(response.pages.is_none());
        assert_eq!(response.tables.len(), 1);
        // Ingest appends a table only when its Markdown is missing from `content`.
        assert!(
            response
                .content
                .contains(response.tables[0].markdown.trim())
        );
    }

    #[test]
    fn markdown_keeps_xlsx_tables_in_place() {
        let response = extract_as(
            "sample.xlsx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ContentFormat::Markdown,
        );

        assert!(
            response.content.contains("## Inventory\n"),
            "{}",
            response.content
        );
        assert_eq!(response.tables.len(), 1);
        assert!(
            response
                .content
                .contains(response.tables[0].markdown.trim())
        );
    }

    /// The pages of a paged Markdown response, in order. Panics on a response without them.
    fn pages_of(response: &ExtractResponse) -> &[ExtractedPage] {
        response.pages.as_deref().expect("paged response")
    }

    #[test]
    fn markdown_returns_a_pdf_page_by_page_and_no_whole_text() {
        let response = extract_as("sample.pdf", "application/pdf", ContentFormat::Markdown);
        let pages = pages_of(&response);

        // The text is held once, in the pages: `content` is empty when they are there.
        assert!(response.content.is_empty());
        assert_eq!(pages[0].page_number, 1);
        assert!(pages[0].content.contains("The capybara sits by the river."));
        assert!(!pages[0].content.contains("<!-- PAGE"));
    }

    #[test]
    fn markdown_keeps_pdf_headings_on_their_page() {
        let response = extract_as(
            "headed-pages.pdf",
            "application/pdf",
            ContentFormat::Markdown,
        );
        let pages = pages_of(&response);

        // The fixture's heading repeats on each page: each page carries its own copy.
        assert_eq!(pages[0].page_number, 1);
        assert!(pages[0].content.starts_with("# Rate limits\n"), "{pages:?}");
        assert!(pages[0].content.contains("Page 1 line 0"));
        assert!(!pages[0].content.contains("Page 2"));
        assert_eq!(pages[1].page_number, 2);
        assert!(pages[1].content.starts_with("# Rate limits\n"), "{pages:?}");
        assert!(pages[1].content.contains("Page 2 line 0"));
    }

    #[test]
    fn markdown_reads_slides_as_plain_text_page_by_page() {
        let response = extract_as("sample.pptx", PPTX, ContentFormat::Markdown);
        let pages = pages_of(&response);

        assert_eq!(pages[0].page_number, 1);
        assert!(pages.iter().any(|page| page.content.contains("narwhal")));
        // A slide's title and body share one line in xberg's Markdown, which would
        // make the whole slide a heading. Slides are not Markdown.
        assert!(
            pages.iter().all(|page| !page.content.contains("## ")),
            "{pages:?}"
        );
    }

    #[test]
    fn markdown_splits_a_two_page_pdf_at_its_pages() {
        let response = extract_as("two-pages.pdf", "application/pdf", ContentFormat::Markdown);
        let pages = pages_of(&response);

        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].page_number, 1);
        assert!(
            pages[0]
                .content
                .contains("The first page mentions the otter.")
        );
        assert!(!pages[0].content.contains("ibex"));
        assert_eq!(pages[1].page_number, 2);
        assert!(
            pages[1]
                .content
                .contains("The second page mentions the ibex.")
        );
        assert!(!pages[1].content.contains("otter"));
    }

    fn extract_bytes(body: Vec<u8>, mime: &str, format: ContentFormat) -> ExtractResponse {
        block_on(extract_document(body, mime.to_owned(), format)).unwrap()
    }

    /// What the code-built DOCX reads as with no diagram text in it.
    const PLAIN_DOCX: &str = "Release plan\nThe diagram shows the steps.";
    const MARKDOWN_DOCX: &str = "# Release plan\n\nThe diagram shows the steps.\n";

    #[test]
    fn appends_the_smartart_text_of_a_docx() {
        let diagram = data_part(&[&[], &["Draft"], &[""], &["Review"]]);
        let body = test_fixtures::docx(&[("word/diagrams/data1.xml", &diagram)]);

        for (format, text) in [
            (ContentFormat::Plain, PLAIN_DOCX),
            (ContentFormat::Markdown, MARKDOWN_DOCX),
        ] {
            assert_eq!(
                extract_bytes(body.clone(), DOCX, format).content,
                format!("{}\n\nDiagram text:\nDraft\nReview", text.trim_end())
            );
        }
    }

    #[test]
    fn leaves_a_docx_without_smartart_text_as_it_was() {
        let empty = data_part(&[&[], &[""]]);

        for body in [
            test_fixtures::docx(&[]),
            test_fixtures::docx(&[("word/diagrams/data1.xml", &empty)]),
        ] {
            for (format, text) in [
                (ContentFormat::Plain, PLAIN_DOCX),
                (ContentFormat::Markdown, MARKDOWN_DOCX),
            ] {
                assert_eq!(extract_bytes(body.clone(), DOCX, format).content, text);
            }
        }
    }

    // xberg reads a slide's diagram itself; this pins it, so nothing appends it twice.
    #[test]
    fn keeps_the_smartart_text_of_a_pptx_on_its_slide_once() {
        let body = test_fixtures::pptx_with_diagram_on_slide_2(&data_part(&[
            &[],
            &["Gather"],
            &[""],
            &["Publish"],
        ]));
        let plain = extract_bytes(body.clone(), PPTX, ContentFormat::Plain);

        assert_eq!(
            plain.content.matches("Gather").count(),
            1,
            "{}",
            plain.content
        );
        assert_eq!(
            plain.content.matches("Publish").count(),
            1,
            "{}",
            plain.content
        );
        assert!(!plain.content.contains("Diagram text:"));

        let response = extract_bytes(body, PPTX, ContentFormat::Markdown);
        let pages = pages_of(&response);

        assert_eq!(pages.len(), 2);
        assert!(!pages[0].content.contains("Gather"), "{pages:?}");
        assert_eq!(pages[1].page_number, 2);
        assert!(pages[1].content.contains("Process slide"), "{pages:?}");
        assert!(pages[1].content.contains("Gather"), "{pages:?}");
        assert!(pages[1].content.contains("Publish"), "{pages:?}");
    }

    #[test]
    fn metadata_has_no_nulls() {
        let response = extract("sample.docx", DOCX);

        assert!(
            !serde_json::to_string(&response.metadata)
                .unwrap()
                .contains("null")
        );
    }

    #[test]
    fn refuses_an_unsupported_binary() {
        let failure = block_on(extract_document(
            vec![0, 1, 2, 3],
            "application/x-unknown".to_owned(),
            ContentFormat::Plain,
        ))
        .unwrap_err();

        assert!(failure.details().is_some());
        assert_eq!(failure.message(), "Unsupported format");
    }

    #[test]
    fn caps_xberg_below_the_isolate_budget() {
        let limits = config(ContentFormat::Markdown, "application/pdf")
            .security_limits
            .unwrap();

        assert!(limits.max_archive_size < 64 * 1024 * 1024);
        assert!(limits.max_content_size < 64 * 1024 * 1024);
        assert!(limits.max_archive_size > MAX_DOCUMENT_BYTES);
    }

    /// Reads `chunks` through `read_capped` at `max` bytes.
    fn read_chunks(chunks: Vec<Vec<u8>>, max: usize) -> Option<Vec<u8>> {
        let stream = stream::iter(chunks.into_iter().map(Ok::<_, worker::Error>));

        block_on(read_capped(stream, max, 0)).unwrap()
    }

    #[test]
    fn read_capped_refuses_a_body_one_byte_past_the_cap() {
        assert_eq!(read_chunks(vec![vec![0; 6], vec![0; 5]], 10), None);
    }

    #[test]
    fn read_capped_accepts_a_body_of_exactly_the_cap() {
        assert_eq!(
            read_chunks(vec![vec![1; 6], vec![2; 4]], 10),
            Some([vec![1; 6], vec![2; 4]].concat())
        );
    }

    #[test]
    fn read_capped_counts_many_small_chunks_across_the_cap() {
        assert_eq!(read_chunks(vec![vec![0]; 11], 10), None);
        assert_eq!(read_chunks(vec![vec![0]; 10], 10), Some(vec![0; 10]));
    }

    /// A one-slide deck with `frames` frames on one diagram part, whose
    /// compressed data ends in `empty_blocks` that yield nothing.
    fn deck_rereading_a_diagram(frames: usize, empty_blocks: usize) -> Vec<u8> {
        let diagram = data_part(&[&[], &["Draft"]]);
        let slide = test_fixtures::diagram_frame("rId2").repeat(frames);

        test_fixtures::with_deflated_entry(
            test_fixtures::deck(&[1], &[slide], &[]),
            "ppt/diagrams/data1.xml",
            diagram.as_bytes(),
            empty_blocks,
            diagram.len(),
        )
    }

    fn refusal(body: Vec<u8>, mime: &str) -> Option<String> {
        let failure = block_on(extract_document(
            body,
            mime.to_owned(),
            ContentFormat::Plain,
        ))
        .unwrap_err();

        assert_eq!(failure.message(), "Could not parse this document");
        failure.details()
    }

    #[test]
    fn refuses_a_deck_with_too_many_frames_on_one_part() {
        for mime in [PPTX, "application/octet-stream"] {
            assert_eq!(
                refusal(
                    deck_rereading_a_diagram(slides::MAX_PART_FRAMES + 1, 0),
                    mime
                )
                .as_deref(),
                Some("presentation holds too many chart and diagram frames")
            );
        }
    }

    #[test]
    fn refuses_a_deck_whose_frames_reread_a_costly_part() {
        // 200,000 empty blocks are 1 MB to decode, 200 times over.
        assert_eq!(
            refusal(deck_rereading_a_diagram(200, 200_000), PPTX).as_deref(),
            Some("presentation reads too much chart, diagram and notes data")
        );
    }

    #[test]
    fn extracts_a_deck_at_the_frame_cap() {
        let body = deck_rereading_a_diagram(slides::MAX_PART_FRAMES, 0);
        let response = extract_bytes(body, PPTX, ContentFormat::Plain);

        assert_eq!(
            response.content.matches("Draft").count(),
            slides::MAX_PART_FRAMES
        );
    }

    #[test]
    fn refuses_a_deck_whose_slides_share_a_costly_notes_part() {
        let notes = test_fixtures::notes_part("Draft");
        // 200,000 empty blocks are 1 MB to decode, 60 times over.
        let body = test_fixtures::with_deflated_entry(
            test_fixtures::deck_with_notes(
                60,
                |_| "../notesSlides/notesSlide1.xml".to_owned(),
                &[],
            ),
            "ppt/notesSlides/notesSlide1.xml",
            notes.as_bytes(),
            200_000,
            notes.len(),
        );

        assert_eq!(
            refusal(body, PPTX).as_deref(),
            Some("presentation reads too much chart, diagram and notes data")
        );
    }

    #[test]
    fn extracts_nothing_from_inside_a_document() {
        let deck = test_fixtures::pptx_with_diagram_on_slide_2(&data_part(&[&["Gather"]]));
        let zipped =
            test_fixtures::zip_of(&[("readme.txt", b"Plain entry text."), ("deck.pptx", &deck)]);
        let embedded = test_fixtures::zip_of(&[
            ("ppt/presentation.xml", b"<presentation/>"),
            ("ppt/embeddings/deck.pptx", &deck),
        ]);

        for (body, mime) in [(zipped, "application/zip"), (embedded, PPTX)] {
            let result = block_on(run_xberg(body, mime.to_owned(), ContentFormat::Plain)).unwrap();

            assert!(result.results[0].children.is_none(), "{mime}");
        }
    }

    #[test]
    fn reads_the_text_entries_of_a_zip() {
        let body = test_fixtures::zip_of(&[("readme.txt", b"Plain entry text.")]);
        let response = extract_bytes(body, "application/zip", ContentFormat::Plain);

        assert!(
            response.content.contains("Plain entry text."),
            "{}",
            response.content
        );
    }

    #[test]
    fn refuses_a_pptx_whose_entries_share_data() {
        let mut package = test_fixtures::deck(&[1], &[String::new()], &[]);

        package
            .shallow_copy_file("ppt/slides/slide1.xml", "ppt/slides/slide2.xml")
            .unwrap();

        assert_eq!(
            refusal(package.finish().unwrap().into_inner(), PPTX).as_deref(),
            Some("presentation entries share data")
        );
    }

    /// The check reads a deck and changes nothing in it: these are the bytes the
    /// decks read as without it.
    #[test]
    fn reads_normal_decks_as_before() {
        let diagram = data_part(&[&[], &["Gather"], &[""], &["Publish"]]);

        let notes = test_fixtures::notes_part("Say hello");
        let noted = test_fixtures::deck_with_notes(
            2,
            |number| format!("../notesSlides/notesSlide{number}.xml"),
            &[
                ("ppt/notesSlides/notesSlide1.xml", &notes),
                ("ppt/notesSlides/notesSlide2.xml", &notes),
            ],
        );

        for (body, plain, pages) in [
            (
                noted.finish().unwrap().into_inner(),
                "  Slide 1\n\n  Slide 2",
                &["Slide 1", "Slide 2"][..],
            ),
            (
                fixture("sample.pptx"),
                "  Launch Plan The narwhal milestone ships in spring.",
                &["Launch Plan The narwhal milestone ships in spring."][..],
            ),
            (
                test_fixtures::pptx_with_diagram_on_slide_2(&diagram),
                "  Opening slide\n\n  Process slide\nGather\n\nPublish",
                &["Opening slide", "Process slide\nGather\n\nPublish"][..],
            ),
        ] {
            let response = extract_bytes(body.clone(), PPTX, ContentFormat::Plain);

            assert_eq!(response.content, plain);

            let response = extract_bytes(body, PPTX, ContentFormat::Markdown);
            let read: Vec<&str> = pages_of(&response)
                .iter()
                .map(|page| page.content.as_str())
                .collect();

            assert_eq!(read, pages);
        }
    }

    /// One document of each family, with one element of `attributes` attributes in
    /// a part xberg may read: Word, Excel and PowerPoint (`namespaces` of the
    /// attributes declaring namespaces), OpenDocument, EPUB, OPML, XML and SVG.
    fn documents_with_a_wide_element(
        attributes: usize,
        namespaces: usize,
    ) -> Vec<(&'static str, Vec<u8>, &'static str)> {
        let wide = test_fixtures::wide_element("w:wide", attributes, namespaces);
        let wrapped = |root: &str| format!("<{root}>{wide}</{root}>");
        let sheet = r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/>"#;
        let xlsx = test_fixtures::zip(&[
            ("xl/workbook.xml", "<workbook/>"),
            (
                "xl/worksheets/sheet1.xml",
                &format!("{sheet}{wide}</worksheet>"),
            ),
        ]);
        let odt = test_fixtures::zip(&[
            ("mimetype", "application/vnd.oasis.opendocument.text"),
            ("content.xml", &wrapped("office:document-content")),
        ]);
        let epub = test_fixtures::zip(&[
            ("mimetype", "application/epub+zip"),
            ("OEBPS/chapter.xhtml", &wrapped("html")),
        ]);
        let slide = test_fixtures::deck(&[1], std::slice::from_ref(&wide), &[])
            .finish()
            .unwrap()
            .into_inner();
        let styles = test_fixtures::docx(&[("word/styles.xml", &wrapped("w:styles"))]);

        vec![
            ("docx", styles.clone(), DOCX),
            (
                "docx macro",
                styles,
                "application/vnd.ms-word.document.macroEnabled.12",
            ),
            (
                "xlsx",
                xlsx.clone(),
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ),
            (
                "xlsm",
                xlsx,
                "application/vnd.ms-excel.sheet.macroEnabled.12",
            ),
            ("pptx", slide.clone(), PPTX),
            (
                "potm",
                slide,
                "application/vnd.ms-powerpoint.template.macroEnabled.12",
            ),
            ("odt", odt, "application/vnd.oasis.opendocument.text"),
            ("epub", epub, "application/epub+zip"),
            ("opml", wrapped("opml").into_bytes(), "text/x-opml"),
            ("xml", wrapped("root").into_bytes(), "application/xml"),
            ("svg", wrapped("svg").into_bytes(), "image/svg+xml"),
            (
                "sniffed",
                wrapped("root").into_bytes(),
                "application/octet-stream",
            ),
        ]
    }

    const TOO_MANY_ATTRIBUTES: &str = "document holds an XML element with too many attributes";
    const TOO_MANY_NAMESPACES: &str = "document declares too many XML namespaces";

    fn checked(body: &[u8], mime: &str) -> Result<(), &'static str> {
        let scope = if is_html(mime) {
            attributes::Scope::Math
        } else {
            attributes::Scope::All
        };

        attributes::check_document(body, scope, &security_limits())
    }

    #[test]
    fn refuses_an_element_with_too_many_attributes() {
        let over = attributes::MAX_ELEMENT_ATTRIBUTES + 1;

        for (family, body, mime) in documents_with_a_wide_element(over, 0) {
            assert_eq!(
                refusal(body, mime).as_deref(),
                Some(TOO_MANY_ATTRIBUTES),
                "{family}"
            );
        }
    }

    #[test]
    fn refuses_an_element_of_which_namespaces_are_too_many() {
        // Over the cap of the attributes too, so it is the namespaces that decide
        // below it.
        let over = attributes::MAX_ELEMENT_NAMESPACES + 1;

        for (family, body, mime) in documents_with_a_wide_element(over, over) {
            assert_eq!(
                refusal(body, mime).as_deref(),
                Some(TOO_MANY_NAMESPACES),
                "{family}"
            );
        }
    }

    #[test]
    fn reads_an_element_at_the_caps() {
        let cap = attributes::MAX_ELEMENT_ATTRIBUTES;
        let namespaces = attributes::MAX_ELEMENT_NAMESPACES;

        for declared in [0, namespaces] {
            for (family, body, mime) in documents_with_a_wide_element(cap, declared) {
                assert_eq!(checked(&body, mime), Ok(()), "{family}, {declared}");
            }
        }

        // A slide with this many namespaces is refused by the deck check.
        let (_, docx, _) = &documents_with_a_wide_element(cap, 0)[0];
        let response = extract_bytes(docx.clone(), DOCX, ContentFormat::Plain);

        assert!(response.content.contains("Release plan"));

        let (_, deck, _) = &documents_with_a_wide_element(cap, 0)[4];
        let response = extract_bytes(deck.clone(), PPTX, ContentFormat::Plain);

        assert_eq!(response.mime_type, PPTX);
    }

    #[test]
    fn counts_the_attributes_of_each_element_not_of_all() {
        let narrow = test_fixtures::wide_element("n", 300, 0).repeat(3);
        let body = format!("<root>{narrow}</root>").into_bytes();

        assert_eq!(checked(&body, "application/xml"), Ok(()));
    }

    /// `depth` nested elements declaring `each` namespaces apiece.
    fn nested_namespaces(depth: usize, each: usize) -> Vec<u8> {
        let open: String = (0..depth)
            .map(|level| {
                let declarations: String = (0..each)
                    .map(|index| format!(r#" xmlns:n{level}x{index}="urn:{level}""#))
                    .collect();

                format!("<e{level}{declarations}>")
            })
            .collect();
        let close: String = (0..depth)
            .rev()
            .map(|level| format!("</e{level}>"))
            .collect();

        format!("{open}<leaf/>{close}").into_bytes()
    }

    #[test]
    fn caps_the_namespaces_in_scope_across_nesting() {
        let each = attributes::MAX_ELEMENT_NAMESPACES;
        let at = attributes::MAX_NAMESPACES_IN_SCOPE / each;

        assert_eq!(
            checked(&nested_namespaces(at, each), "application/xml"),
            Ok(())
        );
        assert_eq!(
            checked(&nested_namespaces(at + 1, each), "application/xml"),
            Err(TOO_MANY_NAMESPACES)
        );
        // Siblings do not add up: each closes before the next opens.
        let siblings = format!("<r>{}</r>", "<s xmlns:a=\"u\"/>".repeat(1000));

        assert_eq!(checked(siblings.as_bytes(), "application/xml"), Ok(()));
        // Nor does one that is closed.
        let closed = [nested_namespaces(at, each), nested_namespaces(at, each)].concat();

        assert_eq!(checked(&closed, "application/xml"), Ok(()));
    }

    #[test]
    fn counts_a_malformed_attribute() {
        let keys: String = (0..=attributes::MAX_ELEMENT_ATTRIBUTES)
            .map(|index| format!(" k{index}"))
            .collect();

        assert_eq!(
            checked(format!("<root{keys}/>").as_bytes(), "application/xml"),
            Err(TOO_MANY_ATTRIBUTES)
        );
    }

    #[test]
    fn reads_a_part_whatever_its_name() {
        let wide = test_fixtures::wide_element("w", attributes::MAX_ELEMENT_ATTRIBUTES + 1, 0);
        let body = test_fixtures::docx(&[("word/embeddings/oleObject1.bin", &wide)]);

        assert_eq!(refusal(body, DOCX).as_deref(), Some(TOO_MANY_ATTRIBUTES));
    }

    #[test]
    fn reads_a_part_in_the_encoding_xberg_reads_it_in() {
        let wide = format!(
            "<chapter>{}</chapter>",
            test_fixtures::wide_element("p", attributes::MAX_ELEMENT_ATTRIBUTES + 1, 0)
        );
        let utf16 = |text: &str, byte_order_mark: &[u8], little: bool| {
            let mut bytes = byte_order_mark.to_vec();

            for unit in text.encode_utf16() {
                bytes.extend_from_slice(&if little {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                });
            }

            bytes
        };
        let latin1 = format!(
            "<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?>{}",
            wide.replace("<chapter>", "<chapter>caf\u{e9}")
        );
        let latin1: Vec<u8> = latin1
            .chars()
            .map(|c| u8::try_from(u32::from(c)).unwrap())
            .collect();
        let mut utf8 = b"\xEF\xBB\xBF".to_vec();

        utf8.extend_from_slice(wide.as_bytes());

        for (name, chapter) in [
            ("utf-16le", utf16(&wide, b"\xFF\xFE", true)),
            ("utf-16be", utf16(&wide, b"\xFE\xFF", false)),
            ("utf-16le, no mark", utf16(&wide, b"", true)),
            ("latin-1", latin1),
            ("utf-8 with a mark", utf8),
        ] {
            let epub = test_fixtures::zip_of(&[
                ("mimetype", b"application/epub+zip"),
                ("OEBPS/chapter.xhtml", &chapter),
            ]);

            assert_eq!(
                refusal(epub, "application/epub+zip").as_deref(),
                Some(TOO_MANY_ATTRIBUTES),
                "{name}"
            );
        }
    }

    #[test]
    fn reads_xml_glued_to_a_zip_footer() {
        let wide =
            test_fixtures::wide_element("outline", attributes::MAX_ELEMENT_ATTRIBUTES + 1, 0);
        let mut body = format!("<opml><body>{wide}</body></opml>").into_bytes();

        // An end of central directory record with no entries.
        body.extend_from_slice(b"PK\x05\x06");
        body.extend_from_slice(&[0; 18]);

        assert_eq!(
            refusal(body, "text/x-opml").as_deref(),
            Some(TOO_MANY_ATTRIBUTES)
        );
    }

    #[test]
    fn refuses_a_package_whose_entries_share_data() {
        let mut package = test_fixtures::writer(&[("word/a.xml", "<a/>")]);

        package
            .shallow_copy_file("word/a.xml", "word/b.xml")
            .unwrap();

        assert_eq!(
            refusal(package.finish().unwrap().into_inner(), DOCX).as_deref(),
            Some("document entries share data")
        );
    }

    #[test]
    fn refuses_xml_parts_that_inflate_past_the_archive_limit() {
        let limit = security_limits().max_archive_size;
        let body = test_fixtures::with_deflated_entry(
            test_fixtures::writer(&[]),
            "word/a.xml",
            b"<a/>",
            0,
            limit + 1,
        );

        assert_eq!(
            refusal(body, DOCX).as_deref(),
            Some("document XML parts inflate too far")
        );
    }

    #[test]
    fn reads_the_math_of_a_web_page() {
        let wide = test_fixtures::wide_element("mi", attributes::MAX_ELEMENT_ATTRIBUTES + 1, 0);
        let math = format!("<html><body><p>text</p><math><mrow>{wide}</mrow></math></body></html>");
        let elsewhere =
            format!("<html><body><div>{wide}</div><p>x<br><math><mi>x</mi></math></body></html>");
        let crowded = format!(
            "<html><body><math {}></math></body></html>",
            (0..=attributes::MAX_ELEMENT_NAMESPACES)
                .map(|index| format!(r#"xmlns:n{index}="u""#))
                .collect::<Vec<_>>()
                .join(" ")
        );

        assert_eq!(
            refusal(math.into_bytes(), "text/html").as_deref(),
            Some(TOO_MANY_ATTRIBUTES)
        );
        assert_eq!(
            refusal(crowded.into_bytes(), "text/html").as_deref(),
            Some(TOO_MANY_NAMESPACES)
        );
        assert_eq!(checked(elsewhere.as_bytes(), "text/html"), Ok(()));
    }

    #[test]
    fn leaves_what_is_not_xml_alone() {
        let wide = test_fixtures::wide_element("w", attributes::MAX_ELEMENT_ATTRIBUTES + 1, 0);
        let zipped = test_fixtures::zip_of(&[("readme.txt", wide.as_bytes())]);
        let archive = block_on(extract_document(
            zipped,
            "application/zip".to_owned(),
            ContentFormat::Plain,
        ));

        assert!(archive.is_ok());

        for body in [b"plain text".to_vec(), vec![0xD0, 0xCF, 0x11, 0xE0]] {
            assert_eq!(checked(&body, "application/xml"), Ok(()));
        }

        // Only a type xberg may read with an XML parser is checked.
        assert!(!shape::may_be_xml("application/zip"));
        assert!(!shape::may_be_xml("application/pdf"));
        assert!(shape::may_be_xml("text/html"));
    }

    #[test]
    fn reads_the_fixtures_as_before() {
        for name in ["sample.docx", "sample.xlsx", "sample.pptx"] {
            assert_eq!(
                checked(&fixture(name), "application/octet-stream"),
                Ok(()),
                "{name}"
            );
        }
    }
}
