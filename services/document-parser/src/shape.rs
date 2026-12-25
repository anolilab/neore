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

pub(crate) const ODP: &str = "application/vnd.oasis.opendocument.presentation";

pub fn is_odp(mime: &str) -> bool {
    mime == ODP
}

pub fn is_docx(mime: &str) -> bool {
    mime == DOCX
}

/// Puts the text of a document's diagrams after `content`, under a marker line:
/// xberg does not say where in the text a diagram sat.
pub fn append_diagram_text(content: &mut String, diagrams: &str) {
    append_block(content, "Diagram text:", diagrams);
}

/// Puts the reviewer comments of a document after `content`, under a marker line, so they
/// are not read as text of the document.
pub fn append_comments(content: &mut String, comments: &str) {
    append_block(content, "Comments:", comments);
}

fn append_block(content: &mut String, marker: &str, block: &str) {
    content.truncate(content.trim_end().len());

    if !content.is_empty() {
        content.push_str("\n\n");
    }

    content.push_str(marker);
    content.push('\n');
    content.push_str(block);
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
/// valid multi-byte sequence at all): then they are the CJK charset `decode_delimited`'s guess finds
/// (GBK, Shift_JIS, EUC-JP, EUC-KR, Big5), else Windows-1252 (a superset of Latin-1).
/// A mostly-UTF-8 body with a stray byte is left to xberg's lossy decode, which keeps
/// the good text and reports it.
///
/// `None` when the decoded text would pass `max` bytes; it is never allocated past that.
///
/// Only for `text/plain` and the unsupported `text/*` types read as it. xberg's own
/// readers for HTML and XML detect their charset from the document, so they get the raw bytes; a CSV
/// is decoded by `decode_delimited`.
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
        // The guess `decode_delimited` makes, of which only a CJK answer is taken: the rest of a
        // text file stays Windows-1252, as it was.
        let sample = &body[..body.len().min(CHARSET_SAMPLE_BYTES)];
        let charset = match guess_legacy_charset(sample, sample.len() == body.len()) {
            Some(guess) if is_cjk(guess) => guess,
            _ => WINDOWS_1252,
        };

        return decode_capped(charset, &body, max);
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

const UTF_8_NAME: &str = "utf-8";

/// A CSV or a TSV: the types `decode_delimited` is for.
pub fn is_delimited(mime: &str) -> bool {
    matches!(mime, "text/csv" | "text/tab-separated-values")
}

/// `metadata` with the `charset` a text body was decoded from, when it was decoded here.
pub fn with_charset(metadata: serde_json::Value, charset: Option<String>) -> serde_json::Value {
    let Some(charset) = charset else {
        return metadata;
    };

    let mut map = match metadata {
        serde_json::Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };

    map.insert("charset".to_owned(), charset.into());

    serde_json::Value::Object(map)
}

/// Most bytes of a body the charset guess looks at.
const CHARSET_SAMPLE_BYTES: usize = 256 * 1024;

/// IBM code page 850 (DOS Western European) for the bytes 0x80 to 0xFF. encoding_rs has no
/// decoder for it, and a German CSV saved by an old DOS or Windows console tool is in it.
const CP850_HIGH: [char; 128] = [
    '\u{c7}', '\u{fc}', '\u{e9}', '\u{e2}', '\u{e4}', '\u{e0}', '\u{e5}', '\u{e7}', '\u{ea}',
    '\u{eb}', '\u{e8}', '\u{ef}', '\u{ee}', '\u{ec}', '\u{c4}', '\u{c5}', '\u{c9}', '\u{e6}',
    '\u{c6}', '\u{f4}', '\u{f6}', '\u{f2}', '\u{fb}', '\u{f9}', '\u{ff}', '\u{d6}', '\u{dc}',
    '\u{f8}', '\u{a3}', '\u{d8}', '\u{d7}', '\u{192}', '\u{e1}', '\u{ed}', '\u{f3}', '\u{fa}',
    '\u{f1}', '\u{d1}', '\u{aa}', '\u{ba}', '\u{bf}', '\u{ae}', '\u{ac}', '\u{bd}', '\u{bc}',
    '\u{a1}', '\u{ab}', '\u{bb}', '\u{2591}', '\u{2592}', '\u{2593}', '\u{2502}', '\u{2524}',
    '\u{c1}', '\u{c2}', '\u{c0}', '\u{a9}', '\u{2563}', '\u{2551}', '\u{2557}', '\u{255d}',
    '\u{a2}', '\u{a5}', '\u{2510}', '\u{2514}', '\u{2534}', '\u{252c}', '\u{251c}', '\u{2500}',
    '\u{253c}', '\u{e3}', '\u{c3}', '\u{255a}', '\u{2554}', '\u{2569}', '\u{2566}', '\u{2560}',
    '\u{2550}', '\u{256c}', '\u{a4}', '\u{f0}', '\u{d0}', '\u{ca}', '\u{cb}', '\u{c8}', '\u{131}',
    '\u{cd}', '\u{ce}', '\u{cf}', '\u{2518}', '\u{250c}', '\u{2588}', '\u{2584}', '\u{a6}',
    '\u{cc}', '\u{2580}', '\u{d3}', '\u{df}', '\u{d4}', '\u{d2}', '\u{f5}', '\u{d5}', '\u{b5}',
    '\u{fe}', '\u{de}', '\u{da}', '\u{db}', '\u{d9}', '\u{fd}', '\u{dd}', '\u{af}', '\u{b4}',
    '\u{ad}', '\u{b1}', '\u{2017}', '\u{be}', '\u{b6}', '\u{a7}', '\u{f7}', '\u{b8}', '\u{b0}',
    '\u{a8}', '\u{b7}', '\u{b9}', '\u{b3}', '\u{b2}', '\u{25a0}', '\u{a0}',
];

/// Decodes a CSV or TSV body to UTF-8 before xberg reads it, and says which charset it was.
/// xberg's own guess for these reads Windows-1252 German as a CJK charset (`Straße` becomes
/// `Stra遝`), so the order is: a byte-order mark; then strict UTF-8, kept as it is; then UTF-16
/// without a mark (zero bytes on every other position); then a guess among the legacy charsets.
/// A UTF-8 body and one with a UTF-8 mark are not copied.
///
/// The guess is `chardetng` with no domain hint. Its CJK answers are taken only when the body
/// decodes cleanly in that charset into CJK text, and when it does not read as Western text with
/// a few accents; chardetng cannot see Shift_JIS in a short file (it says Windows-1250), so
/// Shift_JIS is tried by the same test when it says a Latin charset. Otherwise the charset is its
/// answer, and code page 850 when that reads plainly better than Windows-1252.
///
/// `None` when the decoded text would pass `max` bytes.
pub fn decode_delimited(mut body: Vec<u8>, max: usize) -> Option<(Vec<u8>, String)> {
    if let Some((encoding, bom_length)) = Encoding::for_bom(&body) {
        if encoding == UTF_8 {
            body.drain(..bom_length);

            return Some((body, UTF_8_NAME.to_owned()));
        }

        return decode_capped(encoding, &body[bom_length..], max)
            .map(|text| (text, encoding.name().to_ascii_lowercase()));
    }

    // Before the UTF-8 check: UTF-16 of ASCII text is valid UTF-8 (with a NUL after every letter).
    if let Some(encoding) = utf_16_without_mark(&body) {
        return decode_capped(encoding, &body, max)
            .map(|text| (text, encoding.name().to_ascii_lowercase()));
    }

    if !is_mostly_not_utf_8(&body) {
        // UTF-8, or UTF-8 with a stray byte: kept, the stray byte replaced here (xberg would
        // otherwise try other charsets on the whole file).
        if std::str::from_utf8(&body).is_err() {
            let text = String::from_utf8_lossy(&body);

            if text.len() > max {
                return None;
            }

            body = text.into_owned().into_bytes();
        }

        return Some((body, UTF_8_NAME.to_owned()));
    }

    let sample = &body[..body.len().min(CHARSET_SAMPLE_BYTES)];
    // `None` is code page 850.
    let Some(charset) = guess_legacy_charset(sample, sample.len() == body.len()) else {
        return decode_cp850(&body, max).map(|text| (text, "ibm850".to_owned()));
    };

    decode_capped(charset, &body, max).map(|text| (text, charset.name().to_ascii_lowercase()))
}

/// UTF-16LE or BE when every other byte of the first kilobytes is zero (Latin text) and the
/// rest are not.
fn utf_16_without_mark(body: &[u8]) -> Option<&'static Encoding> {
    let sample = &body[..body.len().min(4096) & !1];
    let pairs = sample.len() / 2;

    if pairs < 2 {
        return None;
    }

    let zeros = |offset: usize| {
        sample
            .iter()
            .skip(offset)
            .step_by(2)
            .filter(|byte| **byte == 0)
            .count()
    };
    let (even, odd) = (zeros(0), zeros(1));
    // A quarter of the pairs is enough for text with CJK mixed in; the other half must have none.
    let mostly = |count: usize| count * 4 >= pairs;
    let almost_none = |count: usize| count * 20 < pairs;

    if mostly(odd) && almost_none(even) {
        Some(encoding_rs::UTF_16LE)
    } else if mostly(even) && almost_none(odd) {
        Some(encoding_rs::UTF_16BE)
    } else {
        None
    }
}

