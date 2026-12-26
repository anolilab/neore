/** A key pair with a self-signed certificate, made at run time: Node makes no certificates itself, and a private key belongs in no repository. */
import { createSign, generateKeyPairSync } from "node:crypto";

const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
    const content = Buffer.concat(parts);

    if (content.length < 128) {
        return Buffer.concat([Buffer.from([tag, content.length]), content]);
    }

    const length = Buffer.from(content.length.toString(16).padStart(content.length > 255 ? 4 : 2, "0"), "hex");

    return Buffer.concat([Buffer.from([tag, 0x80 + length.length]), length, content]);
};

const SEQUENCE = 0x30;

/** `sha256WithRSAEncryption` (1.2.840.113549.1.1.11) and its empty parameters. */
const SHA256_WITH_RSA = der(SEQUENCE, der(0x06, Buffer.from("2a864886f70d01010b", "hex")), der(0x05));

const utcTime = (date: Date): Buffer => der(0x17, Buffer.from(`${date.toISOString().replaceAll(/[-:T]/gu, "").slice(2, 14)}Z`));

export const selfSigned = (commonName = "idp.test"): { certificate: string; privateKey: string } => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    // The common name attribute (2.5.4.3).
    const name = der(SEQUENCE, der(0x31, der(SEQUENCE, der(0x06, Buffer.from("550403", "hex")), der(0x0c, Buffer.from(commonName)))));
    const day = 24 * 60 * 60 * 1000;
    const body = der(
        SEQUENCE,
        der(0x02, Buffer.from([1])),
        SHA256_WITH_RSA,
        name,
        der(SEQUENCE, utcTime(new Date(Date.now() - day)), utcTime(new Date(Date.now() + day))),
        name,
        publicKey.export({ format: "der", type: "spki" }),
    );
    const signature = createSign("sha256").update(body).sign(privateKey);
    const certificate = der(SEQUENCE, body, SHA256_WITH_RSA, der(0x03, Buffer.from([0]), signature)).toString("base64");

    return { certificate, privateKey: String(privateKey.export({ format: "pem", type: "pkcs8" })) };
};
