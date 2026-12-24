//! The text of the SmartArt diagrams in a DOCX. xberg reads a PPTX diagram's
//! text into its slide, but nothing of a Word document's diagrams.
//!
//! Only `word/diagrams/data<N>.xml` is read: `drawing<N>.xml` holds a rendered
//! copy of the same text.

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

/// DrawingML, transitional and strict.
const DRAWINGML: [&str; 2] = [
    "http://schemas.openxmlformats.org/drawingml/2006/main",
    "http://purl.oclc.org/ooxml/drawingml/main",
];

/// The text of every diagram point, one point per line, diagrams in part-number
/// order. `None` when there is no such text, or `docx` is not a readable zip.
pub fn docx_diagram_text(docx: &[u8]) -> Option<String> {
    let mut archive = ZipArchive::new(Cursor::new(docx)).ok()?;
    let mut parts: Vec<(u32, String)> = archive
        .file_names()
        // A name that does not decode is no diagram part.
        .filter_map(Result::ok)
        .filter_map(|name| Some((part_number(&name)?, name.into_owned())))
        .collect();

    parts.sort_unstable();

    let mut remaining = MAX_DIAGRAM_BYTES;
    let mut points = Vec::new();

    for (_, name) in parts {
        let Ok(part) = archive.by_name(&name) else {
            continue;
        };
        let mut xml = Vec::new();
        // A part that fails to inflate part-way still yields the points before that.
        let _ = part.take(remaining).read_to_end(&mut xml);

        remaining -= xml.len() as u64;
        collect_points(&String::from_utf8_lossy(&xml), &mut points);
    }

    (!points.is_empty()).then(|| points.join("\n"))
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
    let mut point = String::new();
    // Inside an `a:t`. The point's own body is `dgm:t`, which is not one.
    let mut in_text = false;

    while let Ok((namespace, event)) = reader.read_resolved_event() {
        let drawing =
            matches!(namespace, ResolveResult::Bound(Namespace(uri)) if DRAWINGML.contains(&uri));

        match event {
            Event::Start(element) if drawing => match element.local_name().as_ref() {
                "t" => in_text = true,
                "br" | "tab" => point.push(' '),
                _ => {}
            },
            Event::Empty(element) if drawing => {
                if matches!(element.local_name().as_ref(), "br" | "tab") {
                    point.push(' ');
                }
            }
            Event::End(element) => match element.local_name().as_ref() {
                "t" if drawing => in_text = false,
                // Runs split words, so only paragraphs are spaced apart.
                "p" if drawing => point.push(' '),
                "pt" if !drawing => end_point(&mut point, points),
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

/// Minimal OOXML packages, written in code, for the tests here and in `lib.rs`.
#[cfg(test)]
pub(crate) mod fixtures {
    use std::io::{Cursor, Write};

    use zip::{ZipWriter, write::SimpleFileOptions};

    const RELATIONSHIPS: &str =
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

    pub fn zip(parts: &[(&str, &str)]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));

        for (path, content) in parts {
            zip.start_file(*path, SimpleFileOptions::default()).unwrap();
            zip.write_all(content.as_bytes()).unwrap();
        }

        zip.finish().unwrap().into_inner()
    }

    /// A diagram data part with one point per entry; each entry is the point's
    /// runs, and a point with none has no text body, as Word writes the root.
    pub fn data_part(points: &[&[&str]]) -> String {
        let points: String = points
            .iter()
            .map(|runs| {
                if runs.is_empty() {
                    return r#"<dgm:pt modelId="0" type="doc"/>"#.to_owned();
                }

                let runs: String = runs
                    .iter()
                    .map(|run| format!("<a:r><a:t>{run}</a:t></a:r>"))
                    .collect();

                format!(
                    r#"<dgm:pt modelId="1"><dgm:t><a:bodyPr/><a:p>{runs}</a:p></dgm:t></dgm:pt>"#
                )
            })
            .collect();

        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?><dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dgm:ptLst>{points}</dgm:ptLst></dgm:dataModel>"#
        )
    }

    fn package_rels(target: &str) -> String {
        format!(
            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{RELATIONSHIPS}/officeDocument" Target="{target}"/></Relationships>"#
        )
    }

    fn content_types() -> &'static str {
        r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/></Types>"#
    }

    /// A Word document with a heading, a body paragraph and the given extra parts.
    pub fn docx(extra: &[(&str, &str)]) -> Vec<u8> {
        let document = r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Release plan</w:t></w:r></w:p><w:p><w:r><w:t>The diagram shows the steps.</w:t></w:r></w:p></w:body></w:document>"#;
        let rels = package_rels("word/document.xml");
        let mut parts = vec![
            ("[Content_Types].xml", content_types()),
            ("_rels/.rels", rels.as_str()),
            ("word/document.xml", document),
        ];

        parts.extend_from_slice(extra);
        zip(&parts)
    }

    /// Two slides; the second holds a diagram with the given data part, and the
    /// rendered copy PowerPoint keeps beside it.
    pub fn pptx_with_diagram_on_slide_2(data: &str) -> Vec<u8> {
        let slide = |body: &str| {
            format!(
                r#"<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="{RELATIONSHIPS}"><p:cSld><p:spTree>{body}</p:spTree></p:cSld></p:sld>"#
            )
        };
        let text = |text: &str| {
            format!(
                r#"<p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>"#
            )
        };
        let frame = r#"<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Diagram"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rId2"/></a:graphicData></a:graphic></p:graphicFrame>"#;
        let presentation_rels = format!(
            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{RELATIONSHIPS}/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="{RELATIONSHIPS}/slide" Target="slides/slide2.xml"/></Relationships>"#
        );
        let slide_rels = format!(
            r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="{RELATIONSHIPS}/diagramData" Target="../diagrams/data1.xml"/></Relationships>"#
        );

        zip(&[
            ("[Content_Types].xml", content_types()),
            ("_rels/.rels", &package_rels("ppt/presentation.xml")),
            ("ppt/presentation.xml", "<presentation/>"),
            ("ppt/_rels/presentation.xml.rels", &presentation_rels),
            ("ppt/slides/slide1.xml", &slide(&text("Opening slide"))),
            (
                "ppt/slides/slide2.xml",
                &slide(&format!("{}{frame}", text("Process slide"))),
            ),
            ("ppt/slides/_rels/slide2.xml.rels", &slide_rels),
            ("ppt/diagrams/data1.xml", data),
            ("ppt/diagrams/drawing1.xml", data),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::{
        fixtures::{data_part, docx, zip},
        *,
    };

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
three</x:t></x:r></x:p>
            <x:p><x:fld><x:t>four</x:t></x:fld></x:p>
        </d:t></d:pt></d:ptLst></d:dataModel>"#;

        assert_eq!(points_of(xml), ["one two three four"]);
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

        assert_eq!(
            docx_diagram_text(&package).as_deref(),
            Some("first\nsecond\nthird")
        );
    }

    #[test]
    fn finds_nothing_without_diagram_text() {
        assert_eq!(docx_diagram_text(&docx(&[])), None);
        assert_eq!(
            docx_diagram_text(&docx(&[("word/diagrams/data1.xml", &data_part(&[&[]]))])),
            None
        );
        assert_eq!(docx_diagram_text(b"not a zip"), None);
    }

    #[test]
    fn stops_at_the_inflated_byte_cap() {
        let filler = " ".repeat(MAX_DIAGRAM_BYTES as usize);
        let package = zip(&[
            ("word/diagrams/data1.xml", &data_part(&[&["kept"]])),
            ("word/diagrams/data2.xml", &filler),
            ("word/diagrams/data3.xml", &data_part(&[&["dropped"]])),
        ]);

        assert_eq!(docx_diagram_text(&package).as_deref(), Some("kept"));
    }
}