/// The charset of a body that is not Unicode: `None` for code page 850.
fn guess_legacy_charset(sample: &[u8], whole: bool) -> Option<&'static Encoding> {
    let mut detector = chardetng::EncodingDetector::new(chardetng::Iso2022JpDetection::Deny);

    detector.feed(sample, whole);

    let guess = detector.guess(None, chardetng::Utf8Detection::Deny);

    if is_cjk(guess) {
        return Some(if reads_as_cjk(guess, sample) {
            guess
        } else {
            WINDOWS_1252
        });
    }

    // Not a single-byte charset that Shift_JIS could be mistaken for: chardetng's answer stands.
    if ![
        WINDOWS_1252,
        encoding_rs::WINDOWS_1250,
        encoding_rs::WINDOWS_1251,
    ]
    .contains(&guess)
    {
        return Some(guess);
    }

    // Half-width katakana are bytes 0xA1 to 0xDF, the same as Cyrillic capitals in Windows-1251
    // (`ИВАНОВ`), which cannot be told apart. So where chardetng says Windows-1251 the retry needs
    // a lead byte in 0x81 to 0x9F, and katakana-only Shift_JIS reads as Cyrillic there.
    if looks_like_shift_jis(sample, guess != encoding_rs::WINDOWS_1251)
        && reads_as_cjk(encoding_rs::SHIFT_JIS, sample)
    {
        return Some(encoding_rs::SHIFT_JIS);
    }

    if prefers_cp850(sample) {
        return None;
    }

    // chardetng's answer for a short German file is Windows-1252; for Czech or Polish it is
    // Windows-1250, which agrees with it on the German letters.
    Some(guess)
}

