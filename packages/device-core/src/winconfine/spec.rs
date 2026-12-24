//! The specification the operating system's process container takes (Tier A): one small FlatBuffer with the file identifier
//! `PSEC`, built here by hand.
//!
//! **Why by hand.** The container asks for a handful of fields: a version, three lists of folders, one network table. A
//! FlatBuffers library or a generated reader is a dependency and a build step for under two hundred lines of layout, and
//! nothing else in this crate reads or writes the format. The layout was checked against the schema's own compiler (the
//! bytes decode to the same lists), and [`decode`] reads them back so a unit test pins every field on every platform.
//!
//! **The format** (little endian; every offset is an unsigned 32-bit distance from where it is stored to what it names, and
//! points forward):
//!
//! ```text
//! 0   u32   offset of the root table, from byte 0
//! 4   "PSEC" the file identifier
//! ..  vtable of the root: u16 vtable size, u16 table size, u16 per field slot (offset inside the table, 0 = absent)
//! ..  root table: i32 distance back to its vtable, then the fields below
//! ```
//!
//! Root table `ProcessSecurityEnvironment`, by slot: 0 `version`, a struct of two `u16` (major, minor) stored inline; 1
//! `capabilities` (string); 2 `disallow_win32k_system_calls`; 3 `ui_restrictions`; 4 `fs_read_write`, 5 `fs_read_only`, 6
//! `fs_deny` (vectors of strings: a `u32` count, one offset per string, then the strings, each a `u32` length, its bytes and a
//! terminating zero, padded to four bytes); 7 `network_policy`; 8 `fs_enumerate`; 9 `services`. Only slots 0, 4, 5, 6 and 7
//! are written.
//!
//! `NetworkPolicy` slot 1 is `egress`, an `EndpointPolicy` whose slot 0 `default_action` is a byte, `deny` (0) the default
//! and `allow` (1). An egress table with no field set denies every outbound connection and name lookup (measured); one with
//! `allow` is the tier "everything", which the person's setting must ask for.
//!
//! The decoder is for the tests; the product never reads a specification back.

/// What the container is asked for.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Spec {
    /// The highest minor version of specification 1 the system reports (the fields used here exist in 1.0).
    pub minor: u16,
    /// Folders a process may read and change.
    pub read_write: Vec<String>,
    /// Folders a process may only read.
    pub read_only: Vec<String>,
    /// Paths that are refused whatever the lists above say: the files with several names and the links of the approved
    /// folders, which the container's path rule cannot see through.
    pub deny: Vec<String>,
    /// Outbound network: `false` denies everything (the default tier), `true` allows it.
    pub network_allowed: bool,
}

struct Buffer(Vec<u8>);

impl Buffer {
    fn align(&mut self, to: usize) {
        while !self.0.len().is_multiple_of(to) {
            self.0.push(0);
        }
    }

    fn here(&self) -> usize {
        self.0.len()
    }

    fn u16(&mut self, value: u16) {
        self.0.extend(value.to_le_bytes());
    }

    fn u32(&mut self, value: u32) {
        self.0.extend(value.to_le_bytes());
    }

    fn i32(&mut self, value: i32) {
        self.0.extend(value.to_le_bytes());
    }

    /// Makes the offset stored at `field` lead to `target`, which must come later in the buffer.
    fn patch(&mut self, field: usize, target: usize) {
        debug_assert!(target > field, "a FlatBuffers offset leads forward");

        self.0[field..field + 4].copy_from_slice(&((target - field) as u32).to_le_bytes());
    }

    /// A string: its length, its bytes, a terminating zero, padding to four bytes.
    fn string(&mut self, text: &str) -> usize {
        self.align(4);

        let at = self.here();

        self.u32(text.len() as u32);
        self.0.extend(text.as_bytes());
        self.0.push(0);
        self.align(4);

        at
    }

    /// A vector of strings: the count, one offset per string, then the strings.
    fn strings(&mut self, items: &[String]) -> usize {
        self.align(4);

        let at = self.here();

        self.u32(items.len() as u32);

        let slots = self.here();

        for _ in items {
            self.u32(0);
        }

        for (index, item) in items.iter().enumerate() {
            let target = self.string(item);

            self.patch(slots + index * 4, target);
        }

        at
    }

