//! Pure request/response shaping — everything here runs (and is tested) on the
//! host with `cargo test`; nothing touches the Workers runtime.

use encoding_rs::{CoderResult, Encoding, UTF_8, WINDOWS_1252};
use serde::Serialize;

/// The largest document the parser accepts, in bytes (25 MiB).
///
/// TODO: To support documents above 25 MB, move extraction to a Cloudflare
/// Container (xberg native server / Docker image) — a Worker isolate has 128 MB.
///
/// The file's size is not what fills the isolate. Measured on 2026-12-25 (xberg 1.5.5): wasm
/// memory is about 33 bytes per extracted character, so a text-dense PDF fills 128 MB at
/// about 3.3 M characters, roughly 950 pages (a 9 MB, 967-page PDF needed 122 MiB before the
/// request buffer and the JSON response). A sparse file reads at ~3.1× its size and goes much
/// further. `MAX_PAGES` in `lib.rs` refuses a long document early, at 600 pages. The backend
/// (`backend/lunora/lib/document-limits.ts`) and the web upload UI enforce the byte
/// number before a byte is sent; this is the backstop.
pub const MAX_DOCUMENT_BYTES: usize = 25 * 1024 * 1024;

/// The most text one document may come to, for xberg and for `decode_text`: Windows-1252
/// grows up to three times as UTF-8, so the cap on the body alone does not bound it.
pub const MAX_TEXT_BYTES: usize = 32 * 1024 * 1024;

/// What `POST /extract` returns as `content`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentFormat {
    /// xberg's plain-text rendering — the default, and what every caller got before `format` existed.
    Plain,
    /// Markdown: headings, lists and tables kept. Knowledge ingestion asks for it.
    Markdown,
}

/// The `format` query value. Absent means plain; `None` is an unknown value,
/// which the caller refuses rather than guessing at.
pub fn parse_format(value: Option<&str>) -> Option<ContentFormat> {
    match value {
        None | Some("plain") => Some(ContentFormat::Plain),
        Some("markdown") => Some(ContentFormat::Markdown),
        Some(_) => None,
    }
}

const PDF: &str = "application/pdf";
pub(crate) const PPTX: &str =
    "application/vnd.openxmlformats-officedocument.presentationml.presentation";
pub(crate) const DOCX: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

pub fn is_docx(mime: &str) -> bool {
    mime == DOCX
}

/// Puts the text of a document's diagrams after `content`, under a marker line:
/// xberg does not say where in the text a diagram sat.
pub fn append_diagram_text(content: &mut String, diagrams: &str) {
    content.truncate(content.trim_end().len());

    if !content.is_empty() {
        content.push_str("\n\n");
    }

    content.push_str("Diagram text:\n");
    content.push_str(diagrams);
}

/// Whether xberg's per-page content is real pagination (PDF) or real slides
/// (PPTX). DOCX and XLSX have none that xberg can see: a page number there
/// would be a guess, so they get no page markers.
pub fn is_paged(mime: &str) -> bool {
    mime == PDF || is_slides(mime)
}

/// PPTX. Its Markdown is not used: xberg puts a slide's title and body on ONE
/// `## ` line, so every slide would be a section heading that swallows its
/// body. Slides are read as plain text, page by page.
pub fn is_slides(mime: &str) -> bool {
    mime == PPTX
}

/// Whether xberg may read a document of this type with its presentation reader:
/// a PowerPoint type (the macro, slide show and template ones too), or one it
/// sniffs from the bytes.
pub fn may_be_slides(mime: &str) -> bool {
    mime.starts_with("application/vnd.openxmlformats-officedocument.presentationml.")
        || mime.starts_with("application/vnd.ms-powerpoint")
        || mime == "application/octet-stream"
}

/// The MIME type xberg should parse a document as: the `Content-Type` without
/// parameters, lower-cased, `application/octet-stream` when absent.
pub fn normalize_mime(header: Option<&str>) -> String {
    header
        .and_then(|value| value.split(';').next())
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "application/octet-stream".to_owned())
}

/// Whether an unsupported `mime` should be retried as `text/plain`.
///
/// Source code (`text/x-python`, `text/javascript`, …) needs xberg's
/// tree-sitter feature, which this build leaves out (as Kreuzberg 4.10 did),
/// and the backend sends every `text/*` here — so read those as plain text.
pub fn retry_as_plain_text(mime: &str) -> bool {
    mime.starts_with("text/") && mime != "text/plain"
}

