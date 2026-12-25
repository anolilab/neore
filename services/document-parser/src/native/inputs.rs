//! What the native server looks at before xberg gets a body: the formats only it reads (email,
//! images), judged from their first bytes.
//!
//! - **Email** (`.eml`, `.msg`): over `MAX_EMAIL_BYTES` is refused, since xberg decodes every
//!   attachment of a message to size it. A PST mailbox (`!BDN`) is refused by its bytes and by its
//!   type: xberg's PST reader copies the whole file to a temporary file.
//! - **Images** (`ocr` builds): PNG, JPEG, TIFF and WebP only. The format is read from the bytes,
//!   not from the declared type, because xberg prefers a content signature to the declared type.
//!   The pixel count of every frame is read from the image header and refused over
//!   `MAX_IMAGE_PIXELS` before any pixel is decoded, and a TIFF's frames are counted (each frame
//!   is an OCR page, and a TIFF is read as one slice) against `MAX_IMAGE_FRAMES`.

use super::super::ExtractFailure;

/// An email larger than this is refused (xberg decodes each attachment's bytes to size it).
pub const MAX_EMAIL_BYTES: usize = 64 * 1024 * 1024;

/// The most pixels of one image (or one frame of a TIFF): 100 megapixels. A decoded RGBA raster of
/// that is 400 MB, which the child's address-space limit still holds.
pub const MAX_IMAGE_PIXELS: u64 = 100_000_000;

/// The most frames of one TIFF. A TIFF is one slice, a frame costs about 2.4 s of OCR at half a
/// vCPU, and a slice has 120 s: 40 frames is the most that fits with room to spare.
pub const MAX_IMAGE_FRAMES: usize = 40;

const PST_MIME: &str = "application/vnd.ms-outlook-pst";

/// The kinds of image the `ocr` build reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageKind {
    Png,
    Jpeg,
    Tiff,
    Webp,
}

impl ImageKind {
    pub fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Tiff => "image/tiff",
            Self::Webp => "image/webp",
        }
    }
}

/// What the first bytes say a body is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sniffed {
    Allowed(ImageKind),
    /// An image format xberg reads and this server does not (GIF, BMP, JPEG 2000, HEIF, AVIF,
    /// JBIG2, PNM): their decoders are not worth the exposure.
    OtherImage,
    /// A PST mailbox.
    Pst,
    Unknown,
}

pub fn sniff(body: &[u8]) -> Sniffed {
    let head = |n: usize| body.get(..n).unwrap_or(body);

    if head(8) == b"\x89PNG\r\n\x1a\n" {
        Sniffed::Allowed(ImageKind::Png)
    } else if head(3) == [0xff, 0xd8, 0xff] {
        Sniffed::Allowed(ImageKind::Jpeg)
    } else if head(4) == b"II*\0" || head(4) == b"MM\0*" {
        Sniffed::Allowed(ImageKind::Tiff)
    } else if body.len() >= 12 && &body[..4] == b"RIFF" && &body[8..12] == b"WEBP" {
        Sniffed::Allowed(ImageKind::Webp)
    } else if head(4) == b"!BDN" {
        Sniffed::Pst
    } else if matches!(head(6), b"GIF87a" | b"GIF89a")
        // BigTIFF.
        || head(4) == b"II+\0"
        || head(4) == b"MM\0+"
        || is_bmp(body)
        || head(12) == b"\0\0\0\x0cjP  \r\n\x87\n"
        || head(4) == [0xff, 0x4f, 0xff, 0x51]
        || (body.len() >= 12 && &body[4..8] == b"ftyp" && is_heif_brand(&body[8..12]))
        || head(8) == b"\x97JB2\r\n\x1a\n"
        || is_pnm(body)
    {
        Sniffed::OtherImage
    } else {
        Sniffed::Unknown
    }
}

/// A BMP: `BM` and a DIB header of a size Windows writes. The reserved bytes after the file size
/// are not checked: a decoder reads a BMP whatever they hold, so the allow-list must refuse it.
fn is_bmp(body: &[u8]) -> bool {
    body.starts_with(b"BM")
        && body.get(14..18).is_some_and(|size| {
            matches!(
                u32::from_le_bytes([size[0], size[1], size[2], size[3]]),
                12 | 40 | 52 | 56 | 64 | 108 | 124
            )
        })
}

