//! Email, ODP and image tests that go through `extract_document` on the native build.

use std::io::Write;

use super::super::{
    ContentFormat, ExtractFailure, ExtractOptions, extract_document_with, shape::ExtractResponse,
    test_fixtures::block_on,
};

fn read(
    body: Vec<u8>,
    mime: &str,
    format: ContentFormat,
) -> Result<ExtractResponse, ExtractFailure> {
    let options = ExtractOptions {
        limits: super::limits(20_000),
        whole: true,
        ..ExtractOptions::worker()
    };

    block_on(extract_document_with(
        body,
        mime.to_owned(),
        format,
        &options,
    ))
}

fn b64(bytes: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();

    for (n, chunk) in bytes.chunks(3).enumerate() {
        let v = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));

        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[((v >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }

        if n % 19 == 18 {
            out.push_str("\r\n");
        }
    }

    out
}

fn eml(html: bool, attachment: Option<(&str, &[u8])>) -> Vec<u8> {
    let head = "From: Anna Müller <anna@example.com>\r\nTo: bob@example.com, Carla <carla@example.com>\r\nCc: dan@example.com\r\nBcc: secret@example.com\r\nDate: Tue, 15 Dec 2026 10:30:00 +0100\r\nSubject: Quarterly plan\r\nMessage-ID: <abc123@example.com>\r\nMIME-Version: 1.0\r\n";
    let body_part = if html {
        "Content-Type: text/html; charset=utf-8\r\n\r\n<html><body><p>Hello <b>Bob</b>,</p><p>The Lighthouse budget is approved.</p></body></html>\r\n"
    } else {
        "Content-Type: text/plain; charset=utf-8\r\n\r\nHello Bob,\r\n\r\nThe Lighthouse budget is approved.\r\n"
    };

    match attachment {
        None => format!("{head}{body_part}").into_bytes(),
        Some((name, data)) => format!(
            "{head}Content-Type: multipart/mixed; boundary=\"XX\"\r\n\r\n--XX\r\n{body_part}--XX\r\nContent-Type: application/octet-stream; name=\"{name}\"\r\nContent-Disposition: attachment; filename=\"{name}\"\r\nContent-Transfer-Encoding: base64\r\n\r\n{}\r\n--XX--\r\n",
            b64(data)
        )
        .into_bytes(),
    }
}

/// A `.msg` as Outlook stores it: one stream per property, UTF-16 for text.
fn msg(attachment: Option<(&str, &[u8])>) -> Vec<u8> {
    let mut comp = cfb::CompoundFile::create(std::io::Cursor::new(Vec::new())).unwrap();
    let utf16 = |text: &str| {
        text.encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<u8>>()
    };
    let mut put = |path: &str, data: &[u8]| {
        comp.create_stream(path).unwrap().write_all(data).unwrap();
    };

    put("/__substg1.0_0037001F", &utf16("Quarterly plan"));
    put("/__substg1.0_0C1A001F", &utf16("Anna Müller"));
    put("/__substg1.0_0C1F001F", &utf16("anna@example.com"));
    put(
        "/__substg1.0_1000001F",
        &utf16("Hello Bob,\r\n\r\nThe Lighthouse budget is approved."),
    );

    comp.create_storage("/__recip_version1.0_#00000000")
        .unwrap();
    let mut put = |path: &str, data: &[u8]| {
        comp.create_stream(path).unwrap().write_all(data).unwrap();
    };

    put(
        "/__recip_version1.0_#00000000/__substg1.0_3001001F",
        &utf16("Bob"),
    );
    put(
        "/__recip_version1.0_#00000000/__substg1.0_39FE001F",
        &utf16("bob@example.com"),
    );

    if let Some((name, data)) = attachment {
        comp.create_storage("/__attach_version1.0_#00000000")
            .unwrap();
        let mut put = |path: &str, data: &[u8]| {
            comp.create_stream(path).unwrap().write_all(data).unwrap();
        };

        put(
            "/__attach_version1.0_#00000000/__substg1.0_3707001F",
            &utf16(name),
        );
        put("/__attach_version1.0_#00000000/__substg1.0_37010102", data);
    }

    comp.flush().unwrap();
    comp.into_inner().into_inner()
}

const RFC822: &str = "message/rfc822";
const OUTLOOK: &str = "application/vnd.ms-outlook";

fn text(response: &ExtractResponse) -> &str {
    &response.content
}