fn is_cjk(encoding: &'static Encoding) -> bool {
    [
        encoding_rs::SHIFT_JIS,
        encoding_rs::EUC_JP,
        encoding_rs::ISO_2022_JP,
        encoding_rs::GBK,
        encoding_rs::GB18030,
        encoding_rs::BIG5,
        encoding_rs::EUC_KR,
    ]
    .contains(&encoding)
}

/// Whether `sample` is CJK text in `encoding`: it decodes without a malformed sequence, to CJK
/// characters (Han, kana, Hangul, CJK and full-width punctuation, full-width forms, half-width
/// katakana: at least two, and nine in ten of the non-ASCII ones) with no private-use character,
/// and it is not Western text: every accented letter between two ASCII letters.
fn reads_as_cjk(encoding: &'static Encoding, sample: &[u8]) -> bool {
    if western_shaped(sample) {
        return false;
    }

    let mut decoder = encoding.new_decoder_without_bom_handling();
    let capacity = decoder
        .max_utf8_buffer_length_without_replacement(sample.len())
        .unwrap_or(sample.len() * 3);
    let mut text = String::with_capacity(capacity);
    let (result, _) = decoder.decode_to_string_without_replacement(sample, &mut text, false);

    if result != encoding_rs::DecoderResult::InputEmpty {
        return false;
    }

    let (mut cjk, mut other) = (0_usize, 0_usize);

    for character in text.chars().filter(|character| !character.is_ascii()) {
        match character {
            '\u{E000}'..='\u{F8FF}' | '\u{FFFD}' => return false,
            // General punctuation GBK and Big5 use for dashes, quotes and the ellipsis.
            '\u{2010}'..='\u{2027}'
            // CJK symbols and punctuation, kana, Han, Hangul.
            | '\u{3000}'..='\u{30FF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{AC00}'..='\u{D7AF}'
            | '\u{F900}'..='\u{FAFF}'
            // Full-width and half-width forms, half-width katakana among them.
            | '\u{FF00}'..='\u{FF9F}'
            | '\u{FFE0}'..='\u{FFEF}' => cjk += 1,
            _ => other += 1,
        }
    }

    cjk >= 2 && cjk * 10 >= (cjk + other) * 9
}

