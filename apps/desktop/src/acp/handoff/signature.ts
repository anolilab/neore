/**
 * The signature of a commit is a run of random characters, which the secret detector takes for a secret in every signed commit. This takes the encoded lines of
 * one out of what is judged, only where git itself keeps a signature and only when they decode to one: anything else there is judged like the rest.
 */
const SIGNATURE_HEADERS = new Set(["gpgsig", "gpgsig-sha256", "mergetag"]);
const BEGIN = /^-----BEGIN (?<label>PGP SIGNATURE|SSH SIGNATURE|SIGNED MESSAGE)-----$/u;
const ENCODED = /^[\d+/=A-Za-z]{1,76}$/u;
const CHECKSUM = /^=[\d+/A-Za-z]{4}$/u;

const PGP_SIGNATURE_PACKET = 2;
const PGP_VERSIONS = new Set([3, 4, 5, 6]);
const SSH_MAGIC = "SSHSIG";
/** The public key, the namespace, a reserved field, the hash's name and the signature itself. */
const SSH_FIELDS = 5;
/** `signedData` of PKCS #7, as DER writes its name. */
const SIGNED_DATA = Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02]);

interface Span {
    /** Where the content begins, and the first byte after it. */
    from: number;
    to: number;
}

/** The content of the OpenPGP signature packet at `at` (RFC 9580, 4.2); a length of an unknown or open end is none. */
const pgpPacketAt = (bytes: Buffer, at: number): Span | undefined => {
    const header = bytes[at] ?? 0;
    const isNew = header >= 0xc0;

    if (header < 0x80 || at + 6 > bytes.length || (isNew ? header - 0xc0 : Math.floor((header - 0x80) / 4)) !== PGP_SIGNATURE_PACKET) {
        return undefined;
    }

    const first = bytes[at + 1] as number;
    let size: number;
    let from: number;

    if (isNew) {
        if (first < 192) {
            [from, size] = [at + 2, first];
        } else if (first < 224) {
            [from, size] = [at + 3, (first - 192) * 256 + (bytes[at + 2] ?? 0) + 192];
        } else if (first === 255) {
            [from, size] = [at + 6, bytes.readUInt32BE(at + 2)];
        } else {
            return undefined;
        }
    } else {
        const width = 2 ** (header % 4);

        if (width === 8) {
            return undefined;
        }

        [from, size] = [at + 1 + width, bytes.readUIntBE(at + 1, width)];
    }

    return size > 0 && from + size <= bytes.length ? { from, to: from + size } : undefined;
};

const isPgp = (bytes: Buffer): boolean => {
    let at = 0;

    while (at < bytes.length) {
        const packet = pgpPacketAt(bytes, at);

        if (packet === undefined || !PGP_VERSIONS.has(bytes[packet.from] ?? 0)) {
            return false;
        }

        at = packet.to;
    }

    return at > 0;
};

const isSsh = (bytes: Buffer): boolean => {
    let at = SSH_MAGIC.length + 4;

    if (bytes.length < at || bytes.toString("latin1", 0, SSH_MAGIC.length) !== SSH_MAGIC || bytes.readUInt32BE(SSH_MAGIC.length) !== 1) {
        return false;
    }

    for (let field = 0; field < SSH_FIELDS; field += 1) {
        if (at + 4 > bytes.length) {
            return false;
        }

        at += 4 + bytes.readUInt32BE(at);
    }

    return at === bytes.length;
};

/** One DER sequence that fills the bytes and names itself signed data. */
const isX509 = (bytes: Buffer): boolean => {
    const first = bytes[1] ?? 0;
    const width = first > 0x80 && first <= 0x84 ? first - 0x80 : 0;

    if (first === 0x80 || first > 0x84 || bytes[0] !== 0x30 || bytes.length < 2 + width + SIGNED_DATA.length) {
        return false;
    }

    const size = width === 0 ? first : bytes.readUIntBE(2, width);

    return 2 + width + size === bytes.length && bytes.subarray(2 + width, 2 + width + SIGNED_DATA.length).equals(SIGNED_DATA);
};

const IS_SIGNATURE: Readonly<Record<string, (bytes: Buffer) => boolean>> = { "PGP SIGNATURE": isPgp, "SIGNED MESSAGE": isX509, "SSH SIGNATURE": isSsh };

/** The encoded lines of the signature in `lines` (from its first mark to its last), by their place, and what they decode to. */
const signatureIn = (lines: ReadonlyArray<string>): { bytes: Buffer; encoded: Set<number> } | undefined => {
    const begin = lines.findIndex((line) => BEGIN.test(line));
    const label = BEGIN.exec(lines[begin] ?? "")?.groups?.label ?? "";
    const end = lines.indexOf(`-----END ${label}-----`, begin);

    if (begin === -1 || end === -1) {
        return undefined;
    }

    // Comments beside an OpenPGP signature end with an empty line. They are text, and judged as that.
    const blank = lines.indexOf("", begin);
    const start = (blank !== -1 && blank < end ? blank : begin) + 1;
    const body = lines.slice(start, end);
    const encodedLines = CHECKSUM.test(body.at(-1) ?? "") ? body.slice(0, -1) : body;
    const joined = encodedLines.join("");
    const bytes = Buffer.from(joined, "base64");

    // Encoded again it must be the same: `Buffer` reads over what is not base64.
    return encodedLines.every((line) => ENCODED.test(line)) && bytes.toString("base64").replaceAll("=", "") === joined.replaceAll("=", "") && IS_SIGNATURE[label]?.(bytes) === true
        ? { bytes, encoded: new Set(body.map((_line, index) => start + index)) }
        : undefined;
};

/**
 * A commit as it is judged: `text`, all of it but the encoded lines of its own signature and of the one of a tag it merged (`mergetag`), and `hidden`, those
 * lines and what they decode to, for the known shapes of a token only. A comment beside a signature stays in the text, and so does the whole message.
 */
export const withoutSignatures = (commit: Buffer): { hidden: string; text: Buffer } => {
    const whole = commit.toString("latin1");
    const headerEnd = whole.indexOf("\n\n");
    const lines = whole.slice(0, headerEnd).split("\n");
    const hidden: string[] = [];
    const kept: string[] = [];
    let at = 0;

    while (at < lines.length) {
        const name = (lines[at] as string).split(" ", 1)[0] as string;
        let next = at + 1;

        while (lines[next]?.startsWith(" ") === true) {
            next += 1;
        }

        const value = lines.slice(at, next);
        const signature = SIGNATURE_HEADERS.has(name) ? signatureIn(value.map((line, index) => line.slice(index === 0 ? name.length + 1 : 1))) : undefined;

        if (signature === undefined) {
            kept.push(...value);
        } else {
            const encoded = value.filter((_line, index) => signature.encoded.has(index)).map((line) => line.trim());

            hidden.push(encoded.join("\n"), encoded.join(""), signature.bytes.toString("latin1"));
            kept.push(...value.filter((_line, index) => !signature.encoded.has(index)));
        }

        at = next;
    }

    return { hidden: hidden.join("\n"), text: Buffer.from(kept.join("\n") + whole.slice(headerEnd), "latin1") };
};
