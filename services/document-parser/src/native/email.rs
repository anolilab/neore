//! The headers of an email's text. xberg writes every header it finds; a model needs the five a
//! reader sees first (Subject, From, To, CC, Date). The rest are routing detail, and BCC is a
//! name the other recipients never saw: they are left out of the text and of the metadata.

/// The headers xberg writes, in either rendering, that this server drops.
const DROPPED: [&str; 7] = [
    "BCC",
    "Reply-To",
    "Message-ID",
    "In-Reply-To",
    "References",
    "List-Id",
    "List-Unsubscribe",
];

/// Every header xberg writes. The header block is the run of lines (plain) or paragraphs
/// (Markdown) that start with one of these; the body starts at the first that does not.
const HEADERS: [&str; 12] = [
    "Subject",
    "From",
    "To",
    "CC",
    "BCC",
    "Date",
    "Reply-To",
    "Message-ID",
    "In-Reply-To",
    "References",
    "List-Id",
    "List-Unsubscribe",
];

pub fn is_email(mime: &str) -> bool {
    matches!(mime, "message/rfc822" | "application/vnd.ms-outlook")
}

/// The header name a line starts with: `Name: value` (plain) or `**Name**: value` (Markdown).
fn header_name(line: &str) -> Option<&str> {
    let line = line.strip_prefix("**").unwrap_or(line);
    let (name, _) = line.split_once(':')?;
    let name = name.strip_suffix("**").unwrap_or(name);

    HEADERS.iter().copied().find(|header| *header == name)
}

/// `content` with only the headers a reader sees (Subject, From, To, CC, Date) in its header
/// block. A header value can hold a newline (an encoded `=0A` in a Subject), and xberg writes what
/// follows it as a line of its own, so the block is not "the lines that start with a known name":
/// it is everything up to the first blank line (plain), or every paragraph at the start that begins
/// with a header (Markdown). Of each header only its first line is kept. Text after the block is
/// the body and is returned as it is, even when it starts with a name like `BCC:`.
pub fn trim_headers(content: String) -> String {
    let markdown = content.starts_with("**");
    let first = content.lines().next().unwrap_or_default();

    if header_name(first).is_none() {
        return content;
    }

    let mut kept: Vec<&str> = Vec::new();
    let mut rest = content.as_str();

    if markdown {
        while let Some((paragraph, tail)) = split_paragraph(rest) {
            let head = paragraph.lines().next().unwrap_or_default();

            // Any `**Name**:` paragraph is the block: a value's extra line (`**Time**: 10am`
            // from an encoded newline) must not end it before the BCC after it.
            if !head.starts_with("**") || !head.contains("**:") {
                break;
            }

            kept.push(head);
            rest = tail;
        }
    } else {
        let (block, tail) = split_paragraph(rest).unwrap_or((rest, ""));

        kept.extend(block.lines());
        rest = tail;
    }

    // Plain: of the block's lines only those that are a header; a value's extra lines go.
    let mut kept: Vec<&str> = kept
        .into_iter()
        .filter(|line| header_name(line).is_some_and(|name| !DROPPED.contains(&name)))
        .collect();
    let separator = if markdown { "\n\n" } else { "\n" };

    if markdown {
        kept.retain(|line| !line.is_empty());
    }

    let mut out = kept.join(separator);

    if rest.is_empty() {
        out.push('\n');
    } else {
        out.push_str("\n\n");
        out.push_str(rest);
    }

    out
}

/// The text up to the first blank line, and what follows the blank lines after it.
fn split_paragraph(text: &str) -> Option<(&str, &str)> {
    if text.is_empty() {
        return None;
    }

    let mut offset = 0;

    for line in text.split_inclusive('\n') {
        if line.trim().is_empty() {
            let tail = text[offset + line.len()..].trim_start_matches(['\n', '\r']);

            return Some((text[..offset].trim_end(), tail));
        }

        offset += line.len();
    }

    Some((text.trim_end(), ""))
}