/// A PNM: `P1` to `P7`, white space, then the width (or a comment).
fn is_pnm(body: &[u8]) -> bool {
    matches!(body, [b'P', b'1'..=b'7', white, next, ..] if white.is_ascii_whitespace() && (next.is_ascii_digit() || *next == b'#'))
}

fn is_heif_brand(brand: &[u8]) -> bool {
    matches!(
        brand,
        b"heic"
            | b"heix"
            | b"hevc"
            | b"hevx"
            | b"heim"
            | b"heis"
            | b"mif1"
            | b"msf1"
            | b"avif"
            | b"avis"
    )
}

/// What `check` decided.
#[derive(Debug, PartialEq, Eq)]
pub struct Checked {
    /// The type xberg is told: the image's own, whatever the caller declared.
    pub mime: String,
}

/// The refusal of a body, or the type to read it as. Run before xberg takes the body.
pub fn check(body: &[u8], mime: &str) -> Result<Checked, ExtractFailure> {
    let sniffed = sniff(body);

    if sniffed == Sniffed::Pst || mime == PST_MIME {
        return Err(ExtractFailure::input(
            415,
            "unsupported_format",
            "Unsupported format",
            "Outlook mailboxes (PST) are not read; send the messages as .eml or .msg.",
        ));
    }

    if matches!(mime, "message/rfc822" | "application/vnd.ms-outlook")
        && body.len() > MAX_EMAIL_BYTES
    {
        return Err(ExtractFailure::input(
            413,
            "email_too_large",
            "File too large",
            &format!("An email can be at most {} MB.", MAX_EMAIL_BYTES >> 20),
        ));
    }

    // Without OCR xberg has no image reader and answers 415 itself.
    if !cfg!(feature = "ocr") {
        return Ok(Checked {
            mime: mime.to_owned(),
        });
    }

    match sniffed {
        Sniffed::Allowed(kind) => {
            check_image(body, kind)?;

            Ok(Checked {
                mime: kind.mime().to_owned(),
            })
        }
        Sniffed::OtherImage => Err(ExtractFailure::input(
            415,
            "unsupported_format",
            "Unsupported format",
            "Images are read as PNG, JPEG, TIFF or WebP.",
        )),
        // An image type that the bytes are not: xberg would decide by them or by the type, and
        // neither has been looked at.
        Sniffed::Unknown if mime.starts_with("image/") => Err(ExtractFailure::input(
            422,
            "unreadable",
            "Could not parse this document",
            "The file is not the image its type says.",
        )),
        _ => Ok(Checked {
            mime: mime.to_owned(),
        }),
    }
}

fn too_big(width: u64, height: u64) -> ExtractFailure {
    ExtractFailure::input(
        422,
        "image_too_large",
        "Image too large",
        &format!(
            "An image can have at most {} megapixels; this one is {width} by {height}.",
            MAX_IMAGE_PIXELS / 1_000_000
        ),
    )
}

fn unreadable() -> ExtractFailure {
    ExtractFailure::input(
        422,
        "unreadable",
        "Could not parse this document",
        "The image header could not be read.",
    )
}

fn check_image(body: &[u8], kind: ImageKind) -> Result<(), ExtractFailure> {
    if kind == ImageKind::Tiff {
        return check_tiff(body);
    }

    let (width, height) = match kind {
        ImageKind::Png => png_size(body),
        ImageKind::Jpeg => jpeg_size(body),
        ImageKind::Webp => webp_size(body),
        ImageKind::Tiff => None,
    }
    .ok_or_else(unreadable)?;

    if width == 0 || height == 0 {
        return Err(unreadable());
    }

    if u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
        return Err(too_big(width.into(), height.into()));
    }

    Ok(())
}

fn be32(body: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(body.get(at..at + 4)?.try_into().ok()?))
}

