//! OCR tests: they need Tesseract's data for `eng` and `deu` (`TESSDATA_PREFIX`, or a system
//! directory) and skip, saying so, without it. The scans are `test/fixtures/scan-german*`
//! (`scripts/make-scan-fixtures.sh`); the known text is `scan-german.txt`.

use std::{path::PathBuf, time::Instant};

use super::super::{
    ContentFormat, ExtractFailure, ExtractOptions, extract_document_with, shape::ExtractResponse,
    test_fixtures::block_on,
};

fn fixture(name: &str) -> Vec<u8> {
    std::fs::read(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("test/fixtures")
            .join(name),
    )
    .unwrap_or_else(|error| panic!("{name}: {error}"))
}

/// Whether Tesseract's data for `eng` and `deu` is installed.
pub(super) fn installed() -> bool {
    let mut dirs: Vec<PathBuf> = std::env::var_os("TESSDATA_PREFIX")
        .map(PathBuf::from)
        .into_iter()
        .collect();

    dirs.extend(
        [
            "/usr/share/tesseract-ocr/5/tessdata",
            "/usr/share/tesseract-ocr/4.00/tessdata",
            "/usr/share/tessdata",
            "/usr/local/share/tessdata",
        ]
        .map(PathBuf::from),
    );

    let found = dirs.iter().any(|dir| {
        ["eng", "deu", "osd"]
            .iter()
            .all(|language| dir.join(format!("{language}.traineddata")).exists())
    });

    if !found {
        eprintln!("skipped: no tessdata with eng, deu and osd (set TESSDATA_PREFIX)");
    }

    found
}

fn options(cancel: Option<xberg::cancellation::CancellationToken>) -> ExtractOptions {
    ExtractOptions {
        cancel,
        limits: super::limits(20_000),
        ocr: true,
        allow_empty: true,
        whole: true,
        ..ExtractOptions::worker()
    }
}

fn ocr(
    body: Vec<u8>,
    mime: &str,
    format: ContentFormat,
) -> Result<ExtractResponse, ExtractFailure> {
    block_on(extract_document_with(
        body,
        mime.to_owned(),
        format,
        &options(None),
    ))
}

