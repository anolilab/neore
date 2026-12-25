//! What the checks of a zip package share.

use std::io::Cursor;

use zip::ZipArchive;

/// Whether two of the entries that can be opened share bytes. Not
/// `has_overlapping_entries`: it fails as a whole on one unreadable header, where
/// xberg loses only that entry. The Word pass can skip on that; a check that read
/// the package would refuse the document.
///
/// Entries that share bytes make a small file decode them once for each, and the
/// Office and OpenDocument writers make none. Only the entry headers are read.
pub fn entries_share_data(archive: &mut ZipArchive<Cursor<&[u8]>>) -> bool {
    let mut ranges = Vec::with_capacity(archive.len());

    for index in 0..archive.len() {
        if let Ok(entry) = archive.by_index_raw(index)
            && let Some(data) = entry.data_start()
        {
            ranges.push((
                entry.header_start(),
                data.saturating_add(entry.compressed_size()),
            ));
        }
    }

    ranges.sort_unstable();
    ranges.windows(2).any(|pair| pair[1].0 < pair[0].1)
}
