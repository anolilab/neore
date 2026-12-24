//! What a crafted XML element can make xberg do: its readers check every attribute
//! of an element against all the ones before it, so the cost of one element grows
//! with the square of its attributes. 594 KB of four elements with 65,000
//! attributes each spends about 18 s of CPU, far past the isolate's limit.
//!
//! Checked before xberg sees the document, in time linear in the bytes read: the
//! attributes of a start tag are counted one by one, without the duplicate check
//! that is the quadratic part, and the count stops one past the cap. Read are the
//! XML parts of a package (Word, Excel, PowerPoint, OpenDocument and EPUB are zip
//! packages of them) and a document that is XML itself (XML, SVG, JATS, DocBook,
//! OPML, FictionBook).

use std::io::{BufRead, BufReader, Cursor};

use quick_xml::{
    Reader,
    events::{BytesStart, Event},
};
use xberg::SecurityLimits;
use zip::ZipArchive;

/// The most attributes one XML element may have, namespace declarations (`xmlns`,
/// `xmlns:*`) included. The widest element in the repo's fixtures and in about
/// 6,000 Word, Excel, PowerPoint and OpenDocument files measured when this was set
/// has 36 (the root of an OpenDocument part, which declares its namespaces there;
/// the widest of Word's is 33), so this is over fourteen times what real files use.
/// At the cap one element costs xberg well under a millisecond; at 65,000 it costs
/// seconds.
pub const MAX_ELEMENT_ATTRIBUTES: usize = 512;

const BYTE_ORDER_MARK: &[u8] = b"\xEF\xBB\xBF";

/// Why `bytes` must not reach xberg. `Ok` also for what is no XML document and no
/// package of XML parts, or one xberg refuses by itself.
///
/// Refused is a document with an element of more than [`MAX_ELEMENT_ATTRIBUTES`]
/// attributes in a part xberg may read, and a package whose XML parts together
/// inflate to more than xberg may inflate of one archive.
pub fn check_document(bytes: &[u8], limits: &SecurityLimits) -> Result<(), &'static str> {
    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return check_part(bytes);
    };

    // Past its entry limit xberg refuses the package.
    if archive.len() > limits.max_files_in_archive {
        return Ok(());
    }

    let mut remaining = limits.max_archive_size as u64;

    // Every entry that can be opened is looked at, whatever its name: xberg finds
    // a part by a relationship, and the target of one need not end in `.xml`. Only
    // the first buffer of an entry is read to tell XML from the rest, and what is
    // read past it is no more than the entry declares, which `remaining` bounds.
    for index in 0..archive.len() {
        let Ok(part) = archive.by_index(index) else {
            continue;
        };
        let size = part.size();
        let mut part = BufReader::new(part);

        if !starts_markup(part.fill_buf().unwrap_or_default()) {
            continue;
        }

        remaining = remaining
            .checked_sub(size)
            .ok_or("document XML parts inflate too far")?;

        check_part(part)?;
    }

    Ok(())
}

/// One XML part, or a document that is one.
fn check_part<R: BufRead>(source: R) -> Result<(), &'static str> {
    if widest(source, MAX_ELEMENT_ATTRIBUTES) > MAX_ELEMENT_ATTRIBUTES {
        return Err("document holds an XML element with too many attributes");
    }

    Ok(())
}

/// Whether what follows the byte order mark and any white space is a tag. An
/// entry whose first buffer is all white space may still hold one, so it is read.
fn starts_markup(head: &[u8]) -> bool {
    let head = head.strip_prefix(BYTE_ORDER_MARK).unwrap_or(head);

    head.trim_ascii_start()
        .first()
        .is_none_or(|&first| first == b'<')
}

/// The most attributes of any element of the XML `source`, counted no further than
/// one past `ceiling`. What cannot be read is not counted: past a syntax error
/// xberg's parsers stop too.
fn widest<R: BufRead>(source: R, ceiling: usize) -> usize {
    let mut reader = Reader::from_reader(source);
    let mut buffer = Vec::new();
    let mut widest = 0;

    // Stricter than xberg's parsers is no help: a mismatched end tag stops this
    // one and not necessarily theirs.
    reader.config_mut().check_end_names = false;
    reader.config_mut().allow_unmatched_ends = true;

    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(element) | Event::Empty(element)) => {
                widest = widest.max(attributes(&element, ceiling));

                if widest > ceiling {
                    return widest;
                }
            }
            Ok(Event::Eof) | Err(_) => return widest,
            Ok(_) => {}
        }

        buffer.clear();
    }
}

/// The attributes of `element`, no further than one past `ceiling`. Not the
/// iterator's duplicate check: it compares each attribute with all before it.
fn attributes(element: &BytesStart<'_>, ceiling: usize) -> usize {
    element
        .attributes()
        .with_checks(false)
        .map_while(Result::ok)
        .take(ceiling.saturating_add(1))
        .count()
}