fn png_size(body: &[u8]) -> Option<(u32, u32)> {
    // Signature, then the IHDR chunk: length, "IHDR", width, height.
    (body.get(12..16)? == b"IHDR").then_some(())?;

    Some((be32(body, 16)?, be32(body, 20)?))
}

fn jpeg_size(body: &[u8]) -> Option<(u32, u32)> {
    let mut at = 2;

    // Every segment is at least two bytes, so the walk ends with the body.
    while at + 4 <= body.len() {
        if body[at] != 0xff {
            return None;
        }

        let marker = body[at + 1];

        match marker {
            // Fill bytes before a marker.
            0xff => at += 1,
            // Markers without a length: TEM, RSTn, SOI, EOI.
            0x01 | 0xd0..=0xd8 | 0xd9 => at += 2,
            // Start of scan: the frame header comes before it.
            0xda => return None,
            _ => {
                let length = usize::from(u16::from_be_bytes([body[at + 2], body[at + 3]]));

                // SOF0..SOF15 but DHT (c4), JPG (c8) and DAC (cc).
                if matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
                    let frame = body.get(at + 5..at + 9)?;

                    return Some((
                        u32::from(u16::from_be_bytes([frame[2], frame[3]])),
                        u32::from(u16::from_be_bytes([frame[0], frame[1]])),
                    ));
                }

                at += 2 + length.max(2);
            }
        }
    }

    None
}

