//! What a crafted XML part can make xberg do. roxmltree, which xberg reads Word
//! styles, OpenDocument, EPUB, OPML, PowerPoint, Office metadata and MathML with,
//! checks each attribute of an element against all the ones before it, and copies
//! the namespaces in scope into every element it opens. The first grows with the
//! square of an element's attributes: four elements with 65,000 each, in under
//! 650 KB, take seconds to a minute of CPU. The second grows with nesting times
//! declarations, and takes memory past the isolate's with it.
//!
//! Checked before xberg sees the document, in time linear in the bytes read: the
//! attributes of a start tag are counted one by one and the count stops one past
//! the cap. quick-xml, the other reader xberg has, hashes the names it checks
//! and is linear; for XML, SVG, JATS, DocBook and FictionBook, which only it
//! reads, the check is a second line of defence.
//!
//! Read are the XML parts of a package (Word, Excel, PowerPoint, OpenDocument and
//! EPUB are zip packages of them) and a document that is XML itself. Of an HTML
//! page only its `<math>` elements are read: xberg turns each into LaTeX with
//! roxmltree.

use std::io::{BufRead, BufReader, Cursor, Read};

use encoding_rs::{Encoding, UTF_8, UTF_16BE, UTF_16LE};
use quick_xml::{
    Reader,
    events::{BytesStart, Event},
};
use xberg::SecurityLimits;
use zip::ZipArchive;

use crate::package;

/// The most attributes one XML element may have, namespace declarations (`xmlns`,
/// `xmlns:*`) included. The widest element in the repo's fixtures and in about
/// 6,000 Word, Excel, PowerPoint and OpenDocument files measured when this was set
/// has 36 (the root of an OpenDocument part, which declares its namespaces there;
/// the widest of Word's is 33), so this is over fourteen times what real files use.
/// At the cap one element costs xberg well under a millisecond; at 65,000 it costs
/// seconds.
pub const MAX_ELEMENT_ATTRIBUTES: usize = 512;

/// The most namespaces one element may declare. A real element declares at most
/// the 36 of an OpenDocument root; the rest of [`MAX_ELEMENT_ATTRIBUTES`] is for
/// attributes, which cost one comparison each, where a namespace is copied into
/// every element below it.
pub const MAX_ELEMENT_NAMESPACES: usize = 64;

/// The most namespace declarations in scope at once, along the open elements.
/// Nesting multiplies them: 60 levels of 64 with 3,000 leaves below took 181 MB
/// from 590 KB.
pub const MAX_NAMESPACES_IN_SCOPE: usize = 128;

const TOO_MANY_ATTRIBUTES: &str = "document holds an XML element with too many attributes";
const TOO_MANY_NAMESPACES: &str = "document declares too many XML namespaces";

/// What of a document is read.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// Every element.
    All,
    /// The `<math>` elements of an HTML page.
    Math,
}

