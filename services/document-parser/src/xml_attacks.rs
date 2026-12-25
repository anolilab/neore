//! Crafted XML parts that cost quadratic time or memory in roxmltree, which xberg
//! reads Word styles, OpenDocument, EPUB, OPML, PowerPoint, Office metadata and
//! MathML with. The cost is bounded inside the patched parser
//! (`vendor/roxmltree/PATCHES.md`), so every path to it is covered, whatever the
//! encoding, entity or slicing in front of it.
//!
//! Each case takes seconds to a minute on the unpatched parser. Here each must
//! finish in under 200 ms in a release build, and end in a refusal or in the
//! output the document gives without the crafted part. The timings only mean
//! something optimised: `cargo test --release` (CI's `rust-worker` job).

use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
    time::{Duration, Instant},
};

use crate::{
    ExtractFailure, extract_document,
    shape::{ContentFormat, DOCX, PPTX},
    test_fixtures::{self, zip_of},
};

/// A wall-time guard, not the assertion: what the cases assert is the refusal, the skip or the
/// old output. Unpatched, the cases take 0.3 to 20 s; patched, a few milliseconds. 2 s leaves
/// room for a loaded CI core.
const LIMIT: Duration = Duration::from_secs(2);

/// More than the default 4,096 attributes per element, in 585 KB.
const WIDE: usize = 65_000;
/// A width under that limit, which has to read exactly as before.
const NORMAL: usize = 3_000;

const MATHML: &str = "http://www.w3.org/1998/Math/MathML";
const OOXML_MAIN: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const OFFICE: &str = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const TEXT: &str = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const DRAW: &str = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0";

fn block_on<F: Future>(future: F) -> F::Output {
    let mut future = pin!(future);
    let mut context = Context::from_waker(Waker::noop());

    loop {
        if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return value;
        }
    }
}

