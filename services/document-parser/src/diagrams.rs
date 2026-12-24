//! The text of the SmartArt diagrams in a DOCX. xberg reads a PPTX diagram's
//! text into its slide, but nothing of a Word document's diagrams.
//!
//! Only `word/diagrams/data<N>.xml` is read: `drawing<N>.xml` holds a rendered
//! copy of the same text.
//!
//! xberg never inflates these parts, so what bounds them is here: the package is
//! untrusted, and the isolate has a CPU limit.

use std::io::{Cursor, Read};

use quick_xml::{
    NsReader,
    events::Event,
    name::{Namespace, ResolveResult},
};
use zip::ZipArchive;

/// The most diagram XML inflated for one document, all parts together. It bounds
/// what a small upload can expand to; real parts are tens of kilobytes. Text past
/// it is dropped.
const MAX_DIAGRAM_BYTES: u64 = 4 * 1024 * 1024;

/// The most compressed diagram data decoded for one document. Decoding costs CPU
/// by the compressed byte: a stream of empty deflate blocks yields nothing, so
/// [`MAX_DIAGRAM_BYTES`] never stops it.
const MAX_DIAGRAM_COMPRESSED_BYTES: u64 = 2 * 1024 * 1024;

/// The most diagram parts opened, lowest part numbers first.
pub(crate) const MAX_DIAGRAM_PARTS: usize = 256;

/// DrawingML, transitional and strict.
const DRAWINGML: [&str; 2] = [
    "http://schemas.openxmlformats.org/drawingml/2006/main",
    "http://purl.oclc.org/ooxml/drawingml/main",
];

/// The diagram data model's own namespace, transitional and strict.
const DIAGRAM: [&str; 2] = [
    "http://schemas.openxmlformats.org/drawingml/2006/diagram",
    "http://purl.oclc.org/ooxml/drawingml/diagram",
];

/// The text of every diagram point, one point per line, diagrams in part-number
/// order. `None` when there is no such text, or `docx` is not a zip to read it
/// from: unreadable, of more than `max_files` entries (xberg's own limit, past
/// which it refuses the document), or with entries that share bytes.
pub fn docx_diagram_text(docx: &[u8], max_files: usize) -> Option<String> {
    let mut archive = ZipArchive::new(Cursor::new(docx)).ok()?;

    if archive.len() > max_files {
        return None;
    }

    let mut parts: Vec<(u32, String)> = archive
        .file_names()
        // A name that does not decode is no diagram part.
        .filter_map(Result::ok)
        .filter_map(|name| Some((part_number(&name)?, name.into_owned())))
        .collect();

    // Entries that share bytes make a small file decode them once for each, and
    // Word writes none. The check reads every entry's header, so only a package
    // with diagrams pays for it.
    if parts.is_empty() || archive.has_overlapping_entries().unwrap_or(true) {
        return None;
    }

    parts.sort_unstable();
    parts.truncate(MAX_DIAGRAM_PARTS);

    let mut remaining = MAX_DIAGRAM_BYTES;
    let mut compressed_remaining = MAX_DIAGRAM_COMPRESSED_BYTES;
    let mut points = Vec::new();

    for (_, name) in parts {
        if remaining == 0 {
            break;
        }

        let Ok(part) = archive.by_name(&name) else {
            continue;
        };
        let Some(left) = compressed_remaining.checked_sub(part.compressed_size()) else {
            break;
        };
        compressed_remaining = left;

        let xml = inflate(part, remaining);

        remaining -= xml.len() as u64;
        collect_points(&String::from_utf8_lossy(&xml), &mut points);
    }

    (!points.is_empty()).then(|| points.join("\n"))
}

/// At most `limit` inflated bytes of `part`. A part that fails part-way still
/// yields what came before.
fn inflate(part: impl Read, limit: u64) -> Vec<u8> {
    let mut xml = Vec::new();
    let _ = part.take(limit).read_to_end(&mut xml);

    xml
}

fn part_number(name: &str) -> Option<u32> {
    name.strip_prefix("word/diagrams/data")?
        .strip_suffix(".xml")?
        .parse()
        .ok()
}