/// Why `bytes` must not reach xberg. `Ok` also for what is no XML and no package
/// of XML parts, or what xberg refuses by itself.
///
/// Refused is a document with an element of more than [`MAX_ELEMENT_ATTRIBUTES`]
/// attributes or [`MAX_ELEMENT_NAMESPACES`] namespaces, one with more than
/// [`MAX_NAMESPACES_IN_SCOPE`] in scope, a package whose entries share bytes, and
/// one whose XML parts inflate to more than xberg may inflate of one archive.
pub fn check_document(
    bytes: &[u8],
    scope: Scope,
    limits: &SecurityLimits,
) -> Result<(), &'static str> {
    // XML can be glued to a zip footer, and a package with no entries opens too:
    // what starts as XML is read as such whether or not it opens as a zip.
    scan(bytes, bytes.len() as u64, scope)?;

    if scope == Scope::Math {
        return Ok(());
    }

    let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) else {
        return Ok(());
    };

    // Past its entry limit xberg refuses the package.
    if archive.len() > limits.max_files_in_archive {
        return Ok(());
    }

    if package::entries_share_data(&mut archive) {
        return Err("document entries share data");
    }

    let mut compressed = limits.max_archive_size as u64;
    let mut inflated = compressed;

    // Every entry that can be opened is looked at, whatever its name: xberg finds
    // a part by a relationship, and the target of one need not end in `.xml`. Its
    // spreadsheet rewrite (`excel/open.rs`) reads the entries by their local
    // headers, which this reads the same way, through the central directory's
    // offsets. Only the first buffer of an entry is read to tell XML from the
    // rest, and what is read past it is no more than the entry declares.
    for index in 0..archive.len() {
        let Ok(part) = archive.by_index(index) else {
            continue;
        };

        compressed = compressed
            .checked_sub(part.compressed_size())
            .ok_or("document entries hold too much data")?;

        let size = part.size();
        let mut part = BufReader::new(part);
        let Some(kind) = classify(part.fill_buf().unwrap_or_default()) else {
            continue;
        };

        inflated = inflated
            .checked_sub(size)
            .ok_or("document XML parts inflate too far")?;

        match kind {
            Kind::Utf8 { byte_order_mark } => {
                part.consume(byte_order_mark);
                count(part, scope)?;
            }
            Kind::Other(encoding) => {
                let mut raw = Vec::new();

                // A part that fails part-way still yields what came before.
                let _ = part.take(size).read_to_end(&mut raw);
                count(encoding.decode_with_bom_removal(&raw).0.as_bytes(), scope)?;
            }
        }
    }

    Ok(())
}

/// A document that is one XML part, or is not XML.
fn scan(bytes: &[u8], size: u64, scope: Scope) -> Result<(), &'static str> {
    match classify(bytes) {
        None => Ok(()),
        Some(Kind::Utf8 { byte_order_mark }) => count(&bytes[byte_order_mark..], scope),
        Some(Kind::Other(encoding)) => {
            let decoded =
                encoding.decode_with_bom_removal(&bytes[..bytes.len().min(size as usize)]);

            count(decoded.0.as_bytes(), scope)
        }
    }
}

/// How xberg reads the bytes of an XML part.
enum Kind {
    Utf8 {
        byte_order_mark: usize,
    },
    /// A byte order mark or the declaration names another encoding.
    Other(&'static Encoding),
}

/// How the part that starts with `head` is read, or `None` if it is no XML.
/// xberg decodes by byte order mark, then by the declared encoding, so this does
/// too: a UTF-16 or Latin-1 part is read, not skipped.
fn classify(head: &[u8]) -> Option<Kind> {
    if let Some((encoding, length)) = Encoding::for_bom(head) {
        if encoding != UTF_8 {
            return Some(Kind::Other(encoding));
        }

        return starts_with_tag(&head[length..]).then_some(Kind::Utf8 {
            byte_order_mark: length,
        });
    }

    if head.starts_with(b"<\0") {
        return Some(Kind::Other(UTF_16LE));
    }

    if head.starts_with(b"\0<") {
        return Some(Kind::Other(UTF_16BE));
    }

    let head = head.trim_ascii_start();

    match head.first() {
        None => Some(Kind::Utf8 { byte_order_mark: 0 }),
        Some(b'<') => Some(declared(head).map_or(Kind::Utf8 { byte_order_mark: 0 }, Kind::Other)),
        Some(_) => None,
    }
}

/// Whether what follows white space is a tag, or nothing yet.
fn starts_with_tag(head: &[u8]) -> bool {
    head.trim_ascii_start()
        .first()
        .is_none_or(|&first| first == b'<')
}

/// The encoding other than UTF-8 that the XML declaration at the start of `head`
/// names.
fn declared(head: &[u8]) -> Option<&'static Encoding> {
    let prolog = head.strip_prefix(b"<?xml")?;
    let prolog = &prolog[..prolog.len().min(256)];
    let prolog = &prolog[..prolog.windows(2).position(|pair| pair == b"?>")?];
    let after = &prolog[prolog.windows(8).position(|word| word == b"encoding")? + 8..];
    let after = after
        .trim_ascii_start()
        .strip_prefix(b"=")?
        .trim_ascii_start();
    let quote = *after
        .first()
        .filter(|&&quote| quote == b'"' || quote == b'\'')?;
    let label = &after[1..];
    let label = &label[..label.iter().position(|&byte| byte == quote)?];

