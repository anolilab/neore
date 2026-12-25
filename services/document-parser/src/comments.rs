//! The reviewer comments of a DOCX. xberg can include them, but it writes each one as an
//! unmarked paragraph after the body, so they read as text of the document. They are read here
//! instead, and put after the text under a `Comments:` line (`shape::append_comments`).
//!
//! Only `word/comments.xml` is read. The package is untrusted and the isolate has a CPU limit,
//! so the part is inflated up to a cap, as in `diagrams`.

use std::io::{Cursor, Read};

use quick_xml::{
    NsReader, XmlVersion,
    events::Event,
    name::{Namespace, ResolveResult},
};
use zip::ZipArchive;

/// The most comment XML inflated for one document. Real parts are kilobytes. Text past it is dropped.
const MAX_COMMENT_BYTES: u64 = 2 * 1024 * 1024;

/// The most compressed comment data decoded: decoding costs CPU by the compressed byte, which the
/// inflated cap does not bound for a stream of empty deflate blocks.
const MAX_COMMENT_COMPRESSED_BYTES: u64 = 1024 * 1024;

/// WordprocessingML, transitional and strict.
const WORD: [&str; 2] = [
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
];

/// One line per comment (`Author: text`, or the text alone), in document order. `None` when
/// there is no comment text, or `docx` is not a zip to read it from: unreadable, of more than
/// `max_files` entries (xberg's own limit, past which it refuses the document), or with entries
/// that share bytes. Text in a run Word hides is left out, as it is from the body.
pub fn docx_comment_text(docx: &[u8], max_files: usize) -> Option<String> {
    let mut archive = ZipArchive::new(Cursor::new(docx)).ok()?;

    if archive.len() > max_files {
        return None;
    }

    archive
        .file_names()
        .flatten()
        .find(|name| name == "word/comments.xml")?;

    if archive.has_overlapping_entries().unwrap_or(true) {
        return None;
    }

    let part = archive.by_name("word/comments.xml").ok()?;

    if part.compressed_size() > MAX_COMMENT_COMPRESSED_BYTES {
        return None;
    }

    let mut xml = Vec::new();
    // A part that fails part-way still yields what came before.
    let _ = part.take(MAX_COMMENT_BYTES).read_to_end(&mut xml);
    let lines = collect_comments(&String::from_utf8_lossy(&xml));

    (!lines.is_empty()).then(|| lines.join("\n"))
}

/// The attribute `w:<local>` of `element`, whatever prefix the document gives the namespace.
fn word_attribute(element: &quick_xml::events::BytesStart<'_>, local: &str) -> Option<String> {
    element
        .attributes()
        .flatten()
        .find(|attribute| attribute.key.local_name().as_ref() == local)
        .and_then(|attribute| attribute.normalized_value(XmlVersion::Implicit1_0).ok())
        .map(|value| value.into_owned())
}

/// Malformed XML ends the part; the comments read before it are kept.
fn collect_comments(xml: &str) -> Vec<String> {
    let mut reader = NsReader::from_str(xml);
    reader.config_mut().expand_empty_elements = true;

    let mut lines = Vec::new();
    let mut author = None;
    let mut text = String::new();
    let mut in_comment = false;
    let mut in_run = false;
    let mut hidden = false;
    let mut in_text = false;

    while let Ok((namespace, event)) = reader.read_resolved_event() {
        let word = matches!(namespace, ResolveResult::Bound(Namespace(uri)) if WORD.contains(&uri));

        match event {
            Event::Start(element) if word => match element.local_name().as_ref() {
                "comment" => {
                    in_comment = true;
                    author =
                        word_attribute(&element, "author").filter(|name| !name.trim().is_empty());
                }
                "r" => in_run = true,
                "vanish" if in_run => {
                    hidden = !matches!(
                        word_attribute(&element, "val").as_deref(),
                        Some("0" | "false" | "off")
                    );
                }
                "t" if in_comment && !hidden => in_text = true,
                "br" | "tab" if in_comment && !hidden => text.push(' '),
                _ => {}
            },
            Event::End(element) if word => match element.local_name().as_ref() {
                "t" => in_text = false,
                "r" => {
                    in_run = false;
                    hidden = false;
                }
                "p" if in_comment => text.push(' '),
                "comment" => {
                    end_comment(&mut author, &mut text, &mut lines);
                    in_comment = false;
                }
                _ => {}
            },
            Event::Text(content) if in_text => text.push_str(&content.xml10_content()),
            Event::CData(content) if in_text => text.push_str(&content.xml10_content()),
            Event::GeneralRef(reference) if in_text => {
                if let Ok(Some(character)) = reference.resolve_char_ref() {
                    text.push(character);
                } else if let Some(entity) =
                    quick_xml::escape::resolve_predefined_entity(&reference)
                {
                    text.push_str(entity);
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }

    // A part cut short leaves its last comment open.
    if in_comment {
        end_comment(&mut author, &mut text, &mut lines);
    }

    lines
}

fn end_comment(author: &mut Option<String>, text: &mut String, lines: &mut Vec<String>) {
    let body = text.split_whitespace().collect::<Vec<_>>().join(" ");

    if !body.is_empty() {
        lines.push(match author.take() {
            Some(author) => format!("{}: {body}", author.trim()),
            None => body,
        });
    }

    author.take();
    text.clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    const NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

    fn comments(inner: &str) -> Vec<String> {
        collect_comments(&format!(
            r#"<w:comments xmlns:w="{NS}">{inner}</w:comments>"#
        ))
    }

    #[test]
    fn reads_one_line_per_comment_with_its_author() {
        assert_eq!(
            comments(
                r#"<w:comment w:id="0" w:author="Alice"><w:p><w:r><w:t>Check</w:t></w:r></w:p><w:p><w:r><w:t>the clause.</w:t></w:r></w:p></w:comment><w:comment w:id="1"><w:p><w:r><w:t>No author</w:t></w:r></w:p></w:comment><w:comment w:id="2" w:author="Bob"><w:p/></w:comment>"#
            ),
            ["Alice: Check the clause.", "No author"]
        );
    }

    #[test]
    fn leaves_out_a_hidden_run_but_not_the_one_after_it() {
        assert_eq!(
            comments(
                r#"<w:comment w:id="0"><w:p><w:pPr><w:rPr><w:vanish/></w:rPr></w:pPr><w:r><w:rPr><w:vanish/></w:rPr><w:t>secret</w:t></w:r><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>shown</w:t></w:r></w:p></w:comment>"#
            ),
            ["shown"]
        );
    }

    #[test]
    fn keeps_what_was_read_before_malformed_xml() {
        let lines = collect_comments(&format!(
            r#"<w:comments xmlns:w="{NS}"><w:comment w:id="0"><w:p><w:r><w:t>kept</w:t></w:r></w:p></w:comment><w:comment><w:p></w:r>"#
        ));

        assert_eq!(lines, ["kept"]);
    }
}
