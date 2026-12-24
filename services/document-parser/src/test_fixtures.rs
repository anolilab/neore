//! Minimal OOXML packages, written in code, for the tests in `lib.rs` and
//! `diagrams.rs`.

use std::io::{Cursor, Write};

use zip::{ZipWriter, write::SimpleFileOptions};

const RELATIONSHIPS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

pub fn zip(parts: &[(&str, &str)]) -> Vec<u8> {
    writer(parts).finish().unwrap().into_inner()
}

/// The same, still open for more entries.
pub fn writer(parts: &[(&str, &str)]) -> ZipWriter<Cursor<Vec<u8>>> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));

    for (path, content) in parts {
        zip.start_file(*path, SimpleFileOptions::default()).unwrap();
        zip.write_all(content.as_bytes()).unwrap();
    }

    zip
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

            format!(r#"<dgm:pt modelId="1"><dgm:t><a:bodyPr/><a:p>{runs}</a:p></dgm:t></dgm:pt>"#)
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