/// The text of a response: its content, or its pages joined.
fn text_of(response: &ExtractResponse) -> String {
    let pages = response
        .pages
        .iter()
        .flatten()
        .map(|page| page.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");

    format!("{}{pages}", response.content)
}

/// `1 - distance / length` over characters, whitespace collapsed.
fn accuracy(known: &str, read: &str) -> f64 {
    let collapse = |text: &str| {
        text.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .collect::<Vec<_>>()
    };
    let (a, b) = (collapse(known), collapse(read));
    let mut previous: Vec<usize> = (0..=b.len()).collect();

    for (i, x) in a.iter().enumerate() {
        let mut current = vec![i + 1];

        for (j, y) in b.iter().enumerate() {
            current.push(
                (previous[j + 1] + 1)
                    .min(current[j] + 1)
                    .min(previous[j] + usize::from(x != y)),
            );
        }

        previous = current;
    }

    1.0 - previous[b.len()] as f64 / a.len().max(1) as f64
}

fn known() -> String {
    String::from_utf8(fixture("scan-german.txt")).unwrap()
}

/// A one-page PDF: the JPEG as the page picture, then `stream` drawn over it, with the font objects `fonts`.
fn pdf_page(jpeg: Option<&[u8]>, stream: &str, fonts: &[&str]) -> Vec<u8> {
    let mut objects: Vec<Vec<u8>> = Vec::new();
    let font_refs: String = (0..fonts.len())
        .map(|i| format!("/F{} {} 0 R ", i + 1, 6 + i))
        .collect();
    let image_ref = if jpeg.is_some() {
        "/XObject << /Im 5 0 R >>"
    } else {
        ""
    };

    objects.push(b"<< /Type /Catalog /Pages 2 0 R >>".to_vec());
    objects.push(b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec());
    objects.push(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << {font_refs}>> {image_ref} >> /Contents 4 0 R >>").into_bytes());

    let content = format!(
        "{}{stream}",
        if jpeg.is_some() {
            "q 595 0 0 842 0 0 cm /Im Do Q\n"
        } else {
            ""
        }
    );

    objects.push(
        format!(
            "<< /Length {} >>\nstream\n{content}\nendstream",
            content.len()
        )
        .into_bytes(),
    );

    match jpeg {
        Some(jpeg) => {
            let mut image = format!("<< /Type /XObject /Subtype /Image /Width 1241 /Height 1754 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n", jpeg.len()).into_bytes();

            image.extend(jpeg);
            image.extend(b"\nendstream");
            objects.push(image);
        }
        None => objects.push(b"<< >>".to_vec()),
    }

    objects.extend(fonts.iter().map(|font| font.as_bytes().to_vec()));

    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();

    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n", index + 1).into_bytes());
        out.extend(object);
        out.extend(b"\nendobj\n");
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

const HELVETICA: &str =
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";

fn lines_of(text: &str, mode: u8, size: u32) -> String {
    let mut out = format!("BT /F1 {size} Tf {mode} Tr 14 TL 50 780 Td\n");

    for line in text.split(". ") {
        let escaped: String = line
            .chars()
            .map(|c| match c {
                '(' | ')' | '\\' => format!("\\{c}"),
                'ä' => "\\344".into(),
                'ö' => "\\366".into(),
                'ü' => "\\374".into(),
                'Ä' => "\\304".into(),
                'Ö' => "\\326".into(),
                'Ü' => "\\334".into(),
                'ß' => "\\337".into(),
                '§' => "\\247".into(),
                '–' => "-".into(),
                c => c.to_string(),
            })
            .collect();

        out.push_str(&format!("({escaped}.) Tj T*\n"));
    }

    out.push_str("ET");
    out
}

#[test]
fn a_german_scan_is_read_with_its_umlauts_and_sharp_s() {
    if !installed() {
        return;
    }

    for (name, mime, wanted) in [
        ("scan-german.png", "image/png", 0.99),
        ("scan-german-degraded.jpg", "image/jpeg", 0.97),
    ] {
        let response = ocr(fixture(name), mime, ContentFormat::Plain).unwrap();
        let text = text_of(&response);
        let got = accuracy(&known(), &text);

        assert!(got >= wanted, "{name}: {got:.4}\n{text}");

        for wanted in [
            "Gemäß § 12",
            "Größen und Maßen",
            "Düsseldorf",
            "Fußgängerzonen",
            "2.400",
        ] {
            assert!(text.contains(wanted), "{name}: {wanted}\n{text}");
        }

        // 216 DPI, whatever the scan's own density was.
        assert_eq!(
            response.metadata["image_preprocessing"]["target_dpi"], 216,
            "{name}"
        );
    }
}

#[test]
fn webp_and_a_two_frame_tiff_are_read_by_xberg_as_the_header_check_expects() {
    if !installed() {
        return;
    }

    let webp = ocr(
        fixture("scan-german.webp"),
        "image/webp",
        ContentFormat::Plain,
    )
    .unwrap();

    assert!(
        accuracy(&known(), &text_of(&webp)) >= 0.97,
        "{}",
        text_of(&webp)
    );

    // Two frames: each one is a page, in xberg's own page list and so in the outcomes.
    let tiff = ocr(
        fixture("scan-german-2frames.tiff"),
        "image/tiff",
        ContentFormat::Plain,
    )
    .unwrap();
    let outcomes = tiff.page_outcomes.as_ref().unwrap();

    assert_eq!(
        outcomes.succeeded + outcomes.empty + outcomes.degraded + outcomes.failed,
        2,
        "{outcomes:?}"
    );
    assert_eq!(
        text_of(&tiff).matches("Gemäß § 12").count(),
        2,
        "{}",
        text_of(&tiff)
    );
}

/// The declared type does not get a body past the checks: what the first bytes say it is decides.
#[test]
fn what_the_bytes_are_decides_and_text_is_still_text() {
    use super::super::ExtractFailure;

    let png = fixture("scan-german.png");

    // Declared as text, it is the PNG it is: read as one, and so bounded as one.
    assert!(
        text_of(&ocr(png.clone(), "text/plain", ContentFormat::Plain).unwrap())
            .contains("Gemäß § 12")
    );

    // A rare image format is refused whatever it is declared as.
    for mime in ["image/gif", "application/octet-stream"] {
        let Err(failure) = ocr(
            b"GIF89a\x01\0\x01\0\0\0\0;".to_vec(),
            mime,
            ContentFormat::Plain,
        ) else {
            panic!("a GIF was read as {mime}");
        };

        assert!(
            matches!(failure, ExtractFailure::Input(_)),
            "{mime}: {failure:?}"
        );
    }

    // And text that starts like one is read as text.
    let csv = ocr(
        b"BMW;Audi\n1;2\n".to_vec(),
        "text/csv",
        ContentFormat::Plain,
    )
    .unwrap();

    assert!(
        text_of(&csv).contains("BMW") && text_of(&csv).contains("Audi"),
        "{}",
        text_of(&csv)
    );
}

#[test]
fn a_scanned_pdf_gets_an_outcome_per_page_and_the_turned_page_is_straightened() {
    if !installed() || !model_installed() {
        return;
    }

    for format in [ContentFormat::Plain, ContentFormat::Markdown] {
        let response = ocr(fixture("scan-german.pdf"), "application/pdf", format).unwrap();
        let outcomes = response.page_outcomes.as_ref().unwrap();

        assert_eq!(
            (
                outcomes.succeeded,
                outcomes.empty,
                outcomes.degraded,
                outcomes.failed
            ),
            (2, 1, 0, 0),
            "{format:?}"
        );
        assert_eq!(
            outcomes
                .pages
                .iter()
                .map(|listed| (listed.page, serde_json::to_value(listed.outcome).unwrap()))
                .collect::<Vec<_>>(),
            [(2, serde_json::json!("empty"))],
            "{format:?}"
        );
        assert!(
            text_of(&response).contains("Gemäß § 12 Absatz 3"),
            "{format:?}"
        );
        // Page 3 is page 1 turned a quarter: the paragraph is read from both.
        assert_eq!(
            text_of(&response).matches("Gemäß § 12 Absatz 3").count(),
            2,
            "{format:?}"
        );
        // Nothing is doubtful, so no `ocr-confidence` warning.
        assert!(
            response
                .warnings
                .iter()
                .all(|warning| warning.source != "ocr-confidence")
        );
    }
}

#[test]
fn a_clean_scan_has_no_doubtful_words_and_no_warning() {
    if !installed() {
        return;
    }

    let response = ocr(
        fixture("scan-german.png"),
        "image/png",
        ContentFormat::Plain,
    )
    .unwrap();
    let outcomes = response.page_outcomes.as_ref().unwrap();

    assert_eq!(
        (outcomes.succeeded, outcomes.degraded, outcomes.failed),
        (1, 0, 0)
    );
    assert!(
        response
            .warnings
            .iter()
            .all(|warning| warning.source != "ocr-confidence")
    );
}

/// xberg's own triage, with the config the server gives it: a page is read only when its text
/// layer is missing or bad, and a good invisible layer is kept. In both formats, since Markdown
/// reads a PDF through another path.
#[test]
fn only_a_page_with_a_missing_or_bad_text_layer_is_ocred() {
    if !installed() {
        return;
    }

    let jpeg = fixture("scan-german-degraded.jpg");
    let text = known();
    let cid = "<< /Type /Font /Subtype /Type0 /BaseFont /Mystery /Encoding /Identity-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Mystery /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor << /Type /FontDescriptor /FontName /Mystery /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >> >>] >>";
    let glyphs: String = (0..40).map(|i| format!("{:04X}", 0x21 + i)).collect();
    // (name, the PDF, whether Tesseract should have read it)
    let cases: Vec<(&str, Vec<u8>, bool)> = vec![
        (
            "a good invisible text layer",
            pdf_page(Some(&jpeg), &lines_of(&text, 3, 9), &[HELVETICA]),
            false,
        ),
        (
            "vector text and no picture",
            pdf_page(None, &lines_of(&text, 0, 10), &[HELVETICA]),
            false,
        ),
        (
            "a picture and a page label only",
            pdf_page(
                Some(&jpeg),
                "BT /F1 9 Tf 0 Tr 250 20 Td (Seite 3 von 9) Tj ET",
                &[HELVETICA],
            ),
            true,
        ),
        (
            "glyphs no font maps to characters",
            pdf_page(
                Some(&jpeg),
                &format!(
                    "BT /F1 9 Tf 3 Tr 14 TL 50 780 Td\n{}ET",
                    (0..30)
                        .map(|_| format!("<{glyphs}> Tj T*\n"))
                        .collect::<String>()
                ),
                &[cid],
            ),
            true,
        ),
        (
            "a text layer of letters that are no language",
            pdf_page(
                Some(&jpeg),
                &lines_of(
                    &"xkqz wpvj zxcm qwrt plkj mnbv hgfd sazx cvbn yxqw. ".repeat(12),
                    3,
                    9,
                ),
                &[HELVETICA],
            ),
            true,
        ),
    ];

    for format in [ContentFormat::Plain, ContentFormat::Markdown] {
        for (name, pdf, read) in &cases {
            let started = Instant::now();
            let response = ocr(pdf.clone(), "application/pdf", format).unwrap();
            let outcomes = response.page_outcomes.as_ref().unwrap();

            assert_eq!(response.metadata["ocr_used"], *read, "{name} as {format:?}");
            assert_eq!(outcomes.succeeded, 1, "{name} as {format:?}: {outcomes:?}");
            assert!(
                text_of(&response).contains("Gemäß § 12 Absatz 3"),
                "{name} as {format:?}: {}",
                text_of(&response)
            );

            if !read {
                // Reused, not read again: the page costs milliseconds, not seconds.
                assert!(
                    started.elapsed() < std::time::Duration::from_secs(3),
                    "{name} as {format:?}: {:?}",
                    started.elapsed()
                );
            }
        }
    }
}

/// `pages` pages of the degraded scan, with no text layer.
fn scan_pdf(pages: usize) -> Vec<u8> {
    let one = pdf_page(Some(&fixture("scan-german-degraded.jpg")), "", &[HELVETICA]);

    // `pdf_page` writes one page; the pages are the same object count apart, so build the list by hand.
    if pages == 1 {
        return one;
    }

    let jpeg = fixture("scan-german-degraded.jpg");
    let mut objects: Vec<Vec<u8>> = vec![b"<< /Type /Catalog /Pages 2 0 R >>".to_vec()];
    let kids: String = (0..pages)
        .map(|index| format!("{} 0 R ", 4 + index))
        .collect();

    objects.push(format!("<< /Type /Pages /Kids [{kids}] /Count {pages} >>").into_bytes());

    let mut image = format!("<< /Type /XObject /Subtype /Image /Width 1241 /Height 1754 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length {} >>\nstream\n", jpeg.len()).into_bytes();

    image.extend(&jpeg);
    image.extend(b"\nendstream");
    objects.push(image);

    for index in 0..pages {
        objects.push(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im 3 0 R >> >> /Contents {} 0 R >>", 4 + pages + index).into_bytes());
    }

    for _ in 0..pages {
        let content = "q 595 0 0 842 0 0 cm /Im Do Q";

        objects.push(
            format!(
                "<< /Length {} >>\nstream\n{content}\nendstream",
                content.len()
            )
            .into_bytes(),
        );
    }

    let mut out = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();

    for (index, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend(format!("{} 0 obj\n", index + 1).into_bytes());
        out.extend(object);
        out.extend(b"\nendobj\n");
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

/// xberg's token is honoured between pages: a cancel 300 ms into a read of six pages returns after the page in
/// hand, not after six.
#[test]
fn a_cancel_is_seen_between_pages_of_one_slice() {
    if !installed() {
        return;
    }

    // One page, to know what a page costs here.
    let started = Instant::now();

    ocr(scan_pdf(1), "application/pdf", ContentFormat::Plain).unwrap();

    let page = started.elapsed();
    let cancel = xberg::cancellation::CancellationToken::new();
    let token = cancel.clone();

    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        token.cancel();
    });

    let started = Instant::now();
    let result = block_on(extract_document_with(
        scan_pdf(6),
        "application/pdf".to_owned(),
        ContentFormat::Plain,
        &options(Some(cancel)),
    ));
    let cancelled = started.elapsed();

    assert!(
        matches!(
            result,
            Err(ExtractFailure::Xberg(xberg::XbergError::Cancelled))
        ),
        "{:?}",
        result.map(|response| response.content)
    );
    // Six pages would take about six times `page`: this is the page in hand, with room for a slow machine.
    assert!(
        cancelled < page * 3,
        "cancelled after {cancelled:?}, a page takes {page:?}"
    );
}

#[test]
fn the_config_renders_at_216_dpi_and_reads_no_picture_of_a_document_as_a_page() {
    let config = super::super::config_with(ContentFormat::Plain, "application/pdf", &options(None));
    let images = config.images.as_ref().unwrap();

    assert_eq!(
        (
            images.target_dpi,
            images.extract_images,
            images.run_ocr_on_images,
            images.auto_adjust_dpi
        ),
        (216, false, false, false)
    );
    assert_eq!(config.ocr_embedded_images, Some(false));
    assert_eq!(config.ocr.as_ref().unwrap().language, ["eng", "deu"]);
    // Auto: the page triage is xberg's own; ScannedPages would read a good invisible layer again.
    assert_eq!(config.ocr_strategy, xberg::OcrStrategy::Auto);
    assert!(
        config
            .ocr
            .as_ref()
            .unwrap()
            .element_config
            .as_ref()
            .unwrap()
            .include_elements
    );
}

/// The scan turned by `degrees` (90, 180 or 270, clockwise), as a PNG.
fn turned_scan(degrees: u32) -> Vec<u8> {
    let page = image::load_from_memory(&fixture("scan-german.png")).unwrap();
    let page = match degrees {
        90 => page.rotate90(),
        180 => page.rotate180(),
        270 => page.rotate270(),
        _ => page,
    };
    let mut png = std::io::Cursor::new(Vec::new());

    page.write_to(&mut png, image::ImageFormat::Png).unwrap();
    png.into_inner()
}

/// The page-orientation model is baked into the image (`Dockerfile.ocr`); these tests need it in the
/// Hugging Face cache (`HF_HOME`). Without it they skip, and fail when `CI` is set.
pub(super) fn model_installed() -> bool {
    let found = super::orientation::check(|name| std::env::var(name).ok()).is_ok()
        && std::env::var("HF_HUB_OFFLINE").is_ok_and(|value| value == "1");

    if !found {
        assert!(
            std::env::var_os("CI").is_none(),
            "the orientation model is missing in CI (HF_HOME, HF_HUB_OFFLINE=1)"
        );
        eprintln!("skipped: no orientation model (set HF_HOME and HF_HUB_OFFLINE=1)");
    }

    found
}

/// xberg's classifier straightens a page turned a quarter, a half or three quarters, offline, and the
/// page reads like the upright one and is not `degraded`.
#[test]
fn a_turned_scan_is_straightened_and_read_like_the_upright_one() {
    if !installed() || !model_installed() {
        return;
    }

    let upright = text_of(&ocr(turned_scan(0), "image/png", ContentFormat::Plain).unwrap());

    assert!(accuracy(&known(), &upright) >= 0.99, "{upright}");

    for degrees in [90, 180, 270] {
        let response = ocr(turned_scan(degrees), "image/png", ContentFormat::Plain).unwrap();
        let text = text_of(&response);
        let got = accuracy(&known(), &text);
        let outcomes = response.page_outcomes.as_ref().unwrap();

        assert!(got >= 0.97, "{degrees} degrees: {got:.4}\n{text}");
        assert_eq!(
            (outcomes.succeeded, outcomes.degraded, outcomes.failed),
            (1, 0, 0),
            "{degrees} degrees"
        );
        assert!(
            text.contains("Gemäß § 12 Absatz 3"),
            "{degrees} degrees\n{text}"
        );
    }
}

/// A page that is already upright reads exactly as it does without rotation.
#[test]
fn an_upright_scan_reads_the_same_with_rotation_on() {
    if !installed() || !model_installed() {
        return;
    }

    let response = ocr(
        fixture("scan-german.png"),
        "image/png",
        ContentFormat::Plain,
    )
    .unwrap();

    assert!(accuracy(&known(), &text_of(&response)) >= 0.99);
    assert_eq!(response.metadata["additional"]["orientation_degrees"], 0);
}