/// Whether `sample` has the byte makeup of Shift_JIS rather than of accented Western text, which
/// pairs of 0xE0 to 0xEA plus a letter also decode as: at least twice as many high bytes as ASCII
/// letters, and either a lead byte in 0x81 to 0x9F (no Western letter has one in Windows-1252) or
/// nothing but half-width katakana (0xA1 to 0xDF), at least three of them.
fn looks_like_shift_jis(sample: &[u8], allow_katakana_only: bool) -> bool {
    let high = sample.iter().filter(|byte| **byte >= 0x80).count();
    let letters = sample
        .iter()
        .filter(|byte| byte.is_ascii_alphabetic())
        .count();
    let lead = sample.iter().any(|byte| (0x81..=0x9F).contains(byte));
    let katakana_only = allow_katakana_only
        && high >= 3
        && sample
            .iter()
            .filter(|byte| **byte >= 0x80)
            .all(|byte| (0xA1..=0xDF).contains(byte));

    (lead || katakana_only) && high >= letters * 2
}

/// Every byte over 0x7F has an ASCII letter on both sides: "Lübeck", "Königstraße". Japanese or
/// Chinese text puts its characters next to each other, or at the start of a field.
fn western_shaped(sample: &[u8]) -> bool {
    let letter = |byte: Option<&u8>| byte.is_some_and(u8::is_ascii_alphabetic);
    let mut any = false;

    for (index, byte) in sample.iter().enumerate() {
        if byte.is_ascii() {
            continue;
        }

        any = true;

        if !letter(index.checked_sub(1).and_then(|before| sample.get(before)))
            || !letter(sample.get(index + 1))
        {
            return false;
        }
    }

    any
}

/// Whether `sample` reads better as code page 850 than as Windows-1252: Windows-1252 turns a
/// letter of a word into a quote mark or a control character (`ö` is 0x94, `ü` is 0x81), and 850
/// turns none into a symbol. German text from a DOS tool has this; Windows-1252 text never does.
fn prefers_cp850(sample: &[u8]) -> bool {
    let symbols_inside_words = |decode: fn(u8) -> char| {
        sample
            .iter()
            .enumerate()
            .filter(|(index, byte)| {
                **byte >= 0x80
                    // A curly apostrophe, an ellipsis or a dash inside a word ("don’t",
                    // "Meier–Schulz") is ordinary Windows-1252.
                    && !matches!(**byte, 0x85 | 0x91 | 0x92 | 0x96 | 0x97)
                    && !decode(**byte).is_alphabetic()
                    && index
                        .checked_sub(1)
                        .and_then(|before| sample.get(before))
                        .is_some_and(u8::is_ascii_alphabetic)
                    && sample.get(index + 1).is_some_and(u8::is_ascii_alphabetic)
            })
            .count()
    };

    symbols_inside_words(windows_1252_char) > 0 && symbols_inside_words(cp850_char) == 0
}

fn windows_1252_char(byte: u8) -> char {
    let bytes = [byte];
    let (text, ..) = WINDOWS_1252.decode_without_bom_handling(&bytes);

    text.chars().next().unwrap_or('\u{FFFD}')
}

