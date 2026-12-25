//! The slide text of an ODP. xberg 1.5.5 reads a LibreOffice-made presentation as just `page1`
//! (https://github.com/xberg-io/xberg/issues/5137), so when its output holds no text, the text is
//! read here, from `content.xml`: every `text:p` and `text:h` of a `draw:page`, in document order.
//!
//! Speaker notes (`presentation:notes`), the form part (`office:forms`) and text a document marks
//! hidden (`text:hidden-paragraph`, `text:hidden-text`) are left out: a reader of the slides does
//! not see them.
//!
//! The package is untrusted, so the part is bounded like the DOCX readers' (`diagrams`,
//! `comments`): its compressed size, the bytes inflated, the nesting depth, the slide count and the
//! text kept. A part over a cap yields what was read before it, and `cut` says so.

use std::{
    collections::HashSet,
    io::{Cursor, Read},
};

use quick_xml::{
    NsReader,
    events::Event,
    name::{Namespace, ResolveResult},
};
use zip::ZipArchive;

/// The most `content.xml` inflated. A slide's markup is verbose (LibreOffice writes an automatic
/// style for every run), so this is larger than the DOCX readers' caps. Text past it is dropped.
const MAX_CONTENT_BYTES: u64 = 16 * 1024 * 1024;

/// The most compressed data decoded: decoding costs CPU by the compressed byte, which the inflated
/// cap does not bound for a stream of empty deflate blocks.
const MAX_COMPRESSED_BYTES: u64 = 4 * 1024 * 1024;

/// The deepest element nesting read. LibreOffice's own is under thirty.
const MAX_DEPTH: usize = 256;

/// The most characters of one slide kept, and of the whole deck (a repeated run in a small file
/// would otherwise expand without bound).
const MAX_SLIDE_CHARS: usize = 1024 * 1024;
const MAX_TEXT_CHARS: usize = 16 * 1024 * 1024;

/// `text:s` is a run of spaces; one with a huge count is not text.
const MAX_SPACES: usize = 256;

const DRAW: &str = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0";
const TEXT: &str = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const PRESENTATION: &str = "urn:oasis:names:tc:opendocument:xmlns:presentation:1.0";
const OFFICE: &str = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";

/// The text of a presentation, slide by slide.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct OdpText {
    /// One entry per `draw:page`, lines joined by `\n`; blank for a slide without text.
    pub slides: Vec<String>,
    /// A cap was reached, so text may be missing.
    pub cut: bool,
    /// The `draw:name` of each slide: xberg writes it as the slide's heading (`page1`, or what the
    /// author called the slide), and it is not text of the slide.
    pub names: Vec<String>,
}

