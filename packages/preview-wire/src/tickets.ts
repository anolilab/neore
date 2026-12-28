/**
 * The tickets of a shared port preview. The backend signs one for the computer (to connect) or for a viewer (to look), the relay redeems it once
 * within 30 seconds. The relay never asks the backend anything, so a ticket holds all it needs to know.
 *
 * `base64url(JSON) + "." + base64url(HMAC-SHA256(key, "neore-preview:ticket:v1\n" + base64url(JSON)))`
 */

export const TICKET_MS = 30_000;

export interface Ticket {
    /** When it stops being good, in milliseconds. */
    expiresAt: number;
    kind: "tunnel" | "viewer";
    /** Makes it good once. */
    nonce: string;
    share: string;
    /** Whose it is: the device's id for a tunnel, the owner's hash for a viewer. */
    subject: string;
}

const SHARE_ID = /^[a-z2-7]{26}$/u;
const PLAIN = /^[\w-]{1,128}$/u;
const DOMAIN = "neore-preview:ticket:v1\n";
const MAX_TICKET_CHARS = 2048;
/** RFC 4648 base32 in lower case: a share id is a DNS label. */
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

const encoder = new TextEncoder();

const toBase64Url = (bytes: Uint8Array): string =>
    btoa(String.fromCodePoint(...bytes))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");

const BASE64_URL = /^[\w-]+$/u;

const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> | undefined => {
    if (!BASE64_URL.test(text)) {
        return undefined;
    }

    try {
        return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.codePointAt(0) ?? 0);
    } catch {
        return undefined;
    }
};

/** For what must be a word of ours: an id or a hash, never text with a meaning of its own. */
export const isPlainWord = (value: unknown): value is string => typeof value === "string" && PLAIN.test(value);

const importKey = async (secret: string): Promise<CryptoKey> => {
    if (secret.length < 32) {
        throw new Error("The preview ticket key must have at least 32 characters.");
    }

    return await crypto.subtle.importKey("raw", encoder.encode(secret), { hash: "SHA-256", name: "HMAC" }, false, ["sign", "verify"]);
};

export const isShareId = (value: unknown): value is string => typeof value === "string" && SHARE_ID.test(value);

/** 128 random bits as a DNS label. */
export const createShareId = (): string => {
    const bytes = crypto.getRandomValues(new Uint8Array(17));
    let bits = "";

    for (const byte of bytes) {
        bits += byte.toString(2).padStart(8, "0");
    }

    return Array.from({ length: 26 }, (_, index) => BASE32[Number.parseInt(bits.slice(index * 5, index * 5 + 5), 2)]).join("");
};

const VIEWER_DOMAIN = "neore-preview:viewer:v1\n";

/**
 * What a viewer's browser keeps for one share: a random word with the relay's signature for that share. The signature lets the relay turn a
 * stranger away without asking the share; the share knows the word itself.
 */
export const mintViewer = async (secret: string, share: string): Promise<string> => {
    const word = toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
    const signature = await crypto.subtle.sign("HMAC", await importKey(secret), encoder.encode(`${VIEWER_DOMAIN}${share}\n${word}`));

    return `${word}.${toBase64Url(new Uint8Array(signature))}`;
};

export const isViewer = async (secret: string, share: string, text: string): Promise<boolean> => {
    const [word = "", signature = "", ...rest] = text.length > 200 ? [] : text.split(".");
    const signed = fromBase64Url(signature);

    return (
        rest.length === 0 &&
        isPlainWord(word) &&
        signed !== undefined &&
        (await crypto.subtle.verify("HMAC", await importKey(secret), signed, encoder.encode(`${VIEWER_DOMAIN}${share}\n${word}`)))
    );
};

export const mintTicket = async (secret: string, ticket: Pick<Ticket, "kind" | "share" | "subject">, now: number): Promise<string> => {
    const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const body = toBase64Url(encoder.encode(JSON.stringify({ ...ticket, expiresAt: now + TICKET_MS, nonce })));
    const signature = await crypto.subtle.sign("HMAC", await importKey(secret), encoder.encode(DOMAIN + body));

    return `${body}.${toBase64Url(new Uint8Array(signature))}`;
};

/** The ticket, when the backend signed it for this share and kind and it is still good. Whether it was used before is the share's to know. */
export const readTicket = async (secret: string, text: string, expected: { kind: Ticket["kind"]; share: string }, now: number): Promise<Ticket | undefined> => {
    const [body, signature, ...rest] = text.length > MAX_TICKET_CHARS ? [] : text.split(".");
    const signed = signature === undefined ? undefined : fromBase64Url(signature);

    if (body === undefined || signed === undefined || rest.length > 0) {
        return undefined;
    }

    if (!(await crypto.subtle.verify("HMAC", await importKey(secret), signed, encoder.encode(DOMAIN + body)))) {
        return undefined;
    }

    const { expiresAt, kind, nonce, share, subject } = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as Ticket;
    // A ticket from further ahead than one lives is not one the backend made just now.
    const isLive = expiresAt > now && expiresAt <= now + 2 * TICKET_MS;

    if (!isLive || kind !== expected.kind || share !== expected.share || !isPlainWord(nonce) || !isPlainWord(subject)) {
        return undefined;
    }

    return { expiresAt, kind, nonce, share, subject };
};
