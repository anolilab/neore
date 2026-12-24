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
            // Not awaited: this reader is one branch of a tee, and a branch's cancel settles only once the other branch (the caller's body) is cancelled too.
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
const readTextWithin = async (request: Request, maxBytes: number): Promise<string | null> => {
    const bytes = await readBodyWithin(request.body, maxBytes);

    return bytes === null ? null : new TextDecoder().decode(bytes);
};

/**
 * `request` with its body buffered, or `null` past `maxBytes`. For a route that
 * must answer 413 (not the 401 of {@link verifySignedRequest}'s own cap) before
 * it holds an unverified body whole.
 */
const requestWithin = async (request: Request, maxBytes: number): Promise<Request | null> => {
    const body = await readBodyWithin(request.body, maxBytes);

    return body === null ? null : new Request(request.url, { body, headers: request.headers, method: request.method });
};

/**
 * Verify a request signed by {@link signRequest} (or a service's twin of it):
 * the timestamp is inside {@link SERVICE_REQUEST_WINDOW_MS} and the signature
 * covers method, canonical path+query, timestamp and body hash. Reads the body
 * from a clone, so the caller can still consume it. With `maxBodyBytes`, a body
 * past that size is not verified (`false`) and never buffered whole; only the
 * caller that knows its payload's bound can set it.
 */
const verifySignedRequest = async (request: Request, secret: string, maxBodyBytes?: number): Promise<boolean> => {
    const signature = request.headers.get("X-Signature");
    const timestamp = request.headers.get("X-Timestamp");

    if (!signature || !timestamp || !DIGITS_ONLY.test(timestamp) || !isWithinWindow(Number(timestamp), SERVICE_REQUEST_WINDOW_MS)) {
        return false;
    }

    const body = maxBodyBytes === undefined ? await request.clone().arrayBuffer() : await readBodyWithin(request.clone().body, maxBodyBytes);

    if (body === null) {
        // Release the caller's branch so the cancelled clone can settle; the 401 follows at once.
        request.body?.cancel().catch(() => {});

        return false;
    }

    const bodyHash = await sha256Hex(body);
    const message = `${request.method}\n${canonicalPathAndQuery(request.url)}\n${timestamp}\n${bodyHash}`;

    return timingSafeEqual(signature, await hmacSha256Hex(secret, message));
};

export default signRequest;
export { canonicalPathAndQuery, readBodyWithin, readTextWithin, requestWithin, verifySignedRequest };
