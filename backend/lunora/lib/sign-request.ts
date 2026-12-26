/**
 * HMAC-SHA256 request signing for internal service-to-service calls.
 *
 * Signs: METHOD + "\n" + PATH_AND_QUERY + "\n" + TIMESTAMP + "\n" + SHA256(BODY)
 *
 * PATH_AND_QUERY is `pathname` (no query) or `pathname?canonical_query`, where
 * canonical_query is the searchParams sorted by key. This authenticates query
 * parameters so they can't be tampered with within the replay window. All
 * verifiers must reconstruct the same canonical form.
 *
 * Covers:
 *  - Authenticity: only the holder of the shared secret can produce a valid signature
 *  - Integrity:    body hash + query string are part of the signed message
 *  - Replay protection: timestamp is signed, receiver rejects requests older than 30 s
 *
 * Uses Web Crypto API (available globally in backend actions via Node.js 22+).
 */
import { compareStrings } from "./collections";
import { hmacSha256Hex, isWithinWindow, sha256Hex, timingSafeEqual } from "./crypto";

/**
 * How far a service request's `X-Timestamp` (ms) may be from now. Tighter than
 * the third-party webhook window (`SIGNED_REQUEST_WINDOW_MS`, `lib/crypto.ts`)
 * because both ends are ours; it must match the services' own verifiers.
 */
export const SERVICE_REQUEST_WINDOW_MS = 30_000;

const DIGITS_ONLY = /^\d+$/u;

/**
 * Build the canonical PATH_AND_QUERY component used in the signed message.
 * Receivers must compute the same value to validate.
 */
const canonicalPathAndQuery = (urlString: string): string => {
    const url = new URL(urlString);
    const params = [...url.searchParams.entries()].toSorted(([a], [b]) => compareStrings(a, b));
    const canonicalQuery = new URLSearchParams(params).toString();

    return canonicalQuery ? `${url.pathname}?${canonicalQuery}` : url.pathname;
};

/**
 * Signs an outgoing request and returns the headers to attach.
 * @example
 * ```ts
 * const sigHeaders = await signRequest("POST", url, fileBytes, secret);
 * await fetchWithDeadline(url, { method: "POST", headers: { ...sigHeaders, "Content-Type": mimeType }, body: fileBytes });
 * ```
 */
const signRequest = async (method: string, url: string, body: ArrayBuffer, secret: string): Promise<{ "X-Signature": string; "X-Timestamp": string }> => {
    const timestamp = Date.now().toString();
    const pathAndQuery = canonicalPathAndQuery(url);
    const bodyHash = await sha256Hex(body);
    const message = `${method}\n${pathAndQuery}\n${timestamp}\n${bodyHash}`;
    const signature = await hmacSha256Hex(secret, message);

    return { "X-Signature": signature, "X-Timestamp": timestamp };
};

/**
 * The body's bytes, or `null` once it runs past `maxBytes`. Counts as it
 * streams, so a body that lies about (or omits) its Content-Length is cut off at
 * the cap instead of being buffered whole.
 */
const readBodyWithin = async (body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> => {
    const reader = body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    while (reader) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        total += value.byteLength;

        if (total > maxBytes) {
            // Not awaited: a body that is one branch of a tee settles its cancel only once the other branch is cancelled too.
            reader.cancel().catch(() => {});

            return null;
        }

        chunks.push(value);
    }

    const bytes = new Uint8Array(total);
    let offset = 0;

    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }

    return bytes;
};

/** The body as text, decoded as `Request.text()` decodes it, or `null` past `maxBytes` (see {@link readBodyWithin}). */
const readTextWithin = async (message: { body: ReadableStream<Uint8Array> | null }, maxBytes: number): Promise<string | null> => {
    const bytes = await readBodyWithin(message.body, maxBytes);

    return bytes === null ? null : new TextDecoder().decode(bytes);
};

/** A signed request's body, or why it is refused: `too_large` is the caller's 413, `invalid` its 401. */
type SignedBody = { body: Uint8Array; status: "ok" } | { status: "invalid" } | { status: "too_large" };

/**
 * Read, once and never past `maxBytes`, a request signed by {@link signRequest}
 * (or a service's twin of it), and verify it: the timestamp is inside
 * {@link SERVICE_REQUEST_WINDOW_MS} and the signature covers method, canonical
 * path+query, timestamp and body hash. Without fresh signature headers the body
 * is not read at all. Only the caller knows its payload's bound, so it sets it.
 */
const readSignedBody = async (request: Request, secret: string, maxBytes: number): Promise<SignedBody> => {
    const signature = request.headers.get("X-Signature");
    const timestamp = request.headers.get("X-Timestamp");

    if (!signature || !timestamp || !DIGITS_ONLY.test(timestamp) || !isWithinWindow(Number(timestamp), SERVICE_REQUEST_WINDOW_MS)) {
        return { status: "invalid" };
    }

    const body = await readBodyWithin(request.body, maxBytes);

    if (body === null) {
        return { status: "too_large" };
    }

    const bodyHash = await sha256Hex(body);
    const message = `${request.method}\n${canonicalPathAndQuery(request.url)}\n${timestamp}\n${bodyHash}`;

    return timingSafeEqual(signature, await hmacSha256Hex(secret, message)) ? { body, status: "ok" } : { status: "invalid" };
};

export default signRequest;
export { canonicalPathAndQuery, readBodyWithin, readSignedBody, readTextWithin };
