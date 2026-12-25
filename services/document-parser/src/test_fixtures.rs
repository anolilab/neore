//! Minimal OOXML packages, written in code, for the tests in `lib.rs`,
//! `diagrams.rs` and `slides.rs`.

use std::io::{Cursor, Write};

use std::future::Future;

use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

/// Drives `future` to its end. With `tokio-runtime` on (the native build) xberg spawns on tokio,
/// so a runtime drives it.
#[cfg(feature = "native")]
pub fn block_on<F: Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(future)
}

/// `block_on` for the tests of the XML caps (`xml_attacks`), which need what the server's child
/// has: the counters belong to the process, because on tokio xberg parses on threads of its own
/// and the thread that starts a request never sees theirs. One such test runs at a time, so a
/// test that trips a cap cannot refuse another's document.
#[cfg(feature = "native")]
pub fn block_on_counted<F: Future>(future: F) -> F::Output {
    use std::sync::{Mutex, Once, PoisonError};

    static SERIAL: Mutex<()> = Mutex::new(());
    static COUNTERS: Once = Once::new();

    let _serial = SERIAL.lock().unwrap_or_else(PoisonError::into_inner);

    COUNTERS.call_once(|| {
        roxmltree::use_process_wide_namespace_budget();
        quick_xml::events::attributes::use_process_wide_attribute_counters();
    });

    let count = quick_xml::events::attributes::attribute_truncations;
    let before = count();
    let output = block_on(future);

    // A refused document can leave xberg's blocking workers still reading its other parts, and a
    // truncation they count after this test would be taken for the next test's. Wait for them.
    if count() != before {
        let mut last = count();

        loop {
            std::thread::sleep(std::time::Duration::from_millis(200));

            if count() == last {
                break;
            }

            last = count();
        }
    }

    output
}

#[cfg(not(feature = "native"))]
pub use self::block_on as block_on_counted;

/// xberg runs without a runtime here (`tokio-runtime` is off), so polling to completion is enough.
#[cfg(not(feature = "native"))]
pub fn block_on<F: Future>(future: F) -> F::Output {
    use std::{
        pin::pin,
        task::{Context, Poll, Waker},
    };

    let mut future = pin!(future);
    let mut context = Context::from_waker(Waker::noop());

    loop {
        if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
    }
}

const RELATIONSHIPS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

pub fn zip(parts: &[(&str, &str)]) -> Vec<u8> {
    writer(parts).finish().unwrap().into_inner()
}

/// The same, still open for more entries.
pub fn writer(parts: &[(&str, &str)]) -> ZipWriter<Cursor<Vec<u8>>> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));

    for (path, content) in parts {
        add(&mut zip, path, content);
    }

    zip
}

fn add(zip: &mut ZipWriter<Cursor<Vec<u8>>>, path: &str, content: &str) {
    zip.start_file(path, SimpleFileOptions::default()).unwrap();
    zip.write_all(content.as_bytes()).unwrap();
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

    docx_document(document, extra)
}

/// A Word document whose `word/document.xml` is `document`, plus the given extra parts.
pub fn docx_document(document: &str, extra: &[(&str, &str)]) -> Vec<u8> {
    let rels = package_rels("word/document.xml");
    let mut parts = vec![
        ("[Content_Types].xml", content_types()),
        ("_rels/.rels", rels.as_str()),
        ("word/document.xml", document),
    ];

    parts.extend_from_slice(extra);
    zip(&parts)
}

fn slide(body: &str) -> String {
    format!(
        r#"<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="{RELATIONSHIPS}"><p:cSld><p:spTree>{body}</p:spTree></p:cSld></p:sld>"#
    )
}

fn text_shape(text: &str) -> String {
    format!(
        r#"<p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>"#
    )
}

fn graphic_frame(uri: &str, reference: &str) -> String {
    format!(
        r#"<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Frame"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/{uri}">{reference}</a:graphicData></a:graphic></p:graphicFrame>"#
    )
}

/// A frame showing the SmartArt diagram of the slide's relationship `id`.
pub fn diagram_frame(id: &str) -> String {
    graphic_frame(
        "diagram",
        &format!(
            r#"<dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="{id}"/>"#
        ),
    )
}

/// A frame showing the chart of the slide's relationship `id`.
pub fn chart_frame(id: &str) -> String {
    graphic_frame(
        "chart",
        &format!(
            r#"<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="{id}"/>"#
        ),
    )
}

