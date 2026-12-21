//! The specification the operating system's process container takes: one small FlatBuffer (file identifier `PSEC`) of the
//! documented schema. Written by hand for the few fields the spike uses, so the spike needs no FlatBuffers dependency. Nothing
//! here is Windows-specific: the bytes can be decoded anywhere with the schema's own compiler.
//!
//! Tables used (field slots in schema order): `ProcessSecurityEnvironment` 0 version (struct of two `u16`), 1 capabilities,
//! 2 disallow_win32k_system_calls, 3 ui_restrictions, 4 fs_read_write, 5 fs_read_only, 6 fs_deny, 7 network_policy,
//! 8 fs_enumerate, 9 services; `NetworkPolicy` 0 proxy, 1 egress, 2 allowed_appcontainer_peer, 3 ingress; `EndpointPolicy`
//! 0 default_action (`deny` is the default), 1 allow, 2 deny.

/// What the spike asks of the container.
#[derive(Default, Clone)]
pub struct Spec {
    pub minor: u16,
    pub read_write: Vec<String>,
    pub read_only: Vec<String>,
    pub deny: Vec<String>,
    pub enumerate: Vec<String>,
    /// Comma-separated capability names; none is the point of the spike.
    pub capabilities: Option<String>,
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

    /// Makes the unsigned offset stored at `field` lead to `target` (forward only).
    fn patch(&mut self, field: usize, target: usize) {
        assert!(target > field, "a FlatBuffers offset leads forward");

        self.0[field..field + 4].copy_from_slice(&((target - field) as u32).to_le_bytes());
    }

    /// A string: length, bytes, a terminator, padding to four bytes.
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
    fn string_vector(&mut self, items: &[String]) -> usize {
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

    /// A table with its vtable placed just before it. `fields` is `(slot, offset within the table, size)`; the table's
    /// bytes are written by the caller through `fill`, which receives the table's start.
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
                .find(|(s, _)| *s == slot)
                .map_or(0, |(_, offset)| *offset);

            self.u16(offset);
        }

        self.align(4);

        let table = self.here();

        self.i32((table - vtable) as i32);
        fill(self, table);

        // The table occupies exactly `size` bytes.
        while self.here() < table + size as usize {
            self.0.push(0);
        }

        table
    }
}

/// The bytes `CreateProcessSecurityEnvironment` takes.
pub fn encode(spec: &Spec) -> Vec<u8> {
    let mut buffer = Buffer(Vec::new());

    // The root offset and the file identifier; the root offset is patched last.
    buffer.u32(0);
    buffer.0.extend(b"PSEC");

    // Fields present in the root table, in layout order: the offsets are from the table's start.
    // 0..4 the soffset, 4..8 the version struct, then one `u32` offset per present field.
    let mut present: Vec<(usize, &'static str)> = vec![];

    if spec.capabilities.is_some() {
        present.push((1, "capabilities"));
    }

    if !spec.read_write.is_empty() {
        present.push((4, "read_write"));
    }

    if !spec.read_only.is_empty() {
        present.push((5, "read_only"));
    }

    if !spec.deny.is_empty() {
        present.push((6, "deny"));
    }

    present.push((7, "network"));

    if !spec.enumerate.is_empty() {
        present.push((8, "enumerate"));
    }

    let mut slots: Vec<(usize, u16)> = vec![(0, 4)];
    let mut offset = 8u16;

    for (slot, _) in &present {
        slots.push((*slot, offset));
        offset += 4;
    }

    let size = offset;
    let mut field_at: Vec<(&'static str, usize)> = Vec::new();
    let root = buffer.table(&slots, size, |buffer, table| {
        // The version: major 1, then the minor the system reports.
        buffer.u16(1);
        buffer.u16(spec.minor);

        for (index, (_, name)) in present.iter().enumerate() {
            field_at.push((name, table + 8 + index * 4));
            buffer.u32(0);
        }
    });

    buffer.0[0..4].copy_from_slice(&(root as u32).to_le_bytes());

    // The children come after the root table, so every offset leads forward.
    for (name, at) in field_at {
        let target = match name {
            "capabilities" => buffer.string(spec.capabilities.as_deref().unwrap_or("")),
            "read_write" => buffer.string_vector(&spec.read_write),
            "read_only" => buffer.string_vector(&spec.read_only),
            "deny" => buffer.string_vector(&spec.deny),
            "enumerate" => buffer.string_vector(&spec.enumerate),
            "network" => {
                // `NetworkPolicy` with one field, `egress`: an `EndpointPolicy` that is all defaults (deny by default).
                let network = buffer.table(&[(1, 4)], 8, |buffer, _| buffer.u32(0));
                let egress = buffer.table(&[], 4, |_, _| {});

                buffer.patch(network + 4, egress);

                network
            }
            _ => unreachable!("every present field is handled"),
        };

        buffer.patch(at, target);
    }

    buffer.0
}