    /// A table with its vtable just before it. `slots` is `(slot, offset of the field inside the table)`, `size` the
    /// table's size in bytes; `fill` writes the fields after the table's leading offset and receives the table's start.
    fn table(
        &mut self,
        slots: &[(usize, u16)],
        size: u16,
        fill: impl FnOnce(&mut Buffer, usize),
    ) -> usize {
        self.align(4);

        let count = slots.iter().map(|(slot, _)| slot + 1).max().unwrap_or(0);
        let vtable = self.here();

        self.u16((4 + 2 * count) as u16);
        self.u16(size);

        for slot in 0..count {
            let offset = slots
                .iter()
                .find(|(candidate, _)| *candidate == slot)
                .map_or(0, |(_, offset)| *offset);

            self.u16(offset);
        }

        self.align(4);

        let table = self.here();

        self.i32((table - vtable) as i32);
        fill(self, table);

        while self.here() < table + size as usize {
            self.0.push(0);
        }

        table
    }
}

/// The bytes `CreateProcessSecurityEnvironment` takes for `spec`.
pub fn encode(spec: &Spec) -> Vec<u8> {
    /// A field of the root table after the version: what it holds, written after the root so every offset leads forward.
    enum Field<'a> {
        Strings(&'a [String]),
        Network(bool),
    }

    let mut buffer = Buffer(Vec::new());

    // The root offset (patched last) and the file identifier.
    buffer.u32(0);
    buffer.0.extend(b"PSEC");

    // The fields present after the version, by slot, in layout order. An empty list is left out, not written empty.
    let fields: Vec<(usize, Field)> =
        [(4, &spec.read_write), (5, &spec.read_only), (6, &spec.deny)]
            .into_iter()
            .filter(|(_, list)| !list.is_empty())
            .map(|(slot, list)| (slot, Field::Strings(list)))
            .chain([(7, Field::Network(spec.network_allowed))])
            .collect();

    // The version struct is at table offset 4, then one 4-byte offset per present field.
    let mut slots: Vec<(usize, u16)> = vec![(0, 4)];
    let mut offset = 8u16;

    for (slot, _) in &fields {
        slots.push((*slot, offset));
        offset += 4;
    }

    let mut offsets: Vec<usize> = Vec::new();
    let root = buffer.table(&slots, offset, |buffer, table| {
        buffer.u16(1);
        buffer.u16(spec.minor);

        for index in 0..fields.len() {
            offsets.push(table + 8 + index * 4);
            buffer.u32(0);
        }
    });

    buffer.0[0..4].copy_from_slice(&(root as u32).to_le_bytes());

    // Everything the root points at comes after it, so every offset leads forward.
    for ((_, field), at) in fields.iter().zip(offsets) {
        let target = match field {
            Field::Strings(list) => buffer.strings(list),
            Field::Network(allowed) => {
                // `NetworkPolicy` with one field, `egress` (slot 1), an `EndpointPolicy`: all defaults is "deny"; with
                // `default_action` (slot 0, a byte) set to 1 it is "allow".
                let network = buffer.table(&[(1, 4)], 8, |buffer, _| buffer.u32(0));
                let egress = if *allowed {
                    buffer.table(&[(0, 4)], 8, |buffer, _| buffer.0.push(1))
                } else {
                    buffer.table(&[], 4, |_, _| {})
                };

                buffer.patch(network + 4, egress);

                network
            }
        };

        buffer.patch(at, target);
    }

    buffer.0
}