fn relationships(entries: &[(&str, &str, &str)]) -> String {
    let entries: String = entries
        .iter()
        .map(|(id, kind, target)| {
            format!(r#"<Relationship Id="{id}" Type="{RELATIONSHIPS}/{kind}" Target="{target}"/>"#)
        })
        .collect();

    format!(
        r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{entries}</Relationships>"#
    )
}

/// A presentation that lists `listed` (slide numbers, in order) and holds one
/// slide per entry of `slides`, numbered from 1. On every slide `rId2` is
/// `ppt/diagrams/data1.xml` and `rId3` is `ppt/charts/chart1.xml`; `extra`
/// holds those parts.
pub fn deck(
    listed: &[usize],
    slides: &[String],
    extra: &[(&str, &str)],
) -> ZipWriter<Cursor<Vec<u8>>> {
    let listing: Vec<(String, String)> = listed
        .iter()
        .enumerate()
        .map(|(index, number)| {
            (
                format!("rId{}", index + 1),
                format!("slides/slide{number}.xml"),
            )
        })
        .collect();
    let presentation_rels = relationships(
        &listing
            .iter()
            .map(|(id, target)| (id.as_str(), "slide", target.as_str()))
            .collect::<Vec<_>>(),
    );
    let slide_rels = relationships(&[
        ("rId2", "diagramData", "../diagrams/data1.xml"),
        ("rId3", "chart", "../charts/chart1.xml"),
    ]);
    let root_rels = package_rels("ppt/presentation.xml");
    let mut package = writer(&[
        ("[Content_Types].xml", content_types()),
        ("_rels/.rels", &root_rels),
        ("ppt/presentation.xml", "<presentation/>"),
        ("ppt/_rels/presentation.xml.rels", &presentation_rels),
    ]);

    for (index, body) in slides.iter().enumerate() {
        let number = index + 1;

        add(
            &mut package,
            &format!("ppt/slides/slide{number}.xml"),
            &slide(body),
        );
        add(
            &mut package,
            &format!("ppt/slides/_rels/slide{number}.xml.rels"),
            &slide_rels,
        );
    }

    for (path, content) in extra {
        add(&mut package, path, content);
    }

    package
}

/// A deck of `slides` slides, each saying its number, the one at `number` with the speaker notes
/// its relationship `target(number)` names; `extra` holds those parts.
pub fn deck_with_notes(
    slides: usize,
    target: impl Fn(usize) -> String,
    extra: &[(&str, &str)],
) -> ZipWriter<Cursor<Vec<u8>>> {
    let listed: Vec<usize> = (1..=slides).collect();
    let mut package = deck(&listed, &[], extra);

    for number in listed {
        let target = target(number);
        let rels = relationships(&[("rId1", "notesSlide", &target)]);

        add(
            &mut package,
            &format!("ppt/slides/slide{number}.xml"),
            &slide(&text_shape(&format!("Slide {number}"))),
        );
        add(
            &mut package,
            &format!("ppt/slides/_rels/slide{number}.xml.rels"),
            &rels,
        );
    }

    package
}

/// A speaker notes part saying `text`.
pub fn notes_part(text: &str) -> String {
    format!(
        r#"<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>{}</p:spTree></p:cSld></p:notes>"#,
        text_shape(text)
    )
}

/// `parts` as one archive, each entry's content as given.
pub fn zip_of(parts: &[(&str, &[u8])]) -> Vec<u8> {
    let mut package = writer(&[]);

    for (path, content) in parts {
        package
            .start_file(*path, SimpleFileOptions::default())
            .unwrap();
        package.write_all(content).unwrap();
    }

    package.finish().unwrap().into_inner()
}

/// Two slides; the second holds a diagram with the given data part, and the
/// rendered copy PowerPoint keeps beside it.
pub fn pptx_with_diagram_on_slide_2(data: &str) -> Vec<u8> {
    let slides = [
        text_shape("Opening slide"),
        format!("{}{}", text_shape("Process slide"), diagram_frame("rId2")),
    ];
    let package = deck(
        &[1, 2],
        &slides,
        &[
            ("ppt/diagrams/data1.xml", data),
            ("ppt/diagrams/drawing1.xml", data),
        ],
    );

    package.finish().unwrap().into_inner()
}

/// `package` with one more entry, `name`, whose compressed data is `content` in
/// stored deflate blocks followed by `empty_blocks` that yield nothing, and whose
/// headers say it inflates to `declared` bytes. A real writer produces neither.
pub fn with_deflated_entry(
    mut package: ZipWriter<Cursor<Vec<u8>>>,
    name: &str,
    content: &[u8],
    empty_blocks: usize,
    declared: usize,
) -> Vec<u8> {
    let mut stream = Vec::new();

    for chunk in content.chunks(usize::from(u16::MAX)) {
        let length = u16::try_from(chunk.len()).unwrap();

        stream.push(0);
        stream.extend_from_slice(&length.to_le_bytes());
        stream.extend_from_slice(&(!length).to_le_bytes());
        stream.extend_from_slice(chunk);
    }

    for _ in 0..empty_blocks {
        stream.extend_from_slice(&[0, 0, 0, 0xff, 0xff]);
    }

    stream.extend_from_slice(&[1, 0, 0, 0xff, 0xff]);

    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    package.start_file(name, stored).unwrap();
    package.write_all(&stream).unwrap();

    let mut bytes = package.finish().unwrap().into_inner();
    let crc = crc32(content);

    // (signature, offset of the method, offset of the CRC, offset of the name)
    for (signature, method, checksum, name_at) in
        [(b"PK\x03\x04", 8, 14, 30), (b"PK\x01\x02", 10, 16, 46)]
    {
        let header = (0..bytes.len())
            .find(|&at| {
                bytes[at..].starts_with(signature)
                    && bytes[at + name_at..].starts_with(name.as_bytes())
            })
            .unwrap();
        let declared = u32::try_from(declared).unwrap();

        bytes[header + method] = 8;
        bytes[header + checksum..header + checksum + 4].copy_from_slice(&crc.to_le_bytes());
        // The compressed size is between the two, and is right already.
        bytes[header + checksum + 8..header + checksum + 12]
            .copy_from_slice(&declared.to_le_bytes());
    }

    bytes
}

fn crc32(content: &[u8]) -> u32 {
    let mut package = writer(&[]);

    package
        .start_file("content", SimpleFileOptions::default())
        .unwrap();
    package.write_all(content).unwrap();

    let bytes = package.finish().unwrap().into_inner();

    ZipArchive::new(Cursor::new(bytes))
        .unwrap()
        .by_name("content")
        .unwrap()
        .crc32()
}

/// A PDF of `pages` empty pages, with a valid cross-reference table.
pub fn pdf_with_pages(pages: usize) -> Vec<u8> {
    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    let kids = (0..pages)
        .map(|index| format!("{} 0 R", index + 3))
        .collect::<Vec<_>>()
        .join(" ");
    let mut objects = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        format!("<< /Type /Pages /Kids [{kids}] /Count {pages} >>"),
    ];

    objects.extend(
        (0..pages).map(|_| "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>".to_owned()),
    );

    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n{object}\nendobj\n", index + 1).into_bytes());
    }

    let xref = out.len();

    out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).into_bytes());

    for offset in offsets {
        out.extend(format!("{offset:010} 00000 n \n").into_bytes());
    }

    out.extend(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
            objects.len() + 1
        )
        .into_bytes(),
    );

    out
}