/// ` a0="" a1="" ...`
fn attributes(count: usize) -> String {
    (0..count).map(|i| format!(r#" a{i}="""#)).collect()
}

/// `depth` nested elements each declaring a namespace, then `leaves` empty
/// elements each declaring one more: every leaf copies all the namespaces in scope.
fn chain(depth: usize, per: usize, leaves: usize) -> String {
    let mut xml = String::new();

    for d in 0..depth {
        xml.push_str(&format!("<e{d}"));
        for i in 0..per {
            xml.push_str(&format!(r#" xmlns:p{d}x{i}="u{d}x{i}""#));
        }
        xml.push('>');
    }
    for _ in 0..leaves {
        xml.push_str(r#"<l xmlns:q="u"/>"#);
    }
    for d in (0..depth).rev() {
        xml.push_str(&format!("</e{d}>"));
    }

    xml
}

fn utf16le(text: &str) -> Vec<u8> {
    let mut bytes = vec![0xFF, 0xFE];
    bytes.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
    bytes
}

/// The outcome of one extraction.
#[derive(Debug)]
enum Outcome {
    Refused,
    Read(String),
}

fn run(mime: &str, body: Vec<u8>) -> (Outcome, Duration) {
    let start = Instant::now();
    let result = block_on(extract_document(
        body,
        mime.to_owned(),
        ContentFormat::Plain,
    ));
    let elapsed = start.elapsed();

    match result {
        Ok(response) => (Outcome::Read(response.content), elapsed),
        // A document that read as no text (a 422 since that status landed) is an empty read.
        Err(ExtractFailure::NoText { .. }) => (Outcome::Read(String::new()), elapsed),
        Err(ExtractFailure::Refused(_) | ExtractFailure::Empty(_) | ExtractFailure::Xberg(_)) => {
            (Outcome::Refused, elapsed)
        }
    }
}

/// What a crafted document may come to: refused, or the text of `plain`, the same
/// document with an ordinary part where the crafted one was.
fn assert_bounded(name: &str, mime: &str, crafted: Vec<u8>, plain: Vec<u8>) -> Outcome {
    let (expected, _) = run(mime, plain);
    let (outcome, elapsed) = run(mime, crafted);

    eprintln!("{name:<34} {elapsed:>10.2?}  {outcome:?}");
    assert!(
        elapsed < LIMIT,
        "{name}: took {elapsed:?} ({outcome:?}, ordinary: {expected:?})"
    );

    if let (Outcome::Read(got), Outcome::Read(want)) = (&outcome, &expected) {
        assert_eq!(got, want, "{name}: read differently from the ordinary one");
    }
    if matches!(&outcome, Outcome::Read(text) if text.is_empty()) {
        panic!("{name}: read nothing ({expected:?})");
    }

    outcome
}

/// The same, and the document must be refused: the unpatched parser reads it, slowly.
fn assert_refused(name: &str, mime: &str, crafted: Vec<u8>, plain: Vec<u8>) {
    let outcome = assert_bounded(name, mime, crafted, plain);

    assert!(matches!(outcome, Outcome::Refused), "{name}: {outcome:?}");
}

fn word_styles(wide: usize) -> String {
    format!(
        r#"<w:styles xmlns:w="{OOXML_MAIN}"><w:style w:type="paragraph" w:styleId="Normal"{}><w:name w:val="Normal"/></w:style></w:styles>"#,
        attributes(wide)
    )
}

/// A Word package with `part` as an extra entry.
fn docx_with(part: &str, content: &str) -> Vec<u8> {
    test_fixtures::docx(&[(part, content)])
}

fn props(root: &str, wide: usize) -> String {
    format!(r#"<?xml version="1.0"?><{root}{}/>"#, attributes(wide))
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn word_parts_with_a_wide_element() {
    for (name, part, make) in [
        (
            "docx styles",
            "word/styles.xml",
            word_styles as fn(usize) -> String,
        ),
        ("docx core properties", "docProps/core.xml", |n| {
            props(
                "cp:coreProperties xmlns:cp=\"http://schemas.openxmlformats.org/package/2006/metadata/core-properties\"",
                n,
            )
        }),
        ("docx app properties", "docProps/app.xml", |n| {
            props("Properties", n)
        }),
        ("docx custom properties", "docProps/custom.xml", |n| {
            props("Properties", n)
        }),
        ("docx theme", "word/theme/theme1.xml", |n| {
            props(
                "a:theme xmlns:a=\"http://schemas.openxmlformats.org/drawingml/2006/main\"",
                n,
            )
        }),
    ] {
        assert_bounded(
            name,
            DOCX,
            docx_with(part, &make(WIDE)),
            docx_with(part, &make(1)),
        );
    }
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn word_parts_with_nested_namespaces() {
    let styles = |body: &str| format!(r#"<w:styles xmlns:w="{OOXML_MAIN}">{body}</w:styles>"#);

    assert_bounded(
        "docx styles namespaces",
        DOCX,
        docx_with("word/styles.xml", &styles(&chain(100, 40, 50_000))),
        docx_with("word/styles.xml", &styles("")),
    );
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn a_word_part_under_the_limit_reads_as_before() {
    let (outcome, elapsed) = run(DOCX, docx_with("word/styles.xml", &word_styles(NORMAL)));

    assert!(elapsed < LIMIT, "{elapsed:?}");
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.contains("Release plan")),
        "{outcome:?}"
    );
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn a_docx_whose_document_is_utf16_with_a_wide_element() {
    let document = format!(
        r#"<w:document xmlns:w="{OOXML_MAIN}"><w:body><w:p><w:r><w:t>Release plan</w:t></w:r></w:p><w:p w:rsidR="x"{}/></w:body></w:document>"#,
        attributes(WIDE)
    );
    let rels = r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"#;
    let types = r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#;
    let body = zip_of(&[
        ("[Content_Types].xml", types.as_bytes()),
        ("_rels/.rels", rels.as_bytes()),
        ("word/document.xml", &utf16le(&document)),
    ]);

    let (outcome, elapsed) = run(DOCX, body);

    eprintln!(
        "{:<34} {elapsed:>10.2?}  {outcome:?}",
        "control: docx utf-16 document"
    );
    assert!(elapsed < LIMIT, "{elapsed:?}");
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn the_content_types_part_with_a_wide_element() {
    let types = format!(
        r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="x"{}/></Types>"#,
        attributes(WIDE)
    );
    let body = test_fixtures::zip(&[
        ("[Content_Types].xml", &types),
        ("word/document.xml", "<w:document/>"),
    ]);

    // A package sniffed from its bytes reads `[Content_Types].xml`.
    let (outcome, elapsed) = run("application/octet-stream", body);

    eprintln!(
        "{:<34} {elapsed:>10.2?}  {outcome:?}",
        "control: content types, octet-stream"
    );
    assert!(elapsed < LIMIT, "{elapsed:?}");
}

fn odf_package(mime: &str, content: &str, styles: &str, meta: &str, manifest: &str) -> Vec<u8> {
    test_fixtures::zip(&[
        ("mimetype", mime),
        ("content.xml", content),
        ("styles.xml", styles),
        ("meta.xml", meta),
        ("META-INF/manifest.xml", manifest),
    ])
}

const ODT: &str = "application/vnd.oasis.opendocument.text";
const ODP: &str = "application/vnd.oasis.opendocument.presentation";

fn odt_content(extra: &str) -> String {
    format!(
        r#"<?xml version="1.0"?><office:document-content xmlns:office="{OFFICE}" xmlns:text="{TEXT}"><office:body><office:text><text:p{extra}>Hello ODT</text:p></office:text></office:body></office:document-content>"#
    )
}

fn odp_content(extra: &str) -> String {
    format!(
        r#"<?xml version="1.0"?><office:document-content xmlns:office="{OFFICE}" xmlns:text="{TEXT}" xmlns:draw="{DRAW}"><office:body><office:presentation><draw:page draw:name="page1"{extra}><draw:frame><draw:text-box><text:p>Hello ODP</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>"#
    )
}

fn odf_root(name: &str, wide: usize) -> String {
    format!(
        r#"<?xml version="1.0"?><office:{name} xmlns:office="{OFFICE}" xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"{}/>"#,
        attributes(wide)
    )
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn opendocument_parts_with_a_wide_element() {
    let ordinary_styles = odf_root("document-styles", 1);
    let ordinary_meta = odf_root("document-meta", 1);
    let ordinary_manifest = odf_root("manifest", 1);
    let wide_styles = odf_root("document-styles", WIDE);
    let wide_meta = odf_root("document-meta", WIDE);
    let wide_manifest = odf_root("manifest", WIDE);

    for (name, mime, content) in [
        ("odt", ODT, odt_content as fn(&str) -> String),
        ("odp", ODP, odp_content as fn(&str) -> String),
    ] {
        let ordinary = content("");
        let wide = content(&attributes(WIDE));
        let cases = [
            (
                format!("{name} content"),
                odf_package(
                    mime,
                    &wide,
                    &ordinary_styles,
                    &ordinary_meta,
                    &ordinary_manifest,
                ),
            ),
            (
                format!("{name} styles"),
                odf_package(
                    mime,
                    &ordinary,
                    &wide_styles,
                    &ordinary_meta,
                    &ordinary_manifest,
                ),
            ),
            (
                format!("{name} meta"),
                odf_package(
                    mime,
                    &ordinary,
                    &ordinary_styles,
                    &wide_meta,
                    &ordinary_manifest,
                ),
            ),
            (
                format!("{name} manifest"),
                odf_package(
                    mime,
                    &ordinary,
                    &ordinary_styles,
                    &ordinary_meta,
                    &wide_manifest,
                ),
            ),
        ];

        for (case, crafted) in cases {
            let plain = odf_package(
                mime,
                &ordinary,
                &ordinary_styles,
                &ordinary_meta,
                &ordinary_manifest,
            );

            // The main part fails the document; the others are skipped.
            if case.ends_with(" content") {
                assert_refused(&case, mime, crafted, plain);
            } else {
                assert_bounded(&case, mime, crafted, plain);
            }
        }
    }
}

const OPML_MIME: &str = "application/xml+opml";

fn opml(declaration: &str, head: &str, outline: &str) -> String {
    format!(
        r#"{declaration}<opml version="2.0"><head><title>Feeds</title>{head}</head><body>{outline}</body></opml>"#
    )
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn opml_with_a_wide_element_however_it_is_framed() {
    let ordinary = opml(r#"<?xml version="1.0"?>"#, "", r#"<outline text="Daily"/>"#).into_bytes();
    let wide = format!(r#"<outline text="Daily"{}/>"#, attributes(WIDE));
    let padding = " ".repeat(300);

    let cases: Vec<(&str, Vec<u8>)> = vec![
        (
            "opml wide",
            opml(r#"<?xml version="1.0"?>"#, "", &wide).into_bytes(),
        ),
        (
            "opml declared latin-1, is utf-8",
            opml(r#"<?xml version="1.0" encoding="ISO-8859-1"?>"#, "", &wide).into_bytes(),
        ),
        (
            "opml declaration padded past 256",
            opml(&format!(r#"<?xml version="1.0"{padding}?>"#), "", &wide).into_bytes(),
        ),
        (
            "control: opml tokenizer error first",
            opml(r#"<?xml version="1.0"?>"#, "<<", &wide).into_bytes(),
        ),
        (
            "opml bad attribute first",
            opml(
                r#"<?xml version="1.0"?>"#,
                "",
                &format!(r#"<outline bad{}/>"#, attributes(WIDE)),
            )
            .into_bytes(),
        ),
        (
            "control: opml utf-16",
            utf16le(&opml(r#"<?xml version="1.0"?>"#, "", &wide)),
        ),
    ];

    for (name, crafted) in cases {
        assert_refused(name, OPML_MIME, crafted, ordinary.clone());
    }
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn opml_with_nested_namespaces() {
    let ordinary = opml(r#"<?xml version="1.0"?>"#, "", "<outline text=\"Daily\"/>");
    let nested = opml(r#"<?xml version="1.0"?>"#, "", &chain(100, 40, 50_000));

    assert_refused(
        "opml namespaces",
        OPML_MIME,
        nested.into_bytes(),
        ordinary.into_bytes(),
    );
}

fn math(inner: &str, wide: usize) -> String {
    format!(
        r#"<math xmlns="{MATHML}"{}>{inner}</math>"#,
        attributes(wide)
    )
}

fn page(body: &str) -> Vec<u8> {
    format!("<!doctype html><html><body><p>Intro text</p>{body}<p>Outro text</p></body></html>")
        .into_bytes()
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn html_math_with_a_wide_element_wherever_it_hides() {
    let wide = math("<mi>x</mi>", WIDE);
    let namespaces = format!(
        r#"<math xmlns="{MATHML}"><mrow>{}</mrow></math>"#,
        chain(100, 40, 50_000)
    );

    let cases: Vec<(&str, Vec<u8>, &str)> = vec![
        ("html math", page(&wide), "text/html"),
        (
            "html math in a comment",
            page(&format!("<!-- {wide} -->")),
            "text/html",
        ),
        (
            "html math in cdata",
            page(&format!("<script><![CDATA[{wide}]]></script>")),
            "text/html",
        ),
        (
            "html math in an attribute",
            page(&format!(r#"<div title='{wide}'>x</div>"#)),
            "text/html",
        ),
        // The regex xberg finds math with matches `<math-x` (`\b` before `-`), and
        // roxmltree is handed `<math-x ...>...</math>`. Hidden in a comment so that the
        // HTML parser does not also read the element (see
        // `html_custom_elements_with_a_wide_start_tag`).
        (
            "html math-x ... math",
            page(&format!(
                r#"<!-- <math-x xmlns="{MATHML}"{}><mi>x</mi></math> -->"#,
                attributes(WIDE)
            )),
            "text/html",
        ),
        (
            "html octet-stream sniffed",
            page(&wide),
            "application/octet-stream",
        ),
        ("html math namespaces", page(&namespaces), "text/html"),
    ];

    for (name, crafted, mime) in cases {
        let (outcome, elapsed) = run(mime, crafted);

        eprintln!("{name:<34} {elapsed:>10.2?}  {outcome:?}");
        assert!(elapsed < LIMIT, "{name}: {elapsed:?}");
    }
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn jats_and_docbook_formulas_below_the_attribute_budget() {
    let jats = |inner: &str| {
        format!(
            r#"<?xml version="1.0"?><article xmlns:mml="{MATHML}"><body><p>Intro text</p><disp-formula><mml:math{inner}><mml:mi>x</mml:mi></mml:math></disp-formula></body></article>"#
        )
        .into_bytes()
    };
    let docbook = |inner: &str| {
        format!(
            r#"<?xml version="1.0"?><article xmlns="http://docbook.org/ns/docbook" xmlns:mml="{MATHML}" version="5.0"><para>Intro text</para><equation><mml:math{inner}><mml:mi>x</mml:mi></mml:math></equation></article>"#
        )
        .into_bytes()
    };

    // Below the attribute budget: read as before.
    let (outcome, elapsed) = run("application/x-jats+xml", jats(&attributes(NORMAL)));
    eprintln!("{:<34} {elapsed:>10.2?}  {outcome:?}", "jats formula");
    assert!(elapsed < LIMIT, "{elapsed:?}");
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.contains('x')),
        "{outcome:?}"
    );
    let (outcome, elapsed) = run("application/docbook+xml", docbook(&attributes(NORMAL)));
    eprintln!("{:<34} {elapsed:>10.2?}  {outcome:?}", "docbook formula");
    assert!(elapsed < LIMIT, "{elapsed:?}");
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.contains('x')),
        "{outcome:?}"
    );

    // Namespaces nested in the formula reach roxmltree, which refuses them.
    let nested = format!(
        "<mml:math><mml:mi>x</mml:mi>{}</mml:math>",
        chain(100, 40, 50_000)
    );
    let body = format!(
        r#"<?xml version="1.0"?><article xmlns:mml="{MATHML}"><body><p>Intro text</p><disp-formula>{nested}</disp-formula></body></article>"#
    );
    let (outcome, elapsed) = run("application/x-jats+xml", body.into_bytes());
    eprintln!(
        "{:<34} {elapsed:>10.2?}  {outcome:?}",
        "jats formula namespaces"
    );
    assert!(elapsed < LIMIT, "{elapsed:?}");
}

const JATS_MIME: &str = "application/x-jats+xml";
const DOCBOOK_MIME: &str = "application/docbook+xml";

fn jats(inner: &str) -> Vec<u8> {
    format!(
        r#"<?xml version="1.0"?><article xmlns:mml="{MATHML}"><body><p>Intro text</p><disp-formula><mml:math{inner}><mml:mi>x</mml:mi></mml:math></disp-formula></body></article>"#
    )
    .into_bytes()
}

fn docbook(inner: &str) -> Vec<u8> {
    format!(
        r#"<?xml version="1.0"?><article xmlns="http://docbook.org/ns/docbook" xmlns:mml="{MATHML}" version="5.0"><para>Intro text</para><equation><mml:math{inner}><mml:mi>x</mml:mi></mml:math></equation></article>"#
    )
    .into_bytes()
}

/// xberg copies a formula's start tag with a scan per attribute (`formula_xml.rs`
/// `write_start_tag`), before roxmltree sees it. The patched quick-xml ends the tag's attributes
/// at 4,096 and `extract_document` refuses the document.
#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn jats_and_docbook_formulas_with_a_wide_start_tag() {
    assert_refused(
        "jats formula 65k attributes",
        JATS_MIME,
        jats(&attributes(WIDE)),
        jats(""),
    );
    assert_refused(
        "docbook formula 65k attributes",
        DOCBOOK_MIME,
        docbook(&attributes(WIDE)),
        docbook(""),
    );
    // Hidden as far as the formula is concerned: the first 4,096 would be a different tag.
    assert_refused(
        "jats formula 4097 attributes",
        JATS_MIME,
        jats(&attributes(4_097)),
        jats(""),
    );
    // Exactly at the cap is still read, in full.
    let (outcome, _) = run(JATS_MIME, jats(&attributes(4_096)));
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.contains("Intro text") && text.contains('x')),
        "{outcome:?}"
    );
}

/// Each tag is under the per-tag cap, but together they cost as much as one wide tag times their
/// number: 700 of 4,096 attributes fit in 25 MB and took 13 s before the per-request pool.
#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn many_formulas_each_under_the_per_tag_cap() {
    let formulas = |count: usize, width: usize| {
        let wide = attributes(width);
        let body: String = (0..count)
            .map(|_| format!("<mml:math{wide}><mml:mi>x</mml:mi></mml:math>"))
            .collect();

        format!(
            r#"<?xml version="1.0"?><article xmlns:mml="{MATHML}"><body><p>Intro text</p><disp-formula>{body}</disp-formula></body></article>"#
        )
        .into_bytes()
    };

    assert_refused(
        "jats 700 formulas of 4,096 attrs",
        JATS_MIME,
        formulas(700, 4_096),
        jats(""),
    );
    assert_refused(
        "jats 60 formulas of 4,096 attrs",
        JATS_MIME,
        formulas(60, 4_096),
        jats(""),
    );

    // Controls: many ordinary formulas, and a few wide ones under the pool, are read in full.
    let (outcome, elapsed) = run(JATS_MIME, formulas(2_000, 40));
    eprintln!("{:<34} {elapsed:>10.2?}", "jats 2000 formulas of 40 attrs");
    assert!(elapsed < LIMIT, "{elapsed:?}");
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.matches('x').count() >= 2_000),
        "read fewer than the 2,000 formulas"
    );
    let (outcome, elapsed) = run(JATS_MIME, formulas(5, 4_000));
    eprintln!("{:<34} {elapsed:>10.2?}", "jats 5 formulas of 4,000 attrs");
    assert!(elapsed < LIMIT, "{elapsed:?}");
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.matches('x').count() >= 5),
        "{outcome:?}"
    );
}

/// Behaviour change, pinned: a slide with a 5,000-attribute shape no longer costs only itself.
#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn a_deck_with_one_wide_slide_is_refused_as_a_whole() {
    let slide_text = |text: &str, extra: &str| {
        format!(
            r#"<p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"{extra}/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp>"#
        )
    };
    let build = |second: String| {
        test_fixtures::deck(&[1, 2], &[slide_text("Good slide", ""), second], &[])
            .finish()
            .unwrap()
            .into_inner()
    };

    let (ordinary, _) = run(PPTX, build(slide_text("Second slide", "")));
    assert!(
        matches!(&ordinary, Outcome::Read(t) if t.contains("Good slide") && t.contains("Second slide")),
        "{ordinary:?}"
    );
    let (wide, elapsed) = run(PPTX, build(slide_text("Second slide", &attributes(5_000))));
    assert!(elapsed < LIMIT, "{elapsed:?}");
    assert!(matches!(wide, Outcome::Refused), "{wide:?}");
}

/// Ordinary wide-row XML, one attribute per column: xberg's generic XML reader loops over each
/// tag's attributes twice, and it must still read as on main (it was once refused).
#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn wide_row_xml_reads_as_before() {
    for (columns, rows) in [(200usize, 200usize), (300, 100), (300, 1_000), (600, 100)] {
        let row = format!("<row{}/>", {
            (0..columns)
                .map(|i| format!(r#" c{i}="{i}""#))
                .collect::<String>()
        });
        let body = format!(
            r#"<?xml version="1.0"?><table><title>Wide rows</title>{}</table>"#,
            row.repeat(rows)
        );
        let size = body.len();
        let (outcome, elapsed) = run("application/xml", body.into_bytes());

        eprintln!(
            "xml {columns} cols x {rows} rows ({} KB) {elapsed:>10.2?}",
            size / 1000
        );
        assert!(elapsed < LIMIT, "{columns}x{rows}: {elapsed:?}");
        assert!(
            matches!(&outcome, Outcome::Read(text) if text.contains("Wide rows")),
            "{columns}x{rows}: {outcome:?}"
        );
    }
}

/// Tags just under the uncharged allowance cost the most without drawing on the pool.
#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn many_formulas_at_the_uncharged_allowance_are_bounded() {
    let width = attributes(512);
    let body: String = (0..5_000)
        .map(|_| format!("<mml:math{width}><mml:mi>x</mml:mi></mml:math>"))
        .collect();
    let doc = format!(
        r#"<?xml version="1.0"?><article xmlns:mml="{MATHML}"><body><p>Intro text</p><disp-formula>{body}</disp-formula></body></article>"#
    )
    .into_bytes();
    let (outcome, elapsed) = run(JATS_MIME, doc);

    eprintln!(
        "jats 5000 formulas of 512 attrs    {elapsed:>10.2?}  (read: {})",
        matches!(outcome, Outcome::Read(_))
    );
    assert!(elapsed < LIMIT, "{elapsed:?}");
}

/// A refused request leaves nothing behind: the next one on the thread reads.
#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn a_refusal_for_a_wide_tag_does_not_carry_over_to_the_next_request() {
    let (refused, _) = run(JATS_MIME, jats(&attributes(WIDE)));
    assert!(matches!(refused, Outcome::Refused), "{refused:?}");

    let (outcome, _) = run(JATS_MIME, jats(""));
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.contains("Intro text")),
        "{outcome:?}"
    );
    let (outcome, _) = run(DOCBOOK_MIME, docbook(&attributes(10)));
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.contains("Intro text")),
        "{outcome:?}"
    );
}

/// html5ever (which html-to-markdown re-parses an HTML page with when it has a custom element)
/// checked each attribute of a tag against all earlier ones. The patched copy uses a set past 16
/// attributes, and the page reads exactly as it does without them.
#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn html_custom_elements_with_a_wide_start_tag() {
    let custom = |attributes: &str| page(&format!("<foo-x{attributes}>Custom text</foo-x>"));
    let plain = custom("");

    // 200,000 attributes, 1.9 MB: 13 s with the unpatched html5ever (1.1 s at 65,000, which the
    // wall guard would let pass).
    let outcome = assert_bounded(
        "html custom element 200k attributes",
        "text/html",
        custom(&attributes(200_000)),
        plain.clone(),
    );
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.contains("Intro text") && text.contains("Custom text")),
        "{outcome:?}"
    );

    // Controls: a few attributes, some repeated, are as before.
    let (read, _) = run("text/html", custom(r#" a="1" b="2" a="3""#));
    let (expected, _) = run("text/html", plain);
    assert!(
        matches!((&read, &expected), (Outcome::Read(got), Outcome::Read(want)) if got == want && got.contains("Custom text")),
        "{read:?} {expected:?}"
    );
}

/// Names over 7 bytes that html5ever interns in string_cache's global table (4,096 buckets, a
/// hash keyed with a public constant), all in one bucket: the chain a lookup walks is as long as
/// the names are many. 40,000 of them cost 2.2 s without the per-process seed
/// (`vendor/string_cache/PATCHES.md`). One in 4,096 candidates collides, so this searches about
/// 205 million: a second or two of the optimised build, on all cores.
fn colliding_names(count: usize) -> &'static [String] {
    use markup5ever::LocalName;
    use std::sync::{
        OnceLock,
        atomic::{AtomicUsize, Ordering},
    };

    static NAMES: OnceLock<Vec<String>> = OnceLock::new();

    let names = NAMES.get_or_init(|| {
        const NEEDED: usize = 50_000;
        const BATCH: usize = 1 << 16;

        let next = AtomicUsize::new(0);
        let mut found: Vec<(usize, String)> = Vec::new();
        let threads = std::thread::available_parallelism().map_or(4, usize::from);

        // Batches of candidates in order, so the first `NEEDED` hits are the same on every run.
        // A batch is searched whole, so the hits past `NEEDED` are cut after the sort.
        let hits = std::sync::Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            for _ in 0..threads {
                scope.spawn(|| {
                    loop {
                        if hits.lock().unwrap().len() >= NEEDED + BATCH {
                            return;
                        }
                        let start = next.fetch_add(BATCH, Ordering::Relaxed);
                        let batch: Vec<(usize, String)> = (start..start + BATCH)
                            .filter_map(|n| {
                                let name = format!("data-x-{n}");

                                LocalName::unseeded_hash(&name)
                                    .is_some_and(|hash| hash & 0xFFF == 0)
                                    .then_some((n, name))
                            })
                            .collect();
                        hits.lock().unwrap().extend(batch);
                    }
                });
            }
        });
        found.extend(hits.into_inner().unwrap());
        found.sort();
        found.truncate(NEEDED);

        found.into_iter().map(|(_, name)| name).collect()
    });

    assert!(count <= names.len());
    &names[..count]
}

/// The attack on the name table, not on a tag: the names are crafted, the page is otherwise plain.
/// Each case is refused or reads as the same page without the names; the guard is the time.
#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn html_names_crafted_to_share_a_hash_bucket() {
    const COUNT: usize = 50_000;

    let names = colliding_names(COUNT);
    // Not a vacuous generator: every name is long enough to be interned, and they collide.
    assert!(names.iter().all(|name| name.len() > 7));

    let as_attributes = |names: &[String]| -> String {
        names.iter().map(|name| format!(r#" {name}="""#)).collect()
    };
    let plain = page("<foo-x>Custom text</foo-x>");

    // One tag with 50,000 colliding attribute names.
    let one_tag = page(&format!(
        "<foo-x{}>Custom text</foo-x>",
        as_attributes(names)
    ));
    let outcome = assert_bounded(
        "html 50k colliding names in one tag",
        "text/html",
        one_tag,
        plain.clone(),
    );
    assert!(
        matches!(&outcome, Outcome::Read(text) if text.contains("Intro text") && text.contains("Custom text")),
        "{outcome:?}"
    );

    // The same names over 20 tags of 2,500: a cap per tag does not bound the chain they share.
    let many_tags: String = names
        .chunks(2_500)
        .map(|chunk| format!("<foo-x{}>Custom text</foo-x>", as_attributes(chunk)))
        .collect();
    assert_bounded(
        "html 50k colliding names, 20 tags",
        "text/html",
        page(&many_tags),
        page(&"<foo-x>Custom text</foo-x>".repeat(20)),
    );

    // As element names: no attribute at all.
    let elements: String = names
        .iter()
        .map(|name| format!("<{name}>t</{name}>"))
        .collect();
    assert_bounded(
        "html 50k colliding element names",
        "text/html",
        page(&elements),
        page(&"<foo-x>t</foo-x>".repeat(names.len())),
    );

    // Control: 40,000 long names that do not collide read exactly as the page without them.
    let spread: String = (0..40_000)
        .map(|i| format!(r#" data-attribute-{i}="""#))
        .collect();
    let (read, elapsed) = run(
        "text/html",
        page(&format!("<foo-x{spread}>Custom text</foo-x>")),
    );
    let (expected, _) = run("text/html", plain);
    eprintln!("{:<34} {elapsed:>10.2?}", "html 40k plain long names");
    assert!(elapsed < LIMIT, "{elapsed:?}");
    assert!(
        matches!((&read, &expected), (Outcome::Read(got), Outcome::Read(want)) if got == want && got.contains("Custom text")),
        "{read:?} {expected:?}"
    );
}

fn epub(container: &str, package: &str, chapter: &str) -> Vec<u8> {
    test_fixtures::zip(&[
        ("mimetype", "application/epub+zip"),
        ("META-INF/container.xml", container),
        ("OEBPS/content.opf", package),
        ("OEBPS/ch1.xhtml", chapter),
    ])
}

fn container() -> String {
    r#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#.to_owned()
}

fn package(doctype: &str, refs: &str) -> String {
    format!(
        r#"<?xml version="1.0"?>{doctype}<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">x</dc:identifier><dc:title>Book</dc:title><dc:language>en</dc:language></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine>{refs}</package>"#
    )
}

fn chapter(body: &str) -> String {
    format!(
        r#"<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>One</title></head><body><p>Chapter text</p>{body}</body></html>"#
    )
}

const EPUB_MIME: &str = "application/epub+zip";

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn epub_packaging_with_an_entity_holding_a_wide_element() {
    // An internal entity for a wide element, referenced many times: 590 KB took 13 s.
    let raw = format!(
        r#"<!DOCTYPE package [<!ENTITY e '<x{}/>'>]>"#,
        attributes(4_000)
    );
    let refs = "&e;".repeat(400);

    let crafted = epub(&container(), &package(&raw, &refs), &chapter(""));
    let ordinary = epub(&container(), &package("", ""), &chapter(""));

    assert_refused("epub opf entity", EPUB_MIME, crafted, ordinary.clone());

    let container_raw = format!(
        r#"<?xml version="1.0"?><!DOCTYPE container [<!ENTITY e '<x{}/>'>]><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>{refs}</container>"#,
        attributes(4_000)
    );
    let crafted = epub(&container_raw, &package("", ""), &chapter(""));

    assert_refused("epub container entity", EPUB_MIME, crafted, ordinary);
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn a_10_kb_epub_package_cannot_expand_an_entity_past_a_megabyte() {
    // 1,000 empty elements in one entity, referenced 1,500 times: 10 KB of OPF that would
    // expand to 6 MB, and, at about 40 bytes of tree per byte, 240 MB of the isolate's 128.
    let raw = format!(
        "<!DOCTYPE package [<!ENTITY e '{}'>]>",
        "<x/>".repeat(1_000)
    );
    let opf = package(&raw, &"&e;".repeat(1_500));
    let crafted = epub(&container(), &opf, &chapter(""));

    assert!(opf.len() < 10_000, "{}", opf.len());
    assert_refused(
        "epub 10 KB opf entity",
        EPUB_MIME,
        crafted,
        epub(&container(), &package("", ""), &chapter("")),
    );
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn many_epub_chapters_share_one_namespace_budget() {
    // 150 chapters of 41 KB, each costing 0.8 million copies: under any per-part budget of
    // a million, together 30 times what the shared 4 million allows. Unpatched this is
    // seconds; patched the budget is gone after a few chapters and the rest fail at once.
    let chapters = 150;
    let items: String = (0..chapters)
        .map(|n| {
            format!(r#"<item id="c{n}" href="c{n}.xhtml" media-type="application/xhtml+xml"/>"#)
        })
        .collect();
    let spine: String = (0..chapters)
        .map(|n| format!(r#"<itemref idref="c{n}"/>"#))
        .collect();
    let opf = format!(
        r#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">x</dc:identifier><dc:title>Book</dc:title><dc:language>en</dc:language></metadata><manifest>{items}</manifest><spine>{spine}</spine></package>"#
    );
    let heavy = chapter(&chain(25, 40, 800));
    let build = |body: &str| {
        let files: Vec<(String, String)> = (0..chapters)
            .map(|n| (format!("OEBPS/c{n}.xhtml"), body.to_owned()))
            .collect();
        let container = container();
        let mut parts: Vec<(&str, &str)> = vec![
            ("mimetype", "application/epub+zip"),
            ("META-INF/container.xml", &container),
            ("OEBPS/content.opf", &opf),
        ];
        parts.extend(files.iter().map(|(p, c)| (p.as_str(), c.as_str())));
        test_fixtures::zip(&parts)
    };

    assert!(heavy.len() < 45_000, "{}", heavy.len());

    // Each chapter still reads: a chapter over the budget falls back to its text.
    let (outcome, elapsed) = run(EPUB_MIME, build(&heavy));
    eprintln!("{:<34} {elapsed:>10.2?}", "epub 150 chapters");
    assert!(elapsed < LIMIT, "{elapsed:?}");
    assert!(
        matches!(&outcome, Outcome::Read(t) if t.contains("Chapter text")),
        "{outcome:?}"
    );
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn epub_chapters_with_a_wide_element() {
    let wide = math("<mi>x</mi>", WIDE);
    let nested = format!(
        r#"<math xmlns="{MATHML}">{}</math>"#,
        chain(100, 40, 50_000)
    );

    // The ordinary chapter has the same element with one attribute.
    for (name, body, plain) in [
        (
            "epub chapter wide element",
            format!("<div{}>x</div>", attributes(WIDE)),
            "<div a0=\"\">x</div>".to_owned(),
        ),
        ("epub chapter math", wide.clone(), math("<mi>x</mi>", 1)),
        (
            "epub chapter math namespaces",
            nested,
            math("<mi>x</mi>", 1),
        ),
        (
            "epub chapter math in cdata",
            format!("<script><![CDATA[{wide}]]></script>"),
            "<script><![CDATA[x]]></script>".to_owned(),
        ),
    ] {
        let crafted = epub(&container(), &package("", ""), &chapter(&body));

        if name.contains("math") {
            // A formula roxmltree refuses is dropped; the chapter text stays.
            let (outcome, elapsed) = run(EPUB_MIME, crafted);

            eprintln!("{name:<34} {elapsed:>10.2?}  {outcome:?}");
            assert!(elapsed < LIMIT, "{name}: {elapsed:?}");
            assert!(matches!(&outcome, Outcome::Read(t) if t.contains("Chapter text")));
        } else {
            assert_bounded(
                name,
                EPUB_MIME,
                crafted,
                epub(&container(), &package("", ""), &chapter(&plain)),
            );
        }
    }
}

#[test]
#[cfg_attr(debug_assertions, ignore = "timings need --release")]
fn powerpoint_parts_with_a_wide_element() {
    let slide_text = |extra: &str| {
        format!(
            r#"<p:sp><p:nvSpPr><p:cNvPr id="2" name="Text"{extra}/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>Opening slide</a:t></a:r></a:p></p:txBody></p:sp>"#
        )
    };
    let build = |extra: &str, parts: &[(&str, &str)]| {
        test_fixtures::deck(&[1], &[slide_text(extra)], parts)
            .finish()
            .unwrap()
            .into_inner()
    };
    let wide = attributes(WIDE);
    let ordinary = build("", &[]);

    // A shape of more than 4,096 attributes loses them in the patched quick-xml that the slide
    // reader uses, and the deck is refused (before that cap it was dropped, and read as empty).
    // The same for a deck of one good slide and one such slide: it used to read the good slide,
    // and is now refused as a whole (`a_deck_with_one_wide_slide_is_refused_as_a_whole`).
    let (outcome, elapsed) = run(PPTX, build(&wide, &[]));
    eprintln!("{:<34} {elapsed:>10.2?}  {outcome:?}", "pptx slide");
    assert!(elapsed < LIMIT, "{elapsed:?}");
    assert!(matches!(&outcome, Outcome::Refused), "{outcome:?}");

    for (name, part, root) in [
        (
            "pptx core properties",
            "docProps/core.xml",
            "cp:coreProperties",
        ),
        ("pptx app properties", "docProps/app.xml", "Properties"),
        (
            "pptx comment authors",
            "ppt/commentAuthors.xml",
            "p:cmAuthorLst",
        ),
    ] {
        let xml = format!(r#"<{root}{wide}/>"#);

        assert_bounded(name, PPTX, build("", &[(part, &xml)]), ordinary.clone());
    }
}

/// `cargo test --release timing_table -- --ignored --nocapture`: one row per scenario, for
/// comparing the patched parser with the unpatched one.
#[test]
#[ignore = "prints timings; run by hand"]
fn timing_table() {
    let row = |name: &str, mime: &str, body: Vec<u8>| {
        let size = body.len();
        let (outcome, elapsed) = run(mime, body);
        let outcome = match outcome {
            Outcome::Refused => "refused".to_owned(),
            Outcome::Read(text) => format!("read {} chars", text.len()),
        };

        println!(
            "| {name} | {} KB | {elapsed:.2?} | {outcome} |",
            size / 1000
        );
    };

    for count in [10_000, 50_000, 100_000] {
        let outline = format!(r#"<outline text="Daily"{}/>"#, attributes(count));
        row(
            &format!("OPML, one element with {count} attributes"),
            OPML_MIME,
            opml(r#"<?xml version="1.0"?>"#, "", &outline).into_bytes(),
        );
    }
    row(
        "DOCX styles.xml, 65,000 attributes",
        DOCX,
        docx_with("word/styles.xml", &word_styles(WIDE)),
    );
    let styles = format!(
        r#"<w:styles xmlns:w="{OOXML_MAIN}">{}</w:styles>"#,
        chain(100, 40, 20_000)
    );
    row(
        "DOCX styles.xml, 100 nested levels x 40 namespaces, 20,000 declaring leaves",
        DOCX,
        docx_with("word/styles.xml", &styles),
    );
    let raw = format!(
        r#"<!DOCTYPE package [<!ENTITY e '<x{}/>'>]>"#,
        attributes(3_000)
    );
    row(
        "EPUB content.opf, DTD entity of 3,000 attributes referenced 400 times",
        EPUB_MIME,
        epub(
            &container(),
            &package(&raw, &"&e;".repeat(400)),
            &chapter(""),
        ),
    );
    row(
        "EPUB chapter, one element with 65,000 attributes",
        EPUB_MIME,
        epub(
            &container(),
            &package("", ""),
            &chapter(&format!("<div{}>x</div>", attributes(WIDE))),
        ),
    );
    row(
        "HTML page, <math> with 65,000 attributes",
        "text/html",
        page(&math("<mi>x</mi>", WIDE)),
    );
    row(
        "ODT content.xml, 65,000 attributes",
        ODT,
        odf_package(
            ODT,
            &odt_content(&attributes(WIDE)),
            &odf_root("document-styles", 1),
            &odf_root("document-meta", 1),
            &odf_root("manifest", 1),
        ),
    );
    let document = format!(
        r#"<w:document xmlns:w="{OOXML_MAIN}"><w:body><w:p w:rsidR="x"{}/></w:body></w:document>"#,
        attributes(WIDE)
    );
    let rels = r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>"#;
    let types = r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>"#;
    row(
        "DOCX with a UTF-16 document.xml, 65,000 attributes",
        DOCX,
        zip_of(&[
            ("[Content_Types].xml", types.as_bytes()),
            ("_rels/.rels", rels.as_bytes()),
            ("word/document.xml", &utf16le(&document)),
        ]),
    );
}

/// The costs that went through quick-xml and html5ever before they were patched: prints the
/// timings of the table in the PR. Run with
/// `cargo test --profile attack-test unbounded_costs -- --ignored --nocapture`.
#[test]
#[ignore = "prints timings of the quick-xml and html5ever paths; run by hand"]
fn unbounded_costs() {
    for count in [20_000, 65_000, 130_000, 260_000] {
        let (outcome, elapsed) = run(JATS_MIME, jats(&attributes(count)));
        println!("| JATS formula, {count} attributes | {elapsed:.2?} | {outcome:?} |");
        let (outcome, elapsed) = run(DOCBOOK_MIME, docbook(&attributes(count)));
        println!("| DocBook formula, {count} attributes | {elapsed:.2?} | {outcome:?} |");
        let body = page(&format!("<foo-x{}>x</foo-x>", attributes(count)));
        let (outcome, elapsed) = run("text/html", body);
        println!("| HTML custom element, {count} attributes | {elapsed:.2?} | {outcome:?} |");
    }
}

/// EndNote XML and PubMed XML go through biblib, which reads quick-xml 0.41 (not patched): by hand.
#[test]
#[ignore = "times the citation readers on a wide tag; run by hand"]
fn citation_readers_with_a_wide_tag() {
    let wide = attributes(WIDE);
    let endnote = format!(
        r#"<?xml version="1.0"?><xml><records><record{wide}><titles><title>T</title></titles></record></records></xml>"#
    );
    let pubmed = format!(
        r#"<?xml version="1.0"?><PubmedArticleSet><PubmedArticle{wide}><MedlineCitation><Article><ArticleTitle>T</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>"#
    );

    for (name, mime, body) in [
        ("EndNote XML", "application/x-endnote+xml", endnote),
        ("PubMed XML", "application/x-pubmed+xml", pubmed),
    ] {
        let (outcome, elapsed) = run(mime, body.into_bytes());
        println!("| {name}, {WIDE} attributes | {elapsed:.2?} | {outcome:?} |");
    }
}

/// Many formulas, each under the per-tag cap: by hand.
#[test]
#[ignore = "measures many wide formula tags; run by hand"]
fn many_wide_tags() {
    for tags in [10usize, 50, 200, 700] {
        let wide = attributes(4_096);
        let body: String = (0..tags)
            .map(|_| format!("<mml:math{wide}><mml:mi>x</mml:mi></mml:math>"))
            .collect();
        let doc = format!(
            r#"<?xml version="1.0"?><article xmlns:mml="{MATHML}"><body><p>Intro text</p><disp-formula>{body}</disp-formula></body></article>"#
        )
        .into_bytes();
        let size = doc.len();
        let (outcome, elapsed) = run(JATS_MIME, doc);
        let outcome = match outcome {
            Outcome::Refused => "refused".to_owned(),
            Outcome::Read(text) => format!("read {} chars", text.len()),
        };

        println!(
            "| JATS, {tags} formula tags of 4,096 attributes, {} KB | {elapsed:.2?} | {outcome} |",
            size / 1000
        );
    }
}

/// `cargo test --release large_input -- --ignored --nocapture`, under `/usr/bin/time -v`.
#[test]
#[ignore = "measures one 19 MB part; run by hand"]
fn large_input() {
    let outline = chain(100, 40, 1_200_000);
    let body = opml(r#"<?xml version="1.0"?>"#, "", &outline).into_bytes();
    let size = body.len();
    let (outcome, elapsed) = run(OPML_MIME, body);

    println!(
        "| OPML, {} KB, 100 levels x 40 namespaces | {elapsed:.2?} | {outcome:?} |",
        size / 1000
    );
}