/// `metadata` without the dropped fields.
pub fn trim_metadata(metadata: &mut serde_json::Value) {
    if let Some(format) = metadata
        .get_mut("format")
        .and_then(|format| format.as_object_mut())
    {
        format.remove("bcc_emails");
        format.remove("message_id");
    }

    if let Some(additional) = metadata
        .get_mut("additional")
        .and_then(|more| more.as_object_mut())
    {
        for key in [
            "email_bcc",
            "message_id",
            "reply_to",
            "in_reply_to",
            "references",
            "list_id",
            "list_unsubscribe",
        ] {
            additional.remove(key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_headers_lose_only_the_dropped_ones() {
        let text = "Subject: Plan\nFrom: A <a@x.org>\nTo: b@x.org\nCC: c@x.org\nBCC: d@x.org\nDate: Tue\nMessage-ID: m@x.org\n\nBCC: not a header\n\nbody\n";

        assert_eq!(
            trim_headers(text.to_owned()),
            "Subject: Plan\nFrom: A <a@x.org>\nTo: b@x.org\nCC: c@x.org\nDate: Tue\n\nBCC: not a header\n\nbody\n"
        );
    }

    #[test]
    fn markdown_headers_lose_only_the_dropped_ones() {
        let text = "**Subject**: Plan\n\n**From**: A\n\n**BCC**: d@x.org\n\n**Date**: Tue\n\n**Message-ID**: m\n\nHello **Bob**\n\nBCC: kept\n";

        assert_eq!(
            trim_headers(text.to_owned()),
            "**Subject**: Plan\n\n**From**: A\n\n**Date**: Tue\n\nHello **Bob**\n\nBCC: kept\n"
        );
    }

    #[test]
    fn text_without_a_header_block_is_unchanged() {
        assert_eq!(
            trim_headers("Hello\n\nBCC: x\n".to_owned()),
            "Hello\n\nBCC: x\n"
        );
        assert_eq!(trim_headers(String::new()), "");
    }

    #[test]
    fn an_encoded_newline_in_a_value_does_not_leave_bcc_or_message_id_behind() {
        let plain = "Subject: Agenda\nTime: 10am\nFrom: a@x.org\nBCC: d@x.org\nMessage-ID: m@x.org\nDate: Tue\n\nbody\n";

        assert_eq!(
            trim_headers(plain.to_owned()),
            "Subject: Agenda\nFrom: a@x.org\nDate: Tue\n\nbody\n"
        );

        let markdown = "**Subject**: Agenda\nTime: 10am\n\n**From**: a@x.org\n\n**BCC**: d@x.org\nMessage-ID: m\n\n**Message-ID**: m\n\nbody\n";

        assert_eq!(
            trim_headers(markdown.to_owned()),
            "**Subject**: Agenda\n\n**From**: a@x.org\n\nbody\n"
        );
    }

    #[test]
    fn a_markdown_subject_with_an_encoded_newline_leaves_no_bcc_or_message_id() {
        let text = "**Subject**: Agenda\n\n**Time**: 10am\n\n**From**: a@x.org\n\n**BCC**: d@x.org\n\n**Message-ID**: m\n\n**Date**: Tue\n\nbody\n";
        let out = trim_headers(text.to_owned());

        assert!(!out.contains("BCC") && !out.contains("Message-ID") && !out.contains("Time"));
        assert_eq!(
            out,
            "**Subject**: Agenda\n\n**From**: a@x.org\n\n**Date**: Tue\n\nbody\n"
        );
    }

    #[test]
    fn a_body_that_starts_with_a_header_name_is_kept() {
        assert_eq!(
            trim_headers(
                "Subject: S\nBCC: x\n\nReferences: [1] the list\n\nBCC: mine\n".to_owned()
            ),
            "Subject: S\n\nReferences: [1] the list\n\nBCC: mine\n"
        );
        assert_eq!(
            trim_headers(
                "**Subject**: S\n\n**BCC**: x\n\nReferences: [1]\n\n**BCC**: mine\n".to_owned()
            ),
            "**Subject**: S\n\nReferences: [1]\n\n**BCC**: mine\n"
        );
    }

    #[test]
    fn the_body_is_not_rewritten() {
        let text = "Subject: S\nBCC: x\n\n```\na\n\n\nb\n```\n";

        assert_eq!(
            trim_headers(text.to_owned()),
            "Subject: S\n\n```\na\n\n\nb\n```\n"
        );
    }
}