/// Whether a declared `Content-Length` is already over the cap. A missing or
/// malformed header is not — the streamed byte count decides then.
pub fn declared_length_exceeds(header: Option<&str>, max: usize) -> bool {
    declared_length(header).is_some_and(|length| length > max as u64)
}

/// The `Content-Length`, when it parses.
pub fn declared_length(header: Option<&str>) -> Option<u64> {
    header.and_then(|value| value.trim().parse::<u64>().ok())
}

/// How much to reserve for the body up front: the declared length (never more
/// than the cap). Exact, so the buffer never doubles — a doubling `Vec` peaks at
/// ~1.5× a 25 MB body while it copies, memory the parse needs (128 MB isolate).
pub fn body_capacity(declared: Option<u64>, max: usize) -> usize {
    declared.map_or(0, |length| usize::try_from(length).unwrap_or(max).min(max))
}

/// The 413 body, worded for a person: the backend surfaces `details` as the
/// file's extraction error.
pub fn too_large(max: usize) -> ErrorBody {
    let megabytes = max / (1024 * 1024);

    ErrorBody {
        error: "File too large".to_owned(),
        details: Some(format!("Documents can be at most {megabytes} MB.")),
        max_bytes: Some(max),
        reason: None,
        scanned: None,
        max_pages: None,
    }
}

/// The 413 body of a text file that is within the size cap, but not once it is decoded.
pub fn too_much_text(max: usize) -> ErrorBody {
    let megabytes = max / (1024 * 1024);

    ErrorBody {
        details: Some(format!(
            "The text of a document can be at most {megabytes} MB."
        )),
        ..too_large(max)
    }
    .with_reason("text_too_large")
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBody {
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<usize>,
    /// A snake_case code a caller can branch on, e.g. `no_text`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// On a `no_text` PDF that has pages: it is probably a scan.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scanned: Option<bool>,
    /// On a `too_many_pages` 422: the page cap.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_pages: Option<usize>,
}

impl ErrorBody {
    pub fn new(error: &str, details: Option<String>) -> Self {
        Self {
            error: error.to_owned(),
            details,
            max_bytes: None,
            reason: None,
            scanned: None,
            max_pages: None,
        }
    }

    pub fn with_max_pages(mut self, max_pages: usize) -> Self {
        self.max_pages = Some(max_pages);
        self
    }

    pub fn with_reason(mut self, reason: &str) -> Self {
        self.reason = Some(reason.to_owned());
        self
    }

    pub fn with_scanned(mut self, scanned: bool) -> Self {
        self.scanned = Some(scanned);
        self
    }
}

/// Decodes a plain-text body to UTF-8 before xberg reads it, which assumes UTF-8:
/// a byte-order mark decides first (UTF-8, UTF-16LE, UTF-16BE). Otherwise the bytes
/// stay as they are, unless they are mostly not UTF-8 (invalid bytes over 2 %, or no
/// valid multi-byte sequence at all): then they are Windows-1252 (a superset of Latin-1).
/// A mostly-UTF-8 body with a stray byte is left to xberg's lossy decode, which keeps
/// the good text and reports it.
///
/// `None` when the decoded text would pass `max` bytes; it is never allocated past that.
///
/// Only for `text/plain` and the unsupported `text/*` types read as it. xberg's own
/// readers for HTML, XML and CSV detect their charset from the document, so they get the raw bytes.
pub fn decode_text(mut body: Vec<u8>, max: usize) -> Option<Vec<u8>> {
    if let Some((encoding, bom_length)) = Encoding::for_bom(&body) {
        if encoding == UTF_8 {
            // In place: a 25 MB body is not copied.
            body.drain(..bom_length);
        } else {
            return decode_capped(encoding, &body[bom_length..], max);
        }
    }

    if is_mostly_not_utf_8(&body) {
        return decode_capped(WINDOWS_1252, &body, max);
    }

    Some(body)
}

fn decode_capped(encoding: &'static Encoding, bytes: &[u8], max: usize) -> Option<Vec<u8>> {
    let mut decoder = encoding.new_decoder_without_bom_handling();
    // The decoder stops while there is still room for a character of up to four bytes, so a
    // text of exactly `max` bytes needs that much more.
    let capacity = decoder
        .max_utf8_buffer_length(bytes.len())?
        .min(max.saturating_add(4));
    let mut text = String::with_capacity(capacity);

    // Fills the capacity and stops there; it never grows the string.
    match decoder.decode_to_string(bytes, &mut text, true) {
        (CoderResult::InputEmpty, ..) if text.len() <= max => Some(text.into_bytes()),
        _ => None,
    }
}

fn is_mostly_not_utf_8(body: &[u8]) -> bool {
    let mut invalid = 0_usize;
    let mut multi_byte = false;

    for chunk in body.utf8_chunks() {
        invalid += chunk.invalid().len();
        multi_byte |= !chunk.valid().is_ascii();
    }

    invalid > 0 && (!multi_byte || invalid * 50 > body.len())
}

/// The fixed wording of a warning from xberg's stage `source`. xberg's own message can
/// quote the document, so it is neither returned nor logged.
pub fn warning_message(source: &str) -> &'static str {
    match source {
        "parse-fallback" => {
            "The file could not be read as structured data; its text was read as plain text."
        }
        "text" => "Some bytes were not valid text and were replaced.",
        "ocr" | "paddle-ocr" => "Text recognition did not fully succeed.",
        "chunking" | "embedding" | "language_detection" | "token_reduction" => {
            "An optional processing step was skipped."
        }
        _ => "Part of this document could not be fully processed.",
    }
}