fn webp_size(body: &[u8]) -> Option<(u32, u32)> {
    let le24 = |at: usize| -> Option<u32> {
        let bytes = body.get(at..at + 3)?;

        Some(u32::from(bytes[0]) | u32::from(bytes[1]) << 8 | u32::from(bytes[2]) << 16)
    };

    match body.get(12..16)? {
        b"VP8X" => Some((le24(24)? + 1, le24(27)? + 1)),
        b"VP8L" => {
            let bits = u32::from_le_bytes(body.get(21..25)?.try_into().ok()?);

            (*body.get(20)? == 0x2f).then_some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        b"VP8 " => {
            let frame = body.get(23..30)?;

            (frame[..3] == [0x9d, 0x01, 0x2a]).then(|| {
                (
                    u32::from(u16::from_le_bytes([frame[3], frame[4]]) & 0x3fff),
                    u32::from(u16::from_le_bytes([frame[5], frame[6]]) & 0x3fff),
                )
            })
        }
        _ => None,
    }
}

/// A classic TIFF's directories, each frame's size read from its `ImageWidth` and `ImageLength`
/// entries. Only the directory chain is read, never the pixels.
fn check_tiff(body: &[u8]) -> Result<(), ExtractFailure> {
    let little = body.starts_with(b"II");
    let u16_at = |at: usize| -> Option<u16> {
        let bytes: [u8; 2] = body.get(at..at + 2)?.try_into().ok()?;

        Some(if little {
            u16::from_le_bytes(bytes)
        } else {
            u16::from_be_bytes(bytes)
        })
    };
    let u32_at = |at: usize| -> Option<u32> {
        let bytes: [u8; 4] = body.get(at..at + 4)?.try_into().ok()?;

        Some(if little {
            u32::from_le_bytes(bytes)
        } else {
            u32::from_be_bytes(bytes)
        })
    };
    let mut next = u32_at(4).ok_or_else(unreadable)? as usize;
    let mut seen = Vec::new();
    let mut frames = 0;

    while next != 0 {
        // A chain that loops, or runs past the cap, ends here.
        if seen.contains(&next) {
            return Err(unreadable());
        }

        frames += 1;

        if frames > MAX_IMAGE_FRAMES {
            return Err(ExtractFailure::input(
                422,
                "too_many_frames",
                "Too many pages",
                &format!("A TIFF can have at most {MAX_IMAGE_FRAMES} frames."),
            ));
        }

        seen.push(next);

        let count = usize::from(u16_at(next).ok_or_else(unreadable)?);
        let (mut width, mut height) = (None, None);

        for entry in 0..count {
            let at = next + 2 + entry * 12;
            let tag = u16_at(at).ok_or_else(unreadable)?;

            if !matches!(tag, 256 | 257 | 259) {
                continue;
            }

            // The value is read by its field type (SHORT, LONG or BYTE; a big-endian entry keeps
            // a SHORT or BYTE in its first bytes).
            let value = match u16_at(at + 2).ok_or_else(unreadable)? {
                1 => u32::from(*body.get(at + 8).ok_or_else(unreadable)?),
                3 => u32::from(u16_at(at + 8).ok_or_else(unreadable)?),
                4 => u32_at(at + 8).ok_or_else(unreadable)?,
                _ => return Err(unreadable()),
            };

            // Compression 6 (old JPEG) and 7 (JPEG): the decoder sizes a strip by the JPEG's own
            // header, not by the directory's, so a 1x1 frame can hold a 16384 x 16384 JPEG.
            if tag == 259 {
                if matches!(value, 6 | 7) {
                    return Err(ExtractFailure::input(
                        422,
                        "unsupported_image",
                        "Unsupported image",
                        "A TIFF with JPEG compression is not read.",
                    ));
                }

                continue;
            }

            if tag == 256 {
                width = Some(value);
            } else {
                height = Some(value);
            }
        }

        let (Some(width), Some(height)) = (width, height) else {
            return Err(unreadable());
        };

        if u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
            return Err(too_big(width.into(), height.into()));
        }

        next = u32_at(next + 2 + count * 12).ok_or_else(unreadable)? as usize;
    }

    if frames == 0 {
        Err(unreadable())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut out = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();

        out.extend(width.to_be_bytes());
        out.extend(height.to_be_bytes());
        out.extend([8, 2, 0, 0, 0]);
        out
    }

    /// A little-endian TIFF with one directory per `(width, height)`.
    fn tiff(frames: &[(u32, u32)]) -> Vec<u8> {
        tiff_compressed(frames, None)
    }

    /// The same, with a `Compression` entry in each directory when one is given.
    fn tiff_compressed(frames: &[(u32, u32)], compression: Option<u16>) -> Vec<u8> {
        let mut out = b"II*\0".to_vec();
        let entries = 2 + u16::from(compression.is_some());

        out.extend(8u32.to_le_bytes());

        for (index, (width, height)) in frames.iter().enumerate() {
            let here = out.len() as u32;

            out.extend(entries.to_le_bytes());

            for (tag, value) in [(256u16, width), (257, height)] {
                out.extend(tag.to_le_bytes());
                out.extend(4u16.to_le_bytes());
                out.extend(1u32.to_le_bytes());
                out.extend(value.to_le_bytes());
            }

            if let Some(compression) = compression {
                out.extend(259u16.to_le_bytes());
                out.extend(3u16.to_le_bytes());
                out.extend(1u32.to_le_bytes());
                out.extend(u32::from(compression).to_le_bytes());
            }

            let next = if index + 1 < frames.len() {
                here + 2 + u32::from(entries) * 12 + 4
            } else {
                0
            };

            out.extend(next.to_le_bytes());
        }

        out
    }

    fn reason(result: Result<Checked, ExtractFailure>) -> String {
        match result {
            Err(failure) => failure.input_reason().unwrap_or("other").to_owned(),
            Ok(checked) => format!("ok {}", checked.mime),
        }
    }

    #[test]
    fn a_pst_mailbox_is_refused_by_its_bytes_and_by_its_type() {
        assert_eq!(
            reason(check(b"!BDN\0\0\0\0", "application/octet-stream")),
            "unsupported_format"
        );
        assert_eq!(reason(check(b"anything", PST_MIME)), "unsupported_format");
    }

    #[test]
    fn an_email_over_the_cap_is_refused_and_a_small_one_passes() {
        let big = vec![b'a'; MAX_EMAIL_BYTES + 1];

        assert_eq!(reason(check(&big, "message/rfc822")), "email_too_large");
        assert_eq!(
            reason(check(b"From: a@b\r\n\r\nhi", "message/rfc822")),
            "ok message/rfc822"
        );
    }

    #[test]
    fn the_formats_are_told_from_the_bytes() {
        assert_eq!(sniff(&png(1, 1)), Sniffed::Allowed(ImageKind::Png));
        assert_eq!(sniff(&tiff(&[(1, 1)])), Sniffed::Allowed(ImageKind::Tiff));
        assert_eq!(
            sniff(b"\xff\xd8\xff\xe0"),
            Sniffed::Allowed(ImageKind::Jpeg)
        );
        assert_eq!(sniff(b"GIF89a"), Sniffed::OtherImage);
        assert_eq!(sniff(b"GIF8-bit art"), Sniffed::Unknown);
        let mut bmp = b"BM\x36\0\0\0\0\0\0\0\x36\0\0\0\x28\0\0\0".to_vec();

        bmp.resize(54, 0);

        assert_eq!(sniff(&bmp), Sniffed::OtherImage);
        assert_eq!(sniff(b"P6\n3 3\n255\n"), Sniffed::OtherImage);
        assert_eq!(sniff(b"II+\0\x08\0\0\0"), Sniffed::OtherImage);
        assert_eq!(sniff(b"\0\0\0\x18ftypheic"), Sniffed::OtherImage);
        assert_eq!(sniff(b"%PDF-1.7"), Sniffed::Unknown);
        assert_eq!(sniff(b""), Sniffed::Unknown);
    }

    #[test]
    fn the_pixel_count_is_read_from_the_header() {
        assert_eq!(png_size(&png(640, 480)), Some((640, 480)));
        // A SOF0 segment: precision, height, width.
        let jpeg = [
            &b"\xff\xd8\xff\xe0\x00\x04\0\0"[..],
            b"\xff\xc0\x00\x0b\x08\x01\xe0\x02\x80\x03",
        ]
        .concat();

        assert_eq!(jpeg_size(&jpeg), Some((640, 480)));

        let mut webp = b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0".to_vec();

        webp.extend([0x7f, 0x02, 0x00, 0xdf, 0x01, 0x00]);

        assert_eq!(webp_size(&webp), Some((640, 480)));
    }

    /// Text that starts like a rare image format is text.
    #[test]
    fn text_that_starts_like_an_image_format_is_not_one() {
        for text in [
            &b"BMW;Audi\n1;2\n"[..],
            b"BM",
            b"P2 is the second plan\n",
            b"P6\nis a name",
            b"Pa 3",
            b"GIFT shop;5\n",
        ] {
            let sniffed = sniff(text);

            assert_eq!(
                sniffed,
                Sniffed::Unknown,
                "{:?}",
                String::from_utf8_lossy(text)
            );
        }

        assert_eq!(reason(check(b"BMW;Audi\n1;2\n", "text/csv")), "ok text/csv");
        assert_eq!(
            reason(check(b"P2 is the second plan\n", "text/plain")),
            "ok text/plain"
        );
    }

    #[cfg(feature = "ocr")]
    #[test]
    fn an_image_over_the_pixel_bound_is_refused_before_decoding() {
        // 12,000 by 9,000 is 108 megapixels; the body has no pixel data at all.
        assert_eq!(
            reason(check(&png(12_000, 9_000), "image/png")),
            "image_too_large"
        );
        assert_eq!(
            reason(check(&png(10_000, 10_000), "image/png")),
            "ok image/png"
        );
        assert_eq!(
            reason(check(&png(u32::MAX, u32::MAX), "application/octet-stream")),
            "image_too_large"
        );
        assert_eq!(
            reason(check(&tiff(&[(100, 100), (12_000, 9_000)]), "image/tiff")),
            "image_too_large"
        );
    }

    #[cfg(feature = "ocr")]
    #[test]
    fn the_sniffed_type_replaces_the_declared_one_and_other_images_are_refused() {
        assert_eq!(
            reason(check(&png(8, 8), "application/octet-stream")),
            "ok image/png"
        );
        assert_eq!(reason(check(&png(8, 8), "text/plain")), "ok image/png");
        assert_eq!(
            reason(check(b"GIF89a\x01\0\x01\0", "image/gif")),
            "unsupported_format"
        );
        assert_eq!(
            reason(check(b"GIF89a\x01\0\x01\0", "application/octet-stream")),
            "unsupported_format"
        );
        assert_eq!(reason(check(b"not an image", "image/png")), "unreadable");
        assert_eq!(reason(check(&png(8, 8)[..10], "image/png")), "unreadable");
    }

    #[cfg(feature = "ocr")]
    #[test]
    fn a_tiff_counts_every_frame_and_ends_a_loop() {
        assert_eq!(
            reason(check(
                &tiff(&vec![(100, 100); MAX_IMAGE_FRAMES]),
                "image/tiff"
            )),
            "ok image/tiff"
        );
        assert_eq!(
            reason(check(
                &tiff(&vec![(100, 100); MAX_IMAGE_FRAMES + 1]),
                "image/tiff"
            )),
            "too_many_frames"
        );

        // The only directory points back at itself.
        let mut looped = tiff(&[(10, 10)]);
        let next_at = 8 + 2 + 24;

        looped[next_at..next_at + 4].copy_from_slice(&8u32.to_le_bytes());

        assert_eq!(reason(check(&looped, "image/tiff")), "unreadable");
        assert_eq!(
            reason(check(&tiff(&[(10, 10)])[..12], "image/tiff")),
            "unreadable"
        );
    }

    #[cfg(feature = "ocr")]
    #[test]
    fn a_tiff_with_jpeg_compression_is_refused_and_others_are_read() {
        for compression in [6, 7] {
            assert_eq!(
                reason(check(
                    &tiff_compressed(&[(1, 1)], Some(compression)),
                    "image/tiff"
                )),
                "unsupported_image"
            );
            // Any frame of the chain.
            assert_eq!(
                reason(check(
                    &tiff_compressed(&[(1, 1), (1, 1)], Some(compression)),
                    "image/tiff"
                )),
                "unsupported_image"
            );
        }

        for compression in [1, 5, 8] {
            assert_eq!(
                reason(check(
                    &tiff_compressed(&[(10, 10)], Some(compression)),
                    "image/tiff"
                )),
                "ok image/tiff"
            );
        }
    }

    #[cfg(feature = "ocr")]
    #[test]
    fn a_bmp_is_refused_whatever_its_reserved_bytes_hold() {
        let mut bmp = b"BM".to_vec();

        bmp.extend([0; 16]);
        bmp[6] = 1;
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());

        for mime in ["application/octet-stream", "image/bmp"] {
            assert_eq!(reason(check(&bmp, mime)), "unsupported_format", "{mime}");
        }
    }

    /// A big-endian one-frame TIFF whose `Compression` entry has the field type `kind` (1 BYTE,
    /// 3 SHORT, 4 LONG) and the value `compression`, left-justified in its four bytes as TIFF says.
    #[cfg(feature = "ocr")]
    fn tiff_big_endian(kind: u16, compression: u16) -> Vec<u8> {
        let mut out = b"MM\0*".to_vec();

        out.extend(8u32.to_be_bytes());
        out.extend(3u16.to_be_bytes());

        for (tag, kind, value) in [
            (256u16, 4u16, 1u32.to_be_bytes()),
            (257, 4, 1u32.to_be_bytes()),
        ] {
            out.extend(tag.to_be_bytes());
            out.extend(kind.to_be_bytes());
            out.extend(1u32.to_be_bytes());
            out.extend(value);
        }

        out.extend(259u16.to_be_bytes());
        out.extend(kind.to_be_bytes());
        out.extend(1u32.to_be_bytes());
        out.extend(match kind {
            1 => [compression as u8, 0, 0, 0],
            3 => [(compression >> 8) as u8, compression as u8, 0, 0],
            _ => u32::from(compression).to_be_bytes(),
        });
        out.extend(0u32.to_be_bytes());
        out
    }

    #[cfg(feature = "ocr")]
    #[test]
    fn a_big_endian_tiff_with_jpeg_compression_is_refused_whatever_the_field_type() {
        for kind in [1, 3, 4] {
            for compression in [6, 7] {
                assert_eq!(
                    reason(check(&tiff_big_endian(kind, compression), "image/tiff")),
                    "unsupported_image",
                    "type {kind}, compression {compression}"
                );
            }

            assert_eq!(
                reason(check(&tiff_big_endian(kind, 5), "image/tiff")),
                "ok image/tiff",
                "type {kind}"
            );
        }
    }
}