/// Appends the text of each non-empty `dgm:pt` in one data part to `points`.
/// Malformed XML ends the part; what was read before it is kept.
fn collect_points(xml: &str, points: &mut Vec<String>) {
    let mut reader = NsReader::from_str(xml);
    // `<a:br/>` then reads as a start and an end, like any element.
    reader.config_mut().expand_empty_elements = true;
    let mut point = String::new();
    // Inside an `a:t`. The point's own body is `dgm:t`, which is not one.
    let mut in_text = false;

    while let Ok((namespace, event)) = reader.read_resolved_event() {
        let uri = match namespace {
            ResolveResult::Bound(Namespace(uri)) => uri,
            _ => "",
        };
        let drawing = DRAWINGML.contains(&uri);

        match event {
            Event::Start(element) if drawing => match element.local_name().as_ref() {
                "t" => in_text = true,
                "br" | "tab" => point.push(' '),
                _ => {}
            },
            Event::End(element) => match element.local_name().as_ref() {
                "t" if drawing => in_text = false,
                // Runs split words, so only paragraphs are spaced apart.
                "p" if drawing => point.push(' '),
                "pt" if DIAGRAM.contains(&uri) => end_point(&mut point, points),
                _ => {}
            },
            Event::Text(text) if in_text => point.push_str(&text.xml10_content()),
            Event::CData(text) if in_text => point.push_str(&text.xml10_content()),
            Event::GeneralRef(reference) if in_text => {
                if let Ok(Some(character)) = reference.resolve_char_ref() {
                    point.push(character);
                } else if let Some(entity) =
                    quick_xml::escape::resolve_predefined_entity(&reference)
                {
                    point.push_str(entity);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }

    // A part cut short leaves its last point open.
    end_point(&mut point, points);
}

/// Moves `point` into `points` as one line, unless it holds no text.
fn end_point(point: &mut String, points: &mut Vec<String>) {
    let line = point.split_whitespace().collect::<Vec<_>>().join(" ");

    if !line.is_empty() {
        points.push(line);
    }

    point.clear();
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use zip::{CompressionMethod, write::SimpleFileOptions};

    use super::*;
    use crate::test_fixtures::{data_part, docx, writer, zip};

    /// [`docx_diagram_text`] under an entry limit no fixture reaches.
    fn text_of(package: &[u8]) -> Option<String> {
        docx_diagram_text(package, 10_000)
    }

    fn points_of(xml: &str) -> Vec<String> {
        let mut points = Vec::new();

        collect_points(xml, &mut points);
        points
    }

    #[test]
    fn reads_one_line_per_point_and_skips_empty_ones() {
        let xml = data_part(&[&[], &["Draft"], &["  "], &[""], &["Rev", "iew"], &["Ship"]]);

        assert_eq!(points_of(&xml), ["Draft", "Review", "Ship"]);
    }

    #[test]
    fn keeps_a_point_with_breaks_and_paragraphs_on_one_line() {
        let xml = r#"<d:dataModel xmlns:d="http://purl.oclc.org/ooxml/drawingml/diagram" xmlns:x="http://purl.oclc.org/ooxml/drawingml/main"><d:ptLst><d:pt><d:spPr><x:custGeom><x:pt x="0" y="0"/></x:custGeom></d:spPr><d:t>
            <x:p><x:r><x:t>one</x:t></x:r><x:br/><x:r><x:t>two
three</x:t></x:r><x:tab/><x:r><x:t/></x:r><x:r><x:t>four</x:t></x:r></x:p>
            <x:p/>
            <x:p><x:fld><x:t>five</x:t></x:fld></x:p>
        </d:t></d:pt></d:ptLst></d:dataModel>"#;

        assert_eq!(points_of(xml), ["one two three four five"]);
    }

    #[test]
    fn ends_a_point_only_at_the_diagram_namespace_pt() {
        let xml = r#"<dgm:pt xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:o="urn:other"><dgm:t><a:p><a:r><a:t>one</a:t></a:r></a:p><o:pt/><pt/><a:p><a:r><a:t>two</a:t></a:r></a:p></dgm:t></dgm:pt>"#;

        assert_eq!(points_of(xml), ["one two"]);
    }

    #[test]
    fn decodes_entities_and_character_references() {
        let xml = data_part(&[&["R&amp;D &lt;2&gt; &#233;&#x21;"], &["<![CDATA[a < b]]>"]]);

        assert_eq!(points_of(&xml), ["R&D <2> é!", "a < b"]);
    }

    #[test]
    fn keeps_what_it_read_of_a_part_cut_short() {
        let xml = data_part(&[&["Draft"], &["Ship"]]);
        let cut = &xml[..xml.find("Ship").unwrap() + "Ship".len()];

        assert_eq!(points_of(cut), ["Draft", "Ship"]);
    }

    #[test]
    fn orders_diagrams_by_part_number_and_reads_only_data_parts() {
        let package = docx(&[
            ("word/diagrams/data10.xml", &data_part(&[&["third"]])),
            (
                "word/diagrams/drawing1.xml",
                &data_part(&[&["rendered copy"]]),
            ),
            ("word/diagrams/data2.xml", &data_part(&[&["second"]])),
            ("word/diagrams/data1.xml", &data_part(&[&["first"]])),
        ]);

        assert_eq!(text_of(&package).as_deref(), Some("first\nsecond\nthird"));
    }

    #[test]
    fn finds_nothing_without_diagram_text() {
        assert_eq!(text_of(&docx(&[])), None);
        assert_eq!(
            text_of(&docx(&[("word/diagrams/data1.xml", &data_part(&[&[]]))])),
            None
        );
        assert_eq!(text_of(b"not a zip"), None);
    }

    #[test]
    fn inflates_no_more_of_a_part_than_the_cap() {
        let filler = " ".repeat(MAX_DIAGRAM_BYTES as usize + 1);
        let package = zip(&[("word/diagrams/data1.xml", &filler)]);
        let mut archive = ZipArchive::new(Cursor::new(package)).unwrap();
        let part = archive.by_name("word/diagrams/data1.xml").unwrap();

        assert_eq!(
            inflate(part, MAX_DIAGRAM_BYTES).len() as u64,
            MAX_DIAGRAM_BYTES
        );
    }

    #[test]
    fn stops_at_the_inflated_byte_cap() {
        let filler = " ".repeat(MAX_DIAGRAM_BYTES as usize);
        let package = zip(&[
            ("word/diagrams/data1.xml", &data_part(&[&["kept"]])),
            ("word/diagrams/data2.xml", &filler),
            ("word/diagrams/data3.xml", &data_part(&[&["dropped"]])),
        ]);

        assert_eq!(text_of(&package).as_deref(), Some("kept"));
    }

    #[test]
    fn skips_a_package_whose_entries_share_data() {
        let mut package = writer(&[("word/diagrams/data1.xml", &data_part(&[&["Draft"]]))]);

        package
            .shallow_copy_file("word/diagrams/data1.xml", "word/diagrams/data2.xml")
            .unwrap();

        assert_eq!(text_of(&package.finish().unwrap().into_inner()), None);
    }

    #[test]
    fn skips_a_package_with_more_entries_than_allowed() {
        let part = data_part(&[&["Draft"]]);
        let package = zip(&[
            ("word/diagrams/data1.xml", &part),
            ("word/document.xml", "<document/>"),
        ]);

        assert_eq!(docx_diagram_text(&package, 2).as_deref(), Some("Draft"));
        assert_eq!(docx_diagram_text(&package, 1), None);
    }

    #[test]
    fn opens_only_the_lowest_numbered_parts_up_to_the_cap() {
        let parts: Vec<(String, String)> = (1..=MAX_DIAGRAM_PARTS + 3)
            .map(|number| {
                (
                    format!("word/diagrams/data{number}.xml"),
                    data_part(&[&[&format!("step {number}")]]),
                )
            })
            .collect();
        let entries: Vec<(&str, &str)> = parts
            .iter()
            .map(|(name, part)| (name.as_str(), part.as_str()))
            .collect();
        let text = text_of(&zip(&entries)).unwrap();

        assert_eq!(text.lines().count(), MAX_DIAGRAM_PARTS);
        assert!(
            text.ends_with(&format!("step {MAX_DIAGRAM_PARTS}")),
            "{text}"
        );
    }

    /// `data1` says "kept", then one stored part of each size, then a part that
    /// says "dropped". Stored, so the compressed size is the size written here,
    /// and all of it stays under [`MAX_DIAGRAM_BYTES`].
    fn with_stored_parts_between(sizes: &[u64]) -> Vec<u8> {
        let mut package = writer(&[("word/diagrams/data1.xml", &data_part(&[&["kept"]]))]);
        let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        for (index, size) in sizes.iter().enumerate() {
            package
                .start_file(format!("word/diagrams/data{}.xml", index + 2), stored)
                .unwrap();
            package.write_all(&vec![b' '; *size as usize]).unwrap();
        }

        package
            .start_file("word/diagrams/data9.xml", SimpleFileOptions::default())
            .unwrap();
        package
            .write_all(data_part(&[&["dropped"]]).as_bytes())
            .unwrap();
        package.finish().unwrap().into_inner()
    }

    #[test]
    fn stops_at_a_part_past_the_compressed_byte_budget() {
        let package = with_stored_parts_between(&[MAX_DIAGRAM_COMPRESSED_BYTES + 1]);

        assert_eq!(text_of(&package).as_deref(), Some("kept"));
    }

    #[test]
    fn counts_the_compressed_bytes_of_all_parts_together() {
        let half = MAX_DIAGRAM_COMPRESSED_BYTES / 2;
        let package = with_stored_parts_between(&[half, half]);

        assert_eq!(text_of(&package).as_deref(), Some("kept"));
    }
}
