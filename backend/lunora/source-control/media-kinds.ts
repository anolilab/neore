/**
 * What an upload on a Git host may be to be shown: a picture or a video a browser plays, told by its first bytes and not by what it
 * is called. An SVG is none: it can hold a script. Pure.
 */
const MIB = 1024 * 1024;

export const IMAGE_MAX_BYTES = 15 * MIB;
const VIDEO_MAX_BYTES = 100 * MIB;

/** The first bytes that tell every kind below. */
export const SIGNATURE_BYTES = 16;

const BY_EXTENSION: Readonly<Record<string, string>> = {
    avif: "image/avif",
    gif: "image/gif",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    m4v: "video/mp4",
    mov: "video/quicktime",
    mp4: "video/mp4",
    ogv: "video/ogg",
    png: "image/png",
    webm: "video/webm",
    webp: "image/webp",
};

const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCodePoint(...bytes.slice(from, to));

const startsWith = (bytes: Uint8Array, signature: ReadonlyArray<number>): boolean => signature.every((byte, index) => bytes[index] === byte);

/** The kind of a file by its first bytes, or `null` for one that is not shown. */
export const sniffMedia = (bytes: Uint8Array): string | null => {
    if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
        return "image/png";
    }

    if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
        return "image/jpeg";
    }

    if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
        return "video/webm";
    }

    const start = ascii(bytes, 0, 4);

    if (start === "GIF8") {
        return "image/gif";
    }

    if (start === "RIFF" && ascii(bytes, 8, 12) === "WEBP") {
        return "image/webp";
    }

    if (start === "OggS") {
        return "video/ogg";
    }

    if (ascii(bytes, 4, 8) !== "ftyp") {
        return null;
    }

    const brand = ascii(bytes, 8, 12);

    if (brand === "avif" || brand === "avis") {
        return "image/avif";
    }

    // HEIC and its like share the container, and no browser but one shows them.
    if (["heic", "heix", "mif1", "msf1"].includes(brand)) {
        return null;
    }

    return brand === "qt  " ? "video/quicktime" : "video/mp4";
};

/** The kind a file's name says, for a part from the middle of one, which has no signature. */
export const mediaByName = (name: string): string | null => BY_EXTENSION[name.slice(name.lastIndexOf(".") + 1).toLowerCase()] ?? null;

export const maxBytesOf = (type: string): number => (type.startsWith("video/") ? VIDEO_MAX_BYTES : IMAGE_MAX_BYTES);