/// One of xberg's `processing_warnings`: a stage that degraded but did not fail.
#[derive(Debug, PartialEq, Serialize)]
pub struct ExtractWarning {
    pub source: String,
    /// Fixed wording per source (`warning_message`).
    pub message: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedTable {
    pub markdown: String,
    pub page_number: u32,
}

/// One page of a paged document's Markdown. The page number travels beside the
/// text, not inside it, so no text can pass for a page boundary.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedPage {
    pub page_number: u32,
    pub content: String,
}

impl ExtractedPage {
    /// Trailing whitespace is cut in place, so a page does not carry the blank
    /// lines xberg ends it with, and no second copy of the text is made.
    pub fn new(page_number: u32, mut content: String) -> Self {
        content.truncate(content.trim_end().len());

        Self {
            page_number,
            content,
        }
    }
}

/// `POST /extract`'s 200 body — the contract `@neore/service-sdk`'s
/// `ExtractResponse` describes (`packages/service-sdk/openapi/document-parser.json`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractResponse {
    /// The whole text. Empty when `pages` is present: the text is then only
    /// there, page by page, so the response never holds it twice.
    pub content: String,
    /// A paged document's Markdown, one entry per page, in order. Absent for
    /// every other document and format.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<Vec<ExtractedPage>>,
    pub mime_type: String,
    pub tables: Vec<ExtractedTable>,
    pub metadata: serde_json::Value,
    /// Stages that degraded without failing the extraction. Absent when there are none.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<ExtractWarning>,
}

impl ExtractResponse {
    /// Moves every page and table number up by `by`: the numbers of one slice of a longer PDF
    /// start at 1, and the document's start at the slice's first page.
    pub fn offset_pages(&mut self, by: u32) {
        for page in self.pages.iter_mut().flatten() {
            page.page_number += by;
        }

        for table in &mut self.tables {
            table.page_number += by;
        }
    }
}

/// xberg's plain-text renderer appends a heading's attributes to its line —
/// `Quarterly Report (style_name: heading 1)` for every DOCX heading. They are
/// layout noise to a model, so a trailing `(key: value, …)` group that carries
/// `style_name` is dropped. Anything else in parentheses is left alone.
pub fn strip_heading_attributes(content: &str) -> String {
    let mut out = String::with_capacity(content.len());

    for (index, line) in content.split('\n').enumerate() {
        if index > 0 {
            out.push('\n');
        }

        out.push_str(strip_line(line));
    }

    out
}

fn strip_line(line: &str) -> &str {
    let Some(body) = line.strip_suffix(')') else {
        return line;
    };
    let Some(open) = body.rfind(" (") else {
        return line;
    };
    let group = &body[open + 2..];
    let mut saw_style = false;

    for pair in group.split(", ") {
        let Some((key, value)) = pair.split_once(": ") else {
            return line;
        };

        if key.is_empty()
            || value.is_empty()
            || !key
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'_')
        {
            return line;
        }

        saw_style |= key == "style_name";
    }

    if saw_style { &body[..open] } else { line }
}