fn cp850_char(byte: u8) -> char {
    CP850_HIGH[usize::from(byte - 0x80)]
}

/// `bytes` as code page 850, in a buffer of exactly the decoded size: counted first, and refused
/// (before anything is allocated) when it passes `max`.
fn decode_cp850(bytes: &[u8], max: usize) -> Option<Vec<u8>> {
    let length: usize = bytes
        .iter()
        .map(|byte| {
            if byte.is_ascii() {
                1
            } else {
                cp850_char(*byte).len_utf8()
            }
        })
        .sum();

    if length > max {
        return None;
    }

    let mut text = String::with_capacity(length);

    for byte in bytes {
        text.push(if byte.is_ascii() {
            char::from(*byte)
        } else {
            cp850_char(*byte)
        });
    }

    Some(text.into_bytes())
}

/// The fixed wording of a warning from xberg's stage `source`. xberg's own message can
/// quote the document, so it is neither returned nor logged.
pub fn warning_message(source: &str) -> &'static str {
    match source {
        "parse-fallback" => {
            "The file could not be read as structured data; its text was read as plain text."
        }
        "text" => "Some bytes were not valid text and were replaced.",
        "comments" => "The comments of this document were cut short.",
        "notes" => "The speaker notes of this presentation were cut short.",
        "odp" => "The slide text of this presentation was cut short.",
        "ocr-confidence" => "Text recognition was unsure of many words on some pages.",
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
    /// What became of each page of a PDF or image (native server only; the Worker never sets it).
    #[cfg(feature = "native")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_outcomes: Option<super::outcomes::PageOutcomes>,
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

        #[cfg(feature = "native")]
        if let Some(outcomes) = &mut self.page_outcomes {
            outcomes.offset(by);
        }
    }
}

