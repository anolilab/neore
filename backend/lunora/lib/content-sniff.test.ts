import { describe, expect, it } from "vitest";

import { contentMatchesType } from "./content-sniff";

const bytes = (...values: (number | string)[]): Uint8Array =>
    new Uint8Array(values.flatMap((value) => (typeof value === "string" ? [...value].map((character) => character.codePointAt(0) ?? 0) : [value])));

/**
 * The start of an OpenDocument or EPUB file: a zip whose first entry is the stored file named `name` (`mimetype`), holding `type`.
 * `extraLength` is the entry's extra field, and `size` the uncompressed size its header declares (by default the type's length).
 */
const mimetypeZip = (
    type: string,
    { extraLength = 0, name = "mimetype", size = type.length }: { extraLength?: number; name?: string; size?: number } = {},
): Uint8Array => {
    const header = new Uint8Array(30);
    const view = new DataView(header.buffer);

    header.set([0x50, 0x4b, 3, 4, 20], 0);
    view.setUint32(18, size, true);
    view.setUint32(22, size, true);
    view.setUint16(26, name.length, true);
    view.setUint16(28, extraLength, true);

    return new Uint8Array([...header, ...bytes(name), ...new Uint8Array(extraLength), ...bytes(type)]);
};

const wav = (sampleRate: number, bits: number): Uint8Array => {
    const header = bytes("RIFF", 0, 0, 0, 0, "WAVEfmt ", 16, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, bits / 8, 0, bits, 0, "data", 0, 0, 0, 0);

    new DataView(header.buffer).setUint32(24, sampleRate, true);

    return header;
};

describe(contentMatchesType, () => {
    it.each([
        ["application/pdf", bytes("%PDF-1.7\n")],
        ["image/png", bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0)],
        ["image/jpeg", bytes(0xff, 0xd8, 0xff, 0xe0)],
        ["image/gif", bytes("GIF89a")],
        ["image/webp", bytes("RIFF", 0, 0, 0, 0, "WEBPVP8 ")],
        ["audio/wav", wav(16_000, 16)],
        ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes("PK", 3, 4, 20)],
        ["application/msword", bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)],
        ["text/plain", bytes("hello world")],
        ["text/plain", bytes(0xff, 0xfe, "h", 0, "i", 0)],
        ["application/json; charset=utf-8", bytes('{"a":1}')],
        ["application/vnd.oasis.opendocument.text", mimetypeZip("application/vnd.oasis.opendocument.text")],
        ["application/vnd.oasis.opendocument.spreadsheet", mimetypeZip("application/vnd.oasis.opendocument.spreadsheet")],
        ["application/vnd.oasis.opendocument.presentation", mimetypeZip("application/vnd.oasis.opendocument.presentation")],
        ["application/epub+zip", mimetypeZip("application/epub+zip")],
        // An extra field on the entry moves the type along.
        ["application/epub+zip", mimetypeZip("application/epub+zip", { extraLength: 4 })],
        // Info-ZIP writes a 28-byte extra field on the entry.
        ["application/epub+zip", mimetypeZip("application/epub+zip", { extraLength: 28 })],
        ["application/rtf", bytes(String.raw`{\rtf1\ansi\deff0 hello}`)],
        ["text/csv", bytes("name,age\nAda,36\n")],
        ["text/csv; charset=utf-8", bytes("name,age\n")],
        ["text/tab-separated-values", bytes("name\tage\nAda\t36\n")],
        ["text/csv", bytes(0xff, 0xfe, "a", 0, ",", 0, "b", 0)],
        // No rule for the type: passes.
        ["application/x-unknown", bytes(0, 1, 2)],
    ])("accepts %s that starts like one", (type, head) => {
        expect(contentMatchesType(head, type)).toBe(true);
    });

    it.each([
        ["application/pdf", bytes("<html><script>")],
        ["image/png", bytes("%PDF-1.7")],
        ["image/jpeg", bytes("GIF89a")],
        ["image/webp", bytes("RIFF", 0, 0, 0, 0, "AVI ")],
        ["audio/wav", bytes("RIFF", 0, 0, 0, 0, "WEBPVP8 ")],
        // Eight minutes of this would pass the size limit of a two-minute note.
        ["audio/wav", wav(8000, 8)],
        ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes("%PDF")],
        ["text/plain", bytes(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a, 0)],
        ["image/svg+xml", bytes("<svg", 0)],
        ["application/pdf", bytes()],
        ["application/vnd.oasis.opendocument.text", bytes("%PDF-1.7")],
        // Any other zip is not an OpenDocument or EPUB file, nor is one of the other kind.
        ["application/vnd.oasis.opendocument.text", bytes("PK", 3, 4, 20)],
        ["application/epub+zip", bytes("PK", 3, 4, 20)],
        ["application/vnd.oasis.opendocument.text", mimetypeZip("application/epub+zip")],
        ["application/epub+zip", mimetypeZip("application/vnd.oasis.opendocument.text")],
        ["application/vnd.oasis.opendocument.spreadsheet", mimetypeZip("application/vnd.oasis.opendocument.text")],
        ["application/epub+zip", mimetypeZip("application/epub+zi")],
        // A template starts with its base type's name but is another type, and a longer entry name is no `mimetype`.
        ["application/vnd.oasis.opendocument.text", mimetypeZip("application/vnd.oasis.opendocument.text-template")],
        ["application/vnd.oasis.opendocument.spreadsheet", mimetypeZip("application/vnd.oasis.opendocument.spreadsheet-template")],
        ["application/epub+zip", mimetypeZip("application/epub+zip", { name: "mimetypeapplication/epub+zip", size: 0 })],
        ["application/epub+zip", mimetypeZip("application/epub+zip", { size: 99 })],
        ["application/vnd.oasis.opendocument.spreadsheet", bytes(String.raw`{\rtf1`)],
        ["application/vnd.oasis.opendocument.presentation", bytes()],
        ["application/epub+zip", bytes("<html>")],
        ["application/rtf", bytes("PK", 3, 4)],
        ["application/rtf", bytes(String.raw`hello {\rtf1}`)],
        ["application/rtf", bytes()],
        ["text/csv", bytes("PK", 3, 4, 0)],
        ["text/tab-separated-values", bytes("a", 0, "b")],
    ])("refuses %s whose bytes are something else", (type, head) => {
        expect(contentMatchesType(head, type)).toBe(false);
    });
});