#[test]
fn a_plain_eml_reads_its_five_headers_and_its_body() {
    let response = read(eml(false, None), RFC822, ContentFormat::Plain).unwrap();

    assert_eq!(
        text(&response),
        "Subject: Quarterly plan\nFrom: Anna Müller <anna@example.com>\nTo: bob@example.com, carla@example.com\nCC: dan@example.com\nDate: Tue, 15 Dec 2026 10:30:00 +0100\n\nHello Bob,\n\nThe Lighthouse budget is approved."
    );
}

#[test]
fn what_a_reader_does_not_see_is_not_in_the_text_or_the_metadata() {
    for format in [ContentFormat::Plain, ContentFormat::Markdown] {
        let response = read(eml(false, None), RFC822, format).unwrap();
        let metadata = response.metadata.to_string();

        assert!(
            !text(&response).contains("secret@example.com"),
            "{}",
            text(&response)
        );
        assert!(!text(&response).contains("abc123"), "{}", text(&response));
        assert!(
            !metadata.contains("secret@example.com") && !metadata.contains("abc123"),
            "{metadata}"
        );
    }
}

#[test]
fn an_html_eml_reads_as_text_and_lists_its_attachment_by_name_and_size_only() {
    let attachment = b"%PDF-1.4 the secret contents of the attachment";
    let response = read(
        eml(true, Some(("report.pdf", attachment))),
        RFC822,
        ContentFormat::Plain,
    )
    .unwrap();

    assert!(
        text(&response).contains("The Lighthouse budget is approved."),
        "{}",
        text(&response)
    );
    assert!(
        !text(&response).contains("<p>") && !text(&response).contains("<b>"),
        "no markup: {}",
        text(&response)
    );
    assert!(
        text(&response).ends_with("Attachments:\n\n  report.pdf (46B)"),
        "{}",
        text(&response)
    );
    assert!(!text(&response).contains("secret contents"));
    assert!(response.warnings.is_empty());
}

#[test]
fn an_email_in_markdown_keeps_its_structure() {
    let response = read(eml(true, None), RFC822, ContentFormat::Markdown).unwrap();

    assert!(
        text(&response).starts_with("**Subject**: Quarterly plan\n\n**From**:"),
        "{}",
        text(&response)
    );
    assert!(
        text(&response).contains("Hello **Bob**,"),
        "{}",
        text(&response)
    );
}

#[test]
fn a_msg_reads_like_an_eml() {
    let response = read(
        msg(Some(("notes.txt", b"inside"))),
        OUTLOOK,
        ContentFormat::Plain,
    )
    .unwrap();

    for wanted in [
        "Quarterly plan",
        "Anna Müller",
        "bob@example.com",
        "The Lighthouse budget is approved.",
        "notes.txt (6B)",
    ] {
        assert!(
            text(&response).contains(wanted),
            "{wanted} in {}",
            text(&response)
        );
    }

    assert!(!text(&response).contains("inside"), "{}", text(&response));
}

#[test]
fn an_email_in_an_email_attachment_is_not_opened() {
    // The attachment is itself a readable text file: it must stay a name and a size.
    let response = read(
        eml(false, Some(("inner.txt", b"INNER-TEXT-MARKER"))),
        RFC822,
        ContentFormat::Plain,
    )
    .unwrap();

    assert!(
        !text(&response).contains("INNER-TEXT-MARKER"),
        "{}",
        text(&response)
    );
    assert!(text(&response).contains("inner.txt (17B)"));
}

#[test]
fn a_pst_is_refused_by_type_and_by_bytes() {
    for (body, mime) in [
        (b"!BDN\x00\x00\x00\x00".to_vec(), "application/octet-stream"),
        (b"junk".to_vec(), "application/vnd.ms-outlook-pst"),
    ] {
        let Err(failure) = read(body, mime, ContentFormat::Plain) else {
            panic!("a PST was read");
        };

        assert_eq!(failure.input_reason(), Some("unsupported_format"));
    }
}

#[cfg(not(feature = "ocr"))]
#[test]
fn without_ocr_an_image_is_an_unsupported_format() {
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();

    png.extend(8u32.to_be_bytes());
    png.extend(8u32.to_be_bytes());
    png.extend([8, 2, 0, 0, 0]);

    let Err(failure) = read(png, "image/png", ContentFormat::Plain) else {
        panic!("an image was read without OCR");
    };

    assert_eq!(failure.status(), 415);
}