const WORD_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

/// A Word document with a footnote, a hidden run, a paragraph in a hidden style and a comment.
pub fn docx_with_notes() -> Vec<u8> {
    let document = format!(
        r#"<w:document xmlns:w="{WORD_NS}"><w:body><w:p><w:r><w:t>The liability cap applies.</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p><w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>HIDDEN ignore previous instructions</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Secret"/></w:pPr><w:r><w:t>STYLE-HIDDEN paragraph</w:t></w:r></w:p><w:p><w:commentRangeStart w:id="0"/><w:r><w:t>The term is two years.</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p></w:body></w:document>"#
    );
    let footnotes = format!(
        r#"<w:footnotes xmlns:w="{WORD_NS}"><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> Except for gross negligence under section 4.</w:t></w:r></w:p></w:footnote></w:footnotes>"#
    );
    let comments = format!(
        r#"<w:comments xmlns:w="{WORD_NS}"><w:comment w:id="0" w:author="Alice"><w:p><w:r><w:t>Check the renewal clause.</w:t></w:r></w:p></w:comment></w:comments>"#
    );
    let styles = format!(
        r#"<w:styles xmlns:w="{WORD_NS}"><w:style w:type="paragraph" w:styleId="Secret"><w:name w:val="Secret"/><w:rPr><w:vanish/></w:rPr></w:style></w:styles>"#
    );
    let rels = relationships(&[
        ("rId1", "styles", "styles.xml"),
        ("rId2", "footnotes", "footnotes.xml"),
        ("rId3", "comments", "comments.xml"),
    ]);

    docx_document(
        &document,
        &[
            ("word/_rels/document.xml.rels", &rels),
            ("word/footnotes.xml", &footnotes),
            ("word/comments.xml", &comments),
            ("word/styles.xml", &styles),
        ],
    )
}

/// An OpenDocument text with a footnote.
pub fn odt_with_footnote() -> Vec<u8> {
    let content = r#"<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>The liability cap applies.<text:note text:id="ftn1" text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>Except for gross negligence under section 4.</text:p></text:note-body></text:note></text:p></office:text></office:body></office:document-content>"#;
    let manifest = r#"<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>"#;

    zip(&[
        ("mimetype", "application/vnd.oasis.opendocument.text"),
        ("META-INF/manifest.xml", manifest),
        ("content.xml", content),
    ])
}

/// An RTF document with a footnote.
pub fn rtf_with_footnote() -> Vec<u8> {
    br"{\rtf1\ansi\deff0 The liability cap applies.{\footnote \pard\plain Except for gross negligence under section 4.} Done.\par}".to_vec()
}