impl OdpText {
    /// The slides as one text, a blank line between them; a slide without text is left out.
    pub fn joined(&self) -> String {
        self.slides
            .iter()
            .map(|slide| slide.trim())
            .filter(|slide| !slide.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

/// The slide text of `odp`, at most `max_slides` slides. `None` when it is not a zip to read it
/// from: unreadable, of more than `max_files` entries (xberg's own limit, past which it refuses
/// the document), with entries that share bytes, or without a `content.xml` within the caps.
pub fn odp_text(odp: &[u8], max_files: usize, max_slides: usize) -> Option<OdpText> {
    let mut archive = ZipArchive::new(Cursor::new(odp)).ok()?;

    if archive.len() > max_files || archive.has_overlapping_entries().unwrap_or(true) {
        return None;
    }

    let part = archive.by_name("content.xml").ok()?;

    if part.compressed_size() > MAX_COMPRESSED_BYTES {
        return None;
    }

    let mut xml = Vec::new();
    // A part that fails part-way still yields what came before.
    let _ = part.take(MAX_CONTENT_BYTES).read_to_end(&mut xml);

    let mut text = collect_slides(&String::from_utf8_lossy(&xml), max_slides);

    text.cut |= xml.len() as u64 >= MAX_CONTENT_BYTES;

    Some(text)
}

/// A line with only its letters and digits, lower-cased: two renderings of one line (plain, or
/// Markdown with its emphasis) compare equal.
fn squash(text: &str) -> String {
    text.chars()
        .filter(|character| character.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// The most bytes the whole-text fallbacks of `merge` may scan: a line that is not a line of
/// xberg's text may still sit inside one (a table row that joins cells), which costs a scan of
/// the text, so the scans of a presentation of many odd lines are bounded.
const MERGE_SCAN_BUDGET: usize = 64 * 1024 * 1024;

/// Whether `needle` is in `hay`, a scan charged to `budget`; past it the answer is no.
fn within_budget(hay: &str, needle: &str, budget: &mut usize) -> bool {
    match budget.checked_sub(hay.len()) {
        Some(left) => {
            *budget = left;

            hay.contains(needle)
        }
        None => false,
    }
}

/// xberg's text for the presentation, completed with `slides` when it lost slide text. xberg 1.5.5
/// reads a LibreOffice-made ODP as `page1`, `page2` markers and, at best, the speaker notes: the
/// text of a `draw:custom-shape` is not read. When every line of the slides is in xberg's text it
/// read them all and `None` is returned. Otherwise the slides' text comes first, and what xberg
/// has beyond it (the notes) follows under `Notes:`, as a presentation's notes are given. The
/// result is cut, at a character boundary, to `max_bytes`; `cut` says whether it was.
///
/// Every comparison is a hash lookup on the squashed line, so the work is linear in the text.
pub fn merge(xberg: &str, slides: &OdpText, max_bytes: usize) -> Option<(String, bool)> {
    let ours: Vec<&str> = slides
        .slides
        .iter()
        .flat_map(|slide| slide.lines())
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();

    if ours.is_empty() {
        return None;
    }

    let their_lines: Vec<(&str, String)> = xberg
        .lines()
        .map(|line| line.trim().trim_start_matches('#').trim())
        .map(|line| (line, squash(line)))
        .collect();
    let theirs: HashSet<&str> = their_lines.iter().map(|(_, bare)| bare.as_str()).collect();
    let our_bare: HashSet<String> = ours.iter().map(|line| squash(line)).collect();
    let mut budget = MERGE_SCAN_BUDGET;
    let mut joined: Option<String> = None;

    // A line xberg wrote inside another (a table row of cells) is found in the whole text.
    let complete = our_bare.iter().all(|bare| {
        if theirs.contains(bare.as_str()) {
            return true;
        }

        let whole = joined.get_or_insert_with(|| {
            their_lines
                .iter()
                .map(|(_, bare)| bare.as_str())
                .collect::<String>()
        });

        match budget.checked_sub(whole.len()) {
            Some(left) => {
                budget = left;

                whole.contains(bare.as_str())
            }
            None => false,
        }
    });

    if complete {
        return None;
    }

    let names: HashSet<String> = slides.names.iter().map(|name| squash(name)).collect();
    // The slides' lines run together: xberg may write as one line (a table row) what they hold
    // as several, and that line is not a note.
    let known = squash(&ours.join(""));
    let mut seen: HashSet<&str> = HashSet::new();
    let mut notes: Vec<&str> = Vec::new();

    for (line, bare) in &their_lines {
        let marker = line
            .get(..4)
            .is_some_and(|head| head.eq_ignore_ascii_case("page"))
            && line[4..].trim().bytes().all(|byte| byte.is_ascii_digit());

        if !bare.is_empty()
            && !marker
            && !names.contains(bare)
            && !our_bare.contains(bare)
            && !within_budget(&known, bare, &mut budget)
            && seen.insert(line)
        {
            notes.push(line);
        }
    }

    let mut text = slides.joined();

    if !notes.is_empty() {
        text.push_str("\n\nNotes:\n");
        text.push_str(&notes.join("\n"));
    }

    let cut = text.len() > max_bytes;

    if cut {
        text.truncate(text.floor_char_boundary(max_bytes));
    }

    Some((text, cut))
}

fn is(namespace: &ResolveResult<'_>, uri: &str) -> bool {
    matches!(namespace, ResolveResult::Bound(Namespace(found)) if *found == uri)
}

/// What an open element is, for the walk: only the ones that change what is read.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Open {
    Other,
    Page,
    /// Notes, forms or hidden text: nothing in it is read.
    Skipped,
    Paragraph,
}

fn collect_slides(xml: &str, max_slides: usize) -> OdpText {
    let mut reader = NsReader::from_str(xml);
    // `<text:tab/>` then reads as a start and an end, like any element.
    reader.config_mut().expand_empty_elements = true;

    let mut out = OdpText::default();
    let mut stack: Vec<Open> = Vec::new();
    let mut slide: Option<String> = None;
    let mut skipped = 0_usize;
    // Paragraphs open at once: a text box inside a shape inside a paragraph is rare, but legal.
    let mut paragraphs = 0_usize;
    let mut total = 0_usize;
    let mut line = String::new();

    while let Ok((namespace, event)) = reader.read_resolved_event() {
        // Text is read inside a paragraph of a slide, and outside notes and hidden text.
        let reading = paragraphs > 0 && skipped == 0 && slide.is_some();

        match event {
            Event::Start(element) => {
                if stack.len() >= MAX_DEPTH {
                    out.cut = true;

                    break;
                }

                let name = element.local_name();
                let name = name.as_ref();
                let text = is(&namespace, TEXT);
                let open = if is(&namespace, DRAW) && name == "page" && slide.is_none() {
                    if out.slides.len() >= max_slides {
                        out.cut = true;

                        break;
                    }

                    slide = Some(String::new());
                    out.names
                        .extend(element.attributes().flatten().find_map(|attribute| {
                            (attribute.key.local_name().as_ref() == "name")
                                .then(|| {
                                    attribute
                                        .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                                        .ok()
                                })
                                .flatten()
                                .map(|name| name.chars().take(200).collect::<String>())
                        }));

                    Open::Page
                } else if (is(&namespace, PRESENTATION) && name == "notes")
                    || (is(&namespace, OFFICE) && name == "forms")
                    || (text && matches!(name, "hidden-paragraph" | "hidden-text"))
                {
                    skipped += 1;

                    Open::Skipped
                } else if text && matches!(name, "p" | "h") {
                    if slide.is_some() && skipped == 0 {
                        paragraphs += 1;
                    }

                    Open::Paragraph
                } else {
                    if reading && text {
                        match name {
                            "tab" => line.push('\t'),
                            "line-break" => line.push('\n'),
                            "s" => {
                                let count = element
                                    .attributes()
                                    .flatten()
                                    .find(|attribute| attribute.key.local_name().as_ref() == "c")
                                    .and_then(|attribute| {
                                        attribute
                                            .normalized_value(quick_xml::XmlVersion::Implicit1_0)
                                            .ok()?
                                            .parse::<usize>()
                                            .ok()
                                    })
                                    .unwrap_or(1);

                                line.extend(std::iter::repeat_n(' ', count.clamp(1, MAX_SPACES)));
                            }
                            _ => {}
                        }
                    }

                    Open::Other
                };

                stack.push(open);
            }
            Event::End(_) => match stack.pop() {
                Some(Open::Page) => {
                    if let Some(done) = slide.take() {
                        total += done.len();
                        out.slides.push(done);
                        paragraphs = 0;

                        if total > MAX_TEXT_CHARS {
                            out.cut = true;

                            break;
                        }
                    }
                }
                Some(Open::Skipped) => skipped = skipped.saturating_sub(1),
                Some(Open::Paragraph) if slide.is_some() && skipped == 0 => {
                    paragraphs = paragraphs.saturating_sub(1);
                    end_line(&mut slide, &mut line, &mut out.cut);

                    // The deck's cap holds while a slide is read, not only when it ends.
                    if total + slide.as_ref().map_or(0, String::len) > MAX_TEXT_CHARS {
                        out.cut = true;

                        break;
                    }
                }
                _ => {}
            },
            Event::Text(text) if reading => line.push_str(&text.xml10_content()),
            Event::CData(text) if reading => line.push_str(&text.xml10_content()),
            Event::GeneralRef(reference) if reading => {
                if let Ok(Some(character)) = reference.resolve_char_ref() {
                    line.push(character);
                } else if let Some(entity) =
                    quick_xml::escape::resolve_predefined_entity(&reference)
                {
                    line.push_str(entity);
                }
            }
            Event::Eof => break,
            _ => {}
        }

        if line.len() > MAX_SLIDE_CHARS {
            out.cut = true;
            line.truncate(line.floor_char_boundary(MAX_SLIDE_CHARS));
            end_line(&mut slide, &mut line, &mut out.cut);
        }
    }

    // A part that ends (or is cut) inside a slide keeps what was read of it.
    if slide.is_some() {
        end_line(&mut slide, &mut line, &mut out.cut);
        out.slides.extend(slide);
    }

    out
}

/// Moves a finished line to the slide, without control characters, and within the slide's cap.
fn end_line(slide: &mut Option<String>, line: &mut String, cut: &mut bool) {
    let Some(slide) = slide.as_mut() else {
        line.clear();

        return;
    };
    let clean: String = line
        .chars()
        .filter(|character| !character.is_control() || matches!(character, '\t' | '\n'))
        .collect();
    let clean = clean.trim();

    if !clean.is_empty() {
        if slide.len() + clean.len() + 1 > MAX_SLIDE_CHARS {
            *cut = true;
        } else {
            if !slide.is_empty() {
                slide.push('\n');
            }

            slide.push_str(clean);
        }
    }

    line.clear();
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use zip::{CompressionMethod, write::SimpleFileOptions};

    use super::super::test_fixtures::{block_on, writer};
    use super::super::{ContentFormat, extract_document, shape::ODP};
    use super::*;

    const MAX: usize = 1 << 20;

    const NS: &str = r#"xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0""#;

    fn content(pages: &str) -> String {
        format!(
            r#"<?xml version="1.0"?><office:document-content {NS}><office:body><office:presentation>{pages}</office:presentation></office:body></office:document-content>"#
        )
    }

    fn odp(content: &str) -> Vec<u8> {
        let mut zip = writer(&[("mimetype", ODP)]);

        zip.start_file(
            "content.xml",
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
        )
        .unwrap();
        zip.write_all(content.as_bytes()).unwrap();
        zip.finish().unwrap().into_inner()
    }

    fn slides_of(xml: &str) -> Vec<String> {
        collect_slides(&content(xml), 1_000).slides
    }

    #[test]
    fn reads_the_text_of_each_slide_in_order_wherever_the_shape_keeps_it() {
        let slides = slides_of(
            r#"<draw:page><draw:custom-shape><text:p><text:span>Launch</text:span> plan</text:p></draw:custom-shape>
            <draw:frame><draw:text-box><text:h>Heading</text:h><text:list><text:list-item><text:p>One</text:p></text:list-item></text:list></draw:text-box></draw:frame></draw:page>
            <draw:page><draw:g><draw:custom-shape><text:p>Second slide</text:p></draw:custom-shape></draw:g></draw:page>"#,
        );

        assert_eq!(slides, ["Launch plan\nHeading\nOne", "Second slide"]);
    }

    #[test]
    fn leaves_out_notes_forms_and_hidden_text() {
        let slides = slides_of(
            r#"<draw:page><draw:custom-shape><text:p>Shown <text:hidden-text text:string-value="x">secret</text:hidden-text>here</text:p></draw:custom-shape>
            <text:hidden-paragraph text:condition="true"><text:p>hidden paragraph</text:p></text:hidden-paragraph>
            <office:forms><text:p>form text</text:p></office:forms>
            <presentation:notes><draw:frame><draw:text-box><text:p>speaker note</text:p></draw:text-box></draw:frame></presentation:notes>
            <draw:custom-shape><text:p>After the notes</text:p></draw:custom-shape></draw:page>"#,
        );

        assert_eq!(slides, ["Shown here\nAfter the notes"]);
    }

    #[test]
    fn spaces_tabs_breaks_entities_and_control_characters() {
        let slides = slides_of(
            "<draw:page><draw:custom-shape><text:p>a<text:s text:c=\"3\"/>b<text:tab/>c<text:line-break/>d &amp; e &#233; \u{1}x</text:p></draw:custom-shape></draw:page>",
        );

        assert_eq!(slides, ["a   b\tc\nd & e é x"]);
    }

    #[test]
    fn a_huge_space_count_is_a_few_spaces() {
        let slides = slides_of(
            r#"<draw:page><draw:custom-shape><text:p>a<text:s text:c="4000000000"/>b</text:p></draw:custom-shape></draw:page>"#,
        );

        assert_eq!(slides[0].len(), 2 + MAX_SPACES);
    }

    #[test]
    fn stops_at_the_slide_cap_and_says_so() {
        let pages =
            "<draw:page><draw:custom-shape><text:p>x</text:p></draw:custom-shape></draw:page>"
                .repeat(5);
        let text = collect_slides(&content(&pages), 3);

        assert_eq!(text.slides.len(), 3);
        assert!(text.cut);
    }

    #[test]
    fn stops_at_the_depth_cap() {
        let deep = "<draw:g>".repeat(MAX_DEPTH + 10);
        let text = collect_slides(
            &content(&format!(
                "<draw:page><draw:custom-shape><text:p>kept</text:p></draw:custom-shape>{deep}</draw:page>"
            )),
            10,
        );

        assert!(text.cut);
        assert_eq!(text.slides, ["kept"]);
    }

    #[test]
    fn a_part_past_its_inflated_cap_keeps_what_came_first_and_is_cut() {
        let filler = "<text:p>word</text:p>".repeat(1_000_000);
        let package = odp(&content(&format!(
            "<draw:page><draw:custom-shape><text:p>first</text:p></draw:custom-shape>{filler}</draw:page>"
        )));
        let text = odp_text(&package, 10_000, 1_000).unwrap();

        assert!(text.cut);
        assert!(text.slides[0].starts_with("first\nword"));
    }

    #[test]
    fn a_package_that_is_no_odp_gives_nothing() {
        assert_eq!(odp_text(b"not a zip", 10_000, 10), None);
        assert_eq!(
            odp_text(
                &writer(&[("mimetype", ODP)]).finish().unwrap().into_inner(),
                10_000,
                10
            ),
            None
        );
        // More entries than the limit.
        let package = odp(&content("<draw:page/>"));

        assert_eq!(odp_text(&package, 1, 10), None);
    }

    #[test]
    fn merge_leaves_xbergs_text_alone_when_it_has_every_slide_line() {
        let slides = collect_slides(
            &content(
                "<draw:page><draw:custom-shape><text:p>Launch plan</text:p></draw:custom-shape></draw:page>",
            ),
            10,
        );

        assert_eq!(merge("## page1\n\n**Launch** plan\n", &slides, MAX), None);
        assert_eq!(merge("", &OdpText::default(), MAX), None);
    }

    #[test]
    fn merge_replaces_markers_and_keeps_the_notes_xberg_found() {
        let slides = collect_slides(
            &content(
                "<draw:page><draw:custom-shape><text:p>Launch plan</text:p></draw:custom-shape></draw:page>",
            ),
            10,
        );

        assert_eq!(
            merge("page1\n", &slides, MAX)
                .map(|merged| merged.0)
                .as_deref(),
            Some("Launch plan")
        );
        assert_eq!(
            merge(
                "-----\n\n## page1\n\nCall the pilot customers.\n",
                &slides,
                MAX
            )
            .map(|merged| merged.0)
            .as_deref(),
            Some("Launch plan\n\nNotes:\nCall the pilot customers.")
        );
    }

    /// A file LibreOffice wrote (`soffice --headless --convert-to odp test/fixtures/sample.pptx`), not one
    /// this module's tests wrote.
    #[test]
    fn a_presentation_libreoffice_wrote_gives_its_slide_text() {
        let package = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/test/fixtures/libreoffice-sample.odp"
        ))
        .unwrap();

        for format in [ContentFormat::Plain, ContentFormat::Markdown] {
            let response =
                block_on(extract_document(package.clone(), ODP.to_owned(), format)).unwrap();

            assert_eq!(
                response.content, "Launch Plan\nThe narwhal milestone ships in spring.",
                "{format:?}"
            );
        }
    }

    #[test]
    fn a_slide_named_by_its_author_is_not_a_note() {
        let slides = collect_slides(
            &content(
                r#"<draw:page draw:name="Intro"><draw:custom-shape><text:p>Launch plan</text:p></draw:custom-shape></draw:page>"#,
            ),
            10,
        );

        assert_eq!(slides.names, ["Intro"]);
        assert_eq!(
            merge("## Intro\n\nCall the pilot customers.\n", &slides, MAX)
                .map(|merged| merged.0)
                .as_deref(),
            Some("Launch plan\n\nNotes:\nCall the pilot customers.")
        );
    }

    #[test]
    fn a_libreoffice_odp_reads_through_the_extractor_in_both_formats() {
        let package = odp(&content(
            r#"<draw:page draw:name="page1"><draw:custom-shape><text:p text:style-name="P1"><text:span>Launch Plan</text:span></text:p><text:p>The narwhal milestone ships in spring.</text:p></draw:custom-shape></draw:page>"#,
        ));

        for format in [ContentFormat::Plain, ContentFormat::Markdown] {
            let response =
                block_on(extract_document(package.clone(), ODP.to_owned(), format)).unwrap();

            assert_eq!(
                response.content,
                "Launch Plan\nThe narwhal milestone ships in spring."
            );
            assert!(response.warnings.is_empty());
        }
    }

    #[test]
    fn a_multibyte_paragraph_over_the_slide_cap_is_cut_at_a_character() {
        let text = "\u{20ac}".repeat(MAX_SLIDE_CHARS / 3 + 100_000);
        let slides = collect_slides(
            &content(&format!(
                "<draw:page><draw:custom-shape><text:p>{text}</text:p></draw:custom-shape></draw:page>"
            )),
            10,
        );

        assert!(slides.cut);
        assert!(slides.slides[0].len() <= MAX_SLIDE_CHARS);
        assert!(slides.slides[0].chars().all(|c| c == '\u{20ac}'));
    }

    #[test]
    fn the_merged_text_is_cut_at_the_limit_on_a_character() {
        let slides = collect_slides(
            &content(
                "<draw:page><draw:custom-shape><text:p>\u{e9}\u{e9}\u{e9}</text:p></draw:custom-shape></draw:page>",
            ),
            10,
        );
        let (text, cut) = merge("page1\n", &slides, 5).unwrap();

        assert!(cut);
        assert_eq!(text, "\u{e9}\u{e9}");
    }

    #[test]
    fn a_table_row_xberg_writes_as_one_line_is_not_repeated_as_a_note() {
        let slides = collect_slides(
            &content(
                "<draw:page><draw:custom-shape><text:p>alpha one</text:p><text:p>beta two</text:p><text:p>gamma three</text:p><text:p>delta four</text:p></draw:custom-shape></draw:page>",
            ),
            10,
        );
        let (text, _) = merge("page1\n\nalpha one beta two gamma three\n", &slides, MAX).unwrap();

        assert_eq!(text, "alpha one\nbeta two\ngamma three\ndelta four");
    }

    #[test]
    fn many_distinct_lines_merge_in_linear_time() {
        let pages: String = (0..60)
            .map(|slide| {
                let lines: String = (0..1_000)
                    .map(|n| format!("<text:p>line number {}</text:p>", slide * 1_000 + n))
                    .collect();

                format!("<draw:page><draw:custom-shape>{lines}</draw:custom-shape></draw:page>")
            })
            .collect();
        let slides = collect_slides(&content(&pages), 100);
        let start = std::time::Instant::now();
        let merged = merge("page1\n", &slides, usize::MAX).unwrap();

        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        assert!(merged.0.contains("line number 59999"));
    }
}