/// `strip_heading_attributes` that hands the text back as it is when it has no attributes to cut.
pub fn strip_heading_attributes_owned(content: String) -> String {
    if content.contains("style_name") {
        strip_heading_attributes(&content)
    } else {
        content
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
            #[cfg(feature = "native")]
            page_outcomes: None,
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
    fn reads_a_plain_text_in_a_cjk_charset_as_decode_delimited_does() {
        for (label, text) in [
            ("gbk", "你好，欢迎来到中国。今天天气很好，我们一起去学校。"),
            ("shift_jis", "こんにちは、世界。今日はいい天気です。"),
        ] {
            let encoding = encoding_rs::Encoding::for_label(label.as_bytes()).unwrap();
            let (bytes, _, _) = encoding.encode(text);

            assert_eq!(
                decode_text(bytes.into_owned(), 1024).unwrap(),
                text.as_bytes(),
                "{label}"
            );
        }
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

    fn rows(label: &str, row: &str, count: usize) -> Vec<u8> {
        let text = format!("{}\n", row).repeat(count);

        encoding_rs::Encoding::for_label(label.as_bytes())
            .unwrap()
            .encode(&text)
            .0
            .into_owned()
    }

    #[test]
    fn reads_cjk_punctuation_full_width_forms_and_half_width_katakana() {
        for (label, row) in [
            (
                "shift_jis",
                "（株）山田商事,〒100-0001 東京都千代田区１－１、ビル",
            ),
            ("shift_jis", "ﾔﾏﾀﾞ ﾀﾛｳ,山田"),
            ("gbk", "北京市（朝阳区），销售部：经理"),
        ] {
            for count in [1, 50] {
                let (charset, text) = charset_of(rows(label, row, count));

                assert_eq!(
                    charset,
                    encoding_rs::Encoding::for_label(label.as_bytes())
                        .unwrap()
                        .name()
                        .to_ascii_lowercase(),
                    "{row} x{count}"
                );
                assert!(text.starts_with(row), "{row} x{count}: {text}");
            }
        }
    }

    #[test]
    fn reads_all_capital_russian_as_windows_1251() {
        for row in ["ИВАНОВ,ИВАН,МОСКВА", "ООО РОМАШКА", "ИП СИДОРОВ"]
        {
            for count in [1, 50] {
                let (charset, text) = charset_of(rows("windows-1251", row, count));

                assert_eq!(charset, "windows-1251", "{row} x{count}");
                assert!(text.starts_with(row), "{row} x{count}: {text}");
            }
        }
    }

    /// Half-width katakana alone are the same bytes as Cyrillic capitals and cannot be told apart
    /// from them: where chardetng says Windows-1251 the Cyrillic reading wins (a known limit,
    /// in the README). With a kanji in the file Shift_JIS is found (the CJK test above).
    #[test]
    fn reads_katakana_only_shift_jis_as_cyrillic() {
        for count in [1, 5, 50] {
            let (charset, _) = charset_of(rows("shift_jis", "ﾔﾏﾀﾞ ﾀﾛｳ", count));

            assert_eq!(charset, "windows-1251", "x{count}");
        }
    }

    #[test]
    fn keeps_utf_8_with_one_stray_byte_as_utf_8() {
        let mut bytes = "Ort,Straße\nLübeck,Königstraße\n".repeat(10).into_bytes();

        bytes.push(0xFF);

        let (charset, text) = charset_of(bytes);

        assert_eq!(charset, "utf-8");
        assert!(
            text.contains("Königstraße") && text.ends_with('\u{FFFD}'),
            "{text}"
        );
    }

    #[test]
    fn reads_a_dash_or_an_ellipsis_between_letters_as_windows_1252() {
        for text in [
            "Name\nMeier\u{2013}Schulz\n",
            "Note\nund so weiter\u{2026}ja\n",
        ] {
            let bytes = encoding_rs::WINDOWS_1252.encode(text).0.into_owned();

            assert_eq!(
                charset_of(bytes),
                ("windows-1252".to_owned(), text.to_owned())
            );
        }
    }

    #[test]
    fn decodes_code_page_850_into_a_buffer_of_exactly_its_size() {
        // The peak is the input plus this buffer, which never grows: its capacity is its length.
        let bytes = [b"Ort,Stra\xe1e\n".as_slice(), &[0xB0; 1000], b"\x81\n"].concat();
        let decoded = decode_cp850(&bytes, 1 << 20).unwrap();

        assert_eq!(decoded.capacity(), decoded.len());
        assert_eq!(decoded.len(), bytes.len() + 2 * 1000 + 2);
        assert!(decode_cp850(&bytes, decoded.len()).is_some());
        assert!(decode_cp850(&bytes, decoded.len() - 1).is_none());
    }

    fn charset_of(bytes: Vec<u8>) -> (String, String) {
        let (text, charset) = decode_delimited(bytes, 1 << 20).unwrap();

        (charset, String::from_utf8(text).unwrap())
    }

    #[test]
    fn does_not_read_accented_western_text_as_shift_jis() {
        for text in [
            "état,école\nélan,être\n",
            "ähnlich,ändern\n",
            "Name,Café\nMax,Éclair\n",
        ] {
            let bytes = encoding_rs::WINDOWS_1252.encode(text).0.into_owned();

            assert_eq!(
                charset_of(bytes),
                ("windows-1252".to_owned(), text.to_owned())
            );
        }
    }

    #[test]
    fn keeps_a_curly_apostrophe_of_windows_1252_text() {
        let bytes = encoding_rs::WINDOWS_1252
            .encode("Name,Note\nAnn,don\u{2019}t stop\nBo,K\u{f6}ln\n")
            .0
            .into_owned();

        assert_eq!(charset_of(bytes).0, "windows-1252");
    }

    #[test]
    fn reads_utf_16_of_ascii_text_without_a_mark() {
        let bytes: Vec<u8> = "Ort,Wert\nKiel,5\n"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();

        assert_eq!(
            charset_of(bytes),
            ("utf-16le".to_owned(), "Ort,Wert\nKiel,5\n".to_owned())
        );
    }

    #[test]
    fn reads_a_dos_word_start_as_windows_1252() {
        // Known limit: 0x99 (Ö in code page 850) at the start of a word reads as ™ in 1252, and
        // nothing in the text says which is meant.
        let (charset, _) = charset_of(b"Wien,\x99sterreich\n".to_vec());

        assert_eq!(charset, "windows-1252");
    }
}