    Encoding::for_label(label).filter(|&encoding| encoding != UTF_8)
}

/// Counts the attributes and namespace declarations of the XML in `source`
/// against the caps. What cannot be read is not counted: past a syntax error
/// xberg's parsers stop too.
fn count<R: BufRead>(source: R, scope: Scope) -> Result<(), &'static str> {
    let mut reader = Reader::from_reader(source);
    let mut buffer = Vec::new();
    let mut open = Open {
        scope,
        declared: Vec::new(),
        in_scope: 0,
        math_depth: 0,
    };

    // Stricter than xberg's parsers is no help: a mismatched end tag stops this
    // one and not necessarily theirs.
    reader.config_mut().check_end_names = false;
    reader.config_mut().allow_unmatched_ends = true;

    loop {
        match reader.read_event_into(&mut buffer) {
            Ok(Event::Start(element)) => open.element(&element, true)?,
            Ok(Event::Empty(element)) => open.element(&element, false)?,
            Ok(Event::End(element)) => open.close(element.local_name().as_ref()),
            Ok(Event::Eof) | Err(_) => return Ok(()),
            Ok(_) => {}
        }

        buffer.clear();
    }
}

/// The elements open at a point of a part.
struct Open {
    scope: Scope,
    /// The namespaces each open element declares, in an `All` scope: an HTML page
    /// leaves tags open, and the namespaces of its `<math>` do not nest.
    declared: Vec<u8>,
    in_scope: usize,
    math_depth: usize,
}

impl Open {
    fn element(&mut self, element: &BytesStart<'_>, opens: bool) -> Result<(), &'static str> {
        let is_math = element.local_name().as_ref().eq_ignore_ascii_case("math");

        if is_math && opens {
            self.math_depth += 1;
        }

        if self.scope == Scope::Math && !is_math && self.math_depth == 0 {
            return Ok(());
        }

        let (attributes, namespaces) = tally(element);

        if attributes > MAX_ELEMENT_ATTRIBUTES {
            return Err(TOO_MANY_ATTRIBUTES);
        }

        let in_scope = self.in_scope + namespaces;

        if namespaces > MAX_ELEMENT_NAMESPACES
            || (self.scope == Scope::All && in_scope > MAX_NAMESPACES_IN_SCOPE)
        {
            return Err(TOO_MANY_NAMESPACES);
        }

        if opens && self.scope == Scope::All {
            self.in_scope = in_scope;
            // At most the per-element cap, which fits.
            self.declared
                .push(u8::try_from(namespaces).unwrap_or(u8::MAX));
        }

        Ok(())
    }

    fn close(&mut self, name: &str) {
        if self.scope == Scope::All {
            self.in_scope -= usize::from(self.declared.pop().unwrap_or(0));
        } else if name.eq_ignore_ascii_case("math") {
            self.math_depth = self.math_depth.saturating_sub(1);
        }
    }
}

/// The attributes of `element`, and how many of them declare a namespace, each no
/// further than one past its cap. A malformed attribute is counted: the iterator
/// goes on after it. Not the iterator's duplicate check, which compares each
/// attribute with all before it.
fn tally(element: &BytesStart<'_>) -> (usize, usize) {
    let mut attributes = 0;
    let mut namespaces = 0;

    for attribute in element
        .attributes()
        .with_checks(false)
        .take(MAX_ELEMENT_ATTRIBUTES + 1)
    {
        attributes += 1;

        if attribute.is_ok_and(|found| found.key.as_namespace_binding().is_some()) {
            namespaces += 1;
        }
    }

    (attributes, namespaces)
}
