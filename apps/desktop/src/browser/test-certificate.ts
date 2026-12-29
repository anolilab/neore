/** Certificates for the tests, made on the spot: any name, any date, any strength, and no key in the repository. */
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";

/** DER wants the shortest form there is. */
const lengthOf = (size: number): number[] => {
    if (size < 0x80) {
        return [size];
    }

    return size < 0x1_00 ? [0x81, size] : [0x82, Math.floor(size / 256), size % 256];
};

const tlv = (tag: number, ...parts: Uint8Array[]): Buffer => {
    const body = Buffer.concat(parts);
    const size = body.length;

    return Buffer.concat([Buffer.from([tag, ...lengthOf(size)]), body]);
};

const sequence = (...parts: Uint8Array[]): Buffer => tlv(0x30, ...parts);
const hex = (text: string): Buffer => Buffer.from(text, "hex");

/** An RSA signature over each, whole. */
const ALGORITHMS = { sha1: hex("300d06092a864886f70d0101050500"), sha256: hex("300d06092a864886f70d01010b0500") };
const COMMON_NAME = hex("0603550403");
const ALT_NAMES = hex("0603551d11");

const nameOf = (name: string): Buffer => {
    const attribute = sequence(COMMON_NAME, tlv(0x0c, Buffer.from(name)));

    return sequence(tlv(0x31, attribute));
};

const altNamesOf = (entries: Buffer[]): Buffer => {
    const extension = sequence(ALT_NAMES, tlv(0x04, sequence(...entries)));

    return tlv(0xa3, sequence(extension));
};

const timeOf = (date: Date): Buffer => tlv(0x18, Buffer.from(`${date.toISOString().replaceAll(/[-:T]/gu, "").slice(0, 14)}Z`));

const DAY_MS = 24 * 60 * 60_000;

export interface CertificateWish {
    bits?: number;
    digest?: "sha1" | "sha256";
    from?: Date;
    /** The IPv4 addresses it is for. */
    ips?: string[];
    issuer?: string;
    names?: string[];
    subject?: string;
    to?: Date;
}

export interface TestCertificate {
    cert: string;
    key: string;
}

export const makeCertificate = (wish: CertificateWish = {}): TestCertificate => {
    const { bits = 2048, digest = "sha256", from = new Date(Date.now() - DAY_MS), ips = [], names = [], subject = "Test server", to = new Date(Date.now() + DAY_MS) } = wish;
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: bits });
    const altNames = [...names.map((name) => tlv(0x82, Buffer.from(name))), ...ips.map((ip) => tlv(0x87, Buffer.from(ip.split(".").map(Number))))];
    const extensions = altNames.length === 0 ? [] : [altNamesOf(altNames)];
    const serial = Buffer.concat([Buffer.from([1]), randomBytes(8)]);
    const body = sequence(
        hex("a003020102"),
        tlv(0x02, serial),
        ALGORITHMS[digest],
        nameOf(wish.issuer ?? subject),
        sequence(timeOf(from), timeOf(to)),
        nameOf(subject),
        publicKey.export({ format: "der", type: "spki" }),
        ...extensions,
    );
    const signature = tlv(0x03, Buffer.from([0]), sign(digest, body, privateKey));
    const der = sequence(body, ALGORITHMS[digest], signature);

    return {
        cert: `-----BEGIN CERTIFICATE-----\n${(der.toString("base64").match(/.{1,64}/gu) ?? []).join("\n")}\n-----END CERTIFICATE-----\n`,
        key: privateKey.export({ format: "pem", type: "pkcs8" }),
    };
};