/// The reader of the tests: `bytes` back as the [`Spec`] they describe, or why they are not one this module wrote.
#[cfg(test)]
pub fn decode(bytes: &[u8]) -> Result<Spec, String> {
    fn u16_at(bytes: &[u8], at: usize) -> Result<u16, String> {
        bytes
            .get(at..at + 2)
            .map(|slice| u16::from_le_bytes([slice[0], slice[1]]))
            .ok_or_else(|| format!("read past the end at {at}"))
    }

    fn u32_at(bytes: &[u8], at: usize) -> Result<u32, String> {
        bytes
            .get(at..at + 4)
            .map(|slice| u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
            .ok_or_else(|| format!("read past the end at {at}"))
    }

    /// Where field `slot` of the table at `table` lives, `None` when the table does not carry it.
    fn field(bytes: &[u8], table: usize, slot: usize) -> Result<Option<usize>, String> {
        let back = u32_at(bytes, table)? as i32;
        let vtable = (table as i64 - back as i64) as usize;
        let size = u16_at(bytes, vtable)? as usize;
        let entry = 4 + 2 * slot;

        if entry + 2 > size {
            return Ok(None);
        }

        Ok(match u16_at(bytes, vtable + entry)? {
            0 => None,
            offset => Some(table + offset as usize),
        })
    }

    fn follow(bytes: &[u8], at: usize) -> Result<usize, String> {
        Ok(at + u32_at(bytes, at)? as usize)
    }

    fn string(bytes: &[u8], at: usize) -> Result<String, String> {
        let start = follow(bytes, at)?;
        let length = u32_at(bytes, start)? as usize;
        let text = bytes
            .get(start + 4..start + 4 + length)
            .ok_or("a string runs past the end")?;

        if bytes.get(start + 4 + length) != Some(&0) {
            return Err("a string has no terminating zero".into());
        }

        String::from_utf8(text.to_vec()).map_err(|error| error.to_string())
    }

    fn strings(bytes: &[u8], table: usize, slot: usize) -> Result<Vec<String>, String> {
        let Some(at) = field(bytes, table, slot)? else {
            return Ok(Vec::new());
        };
        let vector = follow(bytes, at)?;
        let count = u32_at(bytes, vector)? as usize;

        (0..count)
            .map(|index| string(bytes, vector + 4 + index * 4))
            .collect()
    }

    if bytes.get(4..8) != Some(b"PSEC") {
        return Err("the file identifier is not PSEC".into());
    }

    let root = u32_at(bytes, 0)? as usize;
    let version = field(bytes, root, 0)?.ok_or("no version")?;

    if u16_at(bytes, version)? != 1 {
        return Err("the major version is not 1".into());
    }

    let minor = u16_at(bytes, version + 2)?;
    let network = field(bytes, root, 7)?.ok_or("no network policy")?;
    let network = follow(bytes, network)?;
    let egress = match field(bytes, network, 1)? {
        Some(at) => follow(bytes, at)?,
        None => return Err("no egress policy".into()),
    };
    let network_allowed = match field(bytes, egress, 0)? {
        Some(at) => bytes.get(at).copied().ok_or("no default action")? == 1,
        None => false,
    };

    Ok(Spec {
        minor,
        read_write: strings(bytes, root, 4)?,
        read_only: strings(bytes, root, 5)?,
        deny: strings(bytes, root, 6)?,
        network_allowed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Spec {
        Spec {
            minor: 2,
            read_write: vec![
                r"C:\work\project".into(),
                r"C:\Users\someone\Temp\run-1".into(),
            ],
            read_only: vec![r"C:\Users\someone\.cargo\bin".into()],
            deny: vec![
                r"C:\work\project\linked.txt".into(),
                r"C:\work\project\junction".into(),
            ],
            network_allowed: false,
        }
    }

    #[test]
    fn a_specification_decodes_back_to_what_was_encoded() {
        let spec = sample();

        assert_eq!(decode(&encode(&spec)).unwrap(), spec);
    }

    #[test]
    fn the_header_is_the_root_offset_and_the_identifier() {
        let bytes = encode(&sample());

        assert_eq!(&bytes[4..8], b"PSEC");
        // The root table lies inside the buffer and on a four-byte boundary.
        let root = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;

        assert!(root > 8 && root < bytes.len() && root.is_multiple_of(4));
    }

    #[test]
    fn the_network_is_denied_unless_the_specification_allows_it() {
        let denied = decode(&encode(&sample())).unwrap();
        let allowed = decode(&encode(&Spec {
            network_allowed: true,
            ..sample()
        }))
        .unwrap();

        assert!(!denied.network_allowed);
        assert!(allowed.network_allowed);
        // Nothing else changes with the network.
        assert_eq!(
            Spec {
                network_allowed: false,
                ..allowed
            },
            denied
        );
    }

    #[test]
    fn empty_lists_are_left_out_and_come_back_empty() {
        let spec = Spec {
            minor: 0,
            ..Spec::default()
        };

        assert_eq!(decode(&encode(&spec)).unwrap(), spec);
    }

    #[test]
    fn names_that_are_not_plain_ascii_and_odd_lengths_survive() {
        // Lengths 1, 2, 3 and 4 of the text exercise every padding; the rest are non-ASCII.
        let spec = Spec {
            minor: 1,
            read_write: [
                "a",
                "ab",
                "abc",
                "abcd",
                "Ordner/Übung",
                "ディレクトリ",
                "📁",
            ]
            .map(String::from)
            .to_vec(),
            read_only: Vec::new(),
            deny: vec!["z".into()],
            network_allowed: true,
        };

        assert_eq!(decode(&encode(&spec)).unwrap(), spec);
    }

    #[test]
    fn a_long_deny_list_round_trips_in_order() {
        let spec = Spec {
            minor: 2,
            deny: (0..5000)
                .map(|index| format!(r"C:\w\f{index}.txt"))
                .collect(),
            ..Spec::default()
        };

        assert_eq!(decode(&encode(&spec)).unwrap().deny, spec.deny);
    }

    #[test]
    fn bytes_that_are_not_a_specification_are_refused() {
        assert!(decode(b"").is_err());
        assert!(decode(b"\x08\0\0\0XXXX\0\0\0\0").is_err());

        let mut bytes = encode(&sample());

        // A version with another major number is not read.
        let root = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;

        bytes[root + 4] = 9;
        assert!(decode(&bytes).is_err());
    }
}