/// Drops `null` members from objects, recursively. xberg's metadata spells out
/// every absent document property (`"creator": null`, …) — about half of it.
pub fn prune_nulls(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => serde_json::Value::Object(
            map.into_iter()
                .filter(|(_, member)| !member.is_null())
                .map(|(key, member)| (key, prune_nulls(member)))
                .collect(),
        ),
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.into_iter().map(prune_nulls).collect())
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_the_content_type() {
        assert_eq!(
            normalize_mime(Some("Application/PDF; charset=binary")),
            "application/pdf"
        );
        assert_eq!(normalize_mime(Some("  ")), "application/octet-stream");
        assert_eq!(normalize_mime(None), "application/octet-stream");
    }

    #[test]
    fn retries_only_non_plain_text() {
        assert!(retry_as_plain_text("text/x-python"));
        assert!(retry_as_plain_text("text/javascript"));
        assert!(!retry_as_plain_text("text/plain"));
        assert!(!retry_as_plain_text("application/pdf"));
    }

    #[test]
    fn checks_the_declared_length() {
        assert!(declared_length_exceeds(
            Some("26214401"),
            MAX_DOCUMENT_BYTES
        ));
        assert!(!declared_length_exceeds(
            Some("26214400"),
            MAX_DOCUMENT_BYTES
        ));
        assert!(!declared_length_exceeds(Some("nope"), MAX_DOCUMENT_BYTES));
        assert!(!declared_length_exceeds(None, MAX_DOCUMENT_BYTES));
    }

    #[test]
    fn reserves_the_declared_length_up_to_the_cap() {
        assert_eq!(body_capacity(Some(1234), MAX_DOCUMENT_BYTES), 1234);
        assert_eq!(
            body_capacity(Some(u64::MAX), MAX_DOCUMENT_BYTES),
            MAX_DOCUMENT_BYTES
        );
        assert_eq!(body_capacity(None, MAX_DOCUMENT_BYTES), 0);
    }

    #[test]
    fn words_the_413() {
        let body = serde_json::to_value(too_large(MAX_DOCUMENT_BYTES)).unwrap();

        assert_eq!(
            body,
            serde_json::json!({ "error": "File too large", "details": "Documents can be at most 25 MB.", "maxBytes": 26_214_400 })
        );
    }

    #[test]
    fn strips_docx_heading_attributes() {
        let content = "Quarterly Report (style_name: heading 1)\nBody text.\n\n  Details (style_name: heading 2, level: 2)\nName Score";

        assert_eq!(
            strip_heading_attributes(content),
            "Quarterly Report\nBody text.\n\n  Details\nName Score"
        );
    }

    #[test]
    fn keeps_ordinary_parentheses() {
        for line in [
            "Revenue (EUR)",
            "Note (see: appendix)",
            "Call me (maybe)",
            "Weird (Style_Name: x)",
            "(style_name: heading 1)",
        ] {
            assert_eq!(strip_heading_attributes(line), line);
        }
    }

    #[test]
    fn parses_the_format_option() {
        assert_eq!(parse_format(None), Some(ContentFormat::Plain));
        assert_eq!(parse_format(Some("plain")), Some(ContentFormat::Plain));
        assert_eq!(
            parse_format(Some("markdown")),
            Some(ContentFormat::Markdown)
        );
        assert_eq!(parse_format(Some("Markdown")), None);
        assert_eq!(parse_format(Some("")), None);
        assert_eq!(parse_format(Some("html")), None);
    }

    #[test]
    fn only_pdf_and_pptx_are_paged_and_only_pptx_is_slides() {
        assert!(is_paged("application/pdf"));
        assert!(is_paged(PPTX));
        assert!(is_slides(PPTX));
        assert!(!is_slides("application/pdf"));
        assert!(!is_paged(DOCX));
        assert!(!is_paged(
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        ));
    }

    #[test]
    fn gates_every_type_the_presentation_reader_takes() {
        for mime in [
            PPTX,
            "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
            "application/vnd.openxmlformats-officedocument.presentationml.template",
            "application/vnd.ms-powerpoint.presentation.macroenabled.12",
            "application/vnd.ms-powerpoint.template.macroenabled.12",
            "application/octet-stream",
        ] {
            assert!(may_be_slides(mime), "{mime}");
        }

        for mime in [PDF, DOCX, "application/zip", "text/plain"] {
            assert!(!may_be_slides(mime), "{mime}");
        }
    }

    #[test]
    fn appends_diagram_text_under_its_marker() {
        let mut content = "Body.\n\n".to_owned();
        append_diagram_text(&mut content, "one\ntwo");
        assert_eq!(content, "Body.\n\nDiagram text:\none\ntwo");

        let mut empty = String::new();
        append_diagram_text(&mut empty, "one");
        assert_eq!(empty, "Diagram text:\none");
    }

    #[test]
    fn cuts_trailing_whitespace_from_a_page() {
        assert_eq!(
            ExtractedPage::new(1, "# One\n\nalpha\n\n".to_owned()),
            ExtractedPage {
                page_number: 1,
                content: "# One\n\nalpha".to_owned()
            }
        );
    }

    #[test]
    fn omits_pages_unless_the_document_has_them() {
        let plain = ExtractResponse {
            content: "text".to_owned(),
            pages: None,
            mime_type: "application/pdf".to_owned(),
            tables: Vec::new(),
            metadata: serde_json::json!({}),
            warnings: Vec::new(),
        };
        assert!(serde_json::to_value(&plain).unwrap().get("pages").is_none());

        let paged = ExtractResponse {
            content: String::new(),
            pages: Some(vec![ExtractedPage::new(1, "beta".to_owned())]),
            ..plain
        };

        assert_eq!(
            serde_json::to_value(&paged).unwrap(),
            serde_json::json!({
                "content": "",
                "pages": [{ "pageNumber": 1, "content": "beta" }],
                "mimeType": "application/pdf",
                "tables": [],
                "metadata": {}
            })
        );
    }

    #[test]
    fn prunes_null_members() {
        let pruned = prune_nulls(
            serde_json::json!({ "a": null, "b": { "c": null, "d": 1 }, "e": [null, { "f": null }] }),
        );

        assert_eq!(
            pruned,
            serde_json::json!({ "b": { "d": 1 }, "e": [null, {}] })
        );
    }

    #[test]
    fn decodes_text_by_byte_order_mark_then_utf_8_then_windows_1252() {
        let text = "Grüße aus Köln";
        let utf_8_bom = [&[0xEF, 0xBB, 0xBF][..], text.as_bytes()].concat();
        let utf_16_le: Vec<u8> = [0xFF, 0xFE]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        let utf_16_be: Vec<u8> = [0xFE, 0xFF]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_be_bytes))
            .collect();
        let latin_1: Vec<u8> = text.chars().map(|c| c as u8).collect();

        for body in [
            utf_8_bom,
            utf_16_le,
            utf_16_be,
            text.as_bytes().to_vec(),
            latin_1,
        ] {
            assert_eq!(decode_text(body, 1024).unwrap(), text.as_bytes());
        }
        assert_eq!(
            decode_text(b"\xff".to_vec(), 1024).unwrap(),
            "\u{ff}".as_bytes()
        );
    }

    #[test]
    fn refuses_text_that_decodes_past_the_cap() {
        // One byte each in Windows-1252, three in UTF-8.
        let euros = vec![0x80; 1000];
        let decoded = decode_text(euros.clone(), 4000).unwrap();

        assert_eq!(decoded, "€".repeat(1000).as_bytes());
        assert!(decode_text(euros.clone(), 3000).is_some());
        assert!(decode_text(euros, 2999).is_none());
        assert_eq!(decode_text(vec![0xFC, b'a'], 3).unwrap(), "üa".as_bytes());
        assert!(decode_text(vec![0xFC, b'a'], 2).is_none());

        let utf_16: Vec<u8> = [0xFF, 0xFE]
            .into_iter()
            .chain("語".repeat(1000).encode_utf16().flat_map(u16::to_le_bytes))
            .collect();

        assert!(decode_text(utf_16.clone(), 3000).is_some());
        assert!(decode_text(utf_16, 2999).is_none());
    }

    #[test]
    fn decodes_a_latin_1_body_of_the_full_size() {
        let mut body = vec![b'a'; MAX_DOCUMENT_BYTES];
        body.iter_mut().step_by(10).for_each(|byte| *byte = 0xFC);

        let decoded = decode_text(body, MAX_TEXT_BYTES).unwrap();

        assert_eq!(
            decoded.len(),
            MAX_DOCUMENT_BYTES + MAX_DOCUMENT_BYTES.div_ceil(10)
        );
    }

    #[test]
    fn error_body_skips_reason_and_scanned_when_absent() {
        let plain = serde_json::to_value(ErrorBody::new("x", None)).unwrap();
        let reasoned = serde_json::to_value(
            ErrorBody::new("x", None)
                .with_reason("no_text")
                .with_scanned(true),
        )
        .unwrap();

        assert!(plain.get("reason").is_none() && plain.get("scanned").is_none());
        assert_eq!(reasoned["reason"], "no_text");
        assert_eq!(reasoned["scanned"], true);
    }
}
