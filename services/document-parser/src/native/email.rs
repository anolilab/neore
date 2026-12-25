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

/// `content` without the dropped headers, which are only looked for in the block at its start.
pub fn trim_headers(content: String) -> String {
    let mut kept = String::with_capacity(content.len());
    let mut rest = content.as_str();
    let mut in_block = true;
    // Markdown writes each header as a paragraph, so blank lines sit inside the block; plain text
    // writes them on consecutive lines, and the first blank line ends the block.
    let markdown = content.starts_with("**");

    // The block is made of lines (plain) or of paragraphs a blank line apart (Markdown): either
    // way, a unit is the text up to the next newline, and blank lines between them are kept.
    while in_block && !rest.is_empty() {
        let (line, tail) = rest.split_once('\n').unwrap_or((rest, ""));

        if line.trim().is_empty() {
            // Inside a Markdown block a blank line only spaces two paragraphs.
            let next = tail.lines().find(|line| !line.trim().is_empty());

            if markdown && next.is_some_and(|next| header_name(next).is_some()) {
                kept.push('\n');
                rest = tail;

                continue;
            }

            break;
        }

        match header_name(line) {
            Some(name) if DROPPED.contains(&name) => {
                // Its blank line goes with it, so the block does not gain a gap.
                rest = if markdown {
                    tail.strip_prefix('\n').unwrap_or(tail)
                } else {
                    tail
                };
            }
            Some(_) => {
                kept.push_str(line);
                kept.push('\n');
                rest = tail;
            }
            None => in_block = false,
        }
    }

    kept.push_str(rest);

    // A dropped last header leaves the blank line before the body doubled.
    while kept.contains("\n\n\n") {
        kept = kept.replace("\n\n\n", "\n\n");
    }

    kept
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
}
