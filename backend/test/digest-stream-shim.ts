/**
 * Node has no `crypto.DigestStream`, which the streaming store (`lunora/lib/staged-copy.ts`) hashes through. This is the part of it the
 * code uses: a writable whose `digest` is the SHA-256 of what was written. A getter, because the code reads it only after the stream has
 * been written and closed. Install it with `Object.defineProperty(crypto, "DigestStream", { configurable: true, value: DigestStreamShim })`.
 */
export const DigestStreamShim = function (algorithm: string) {
    const chunks: Uint8Array[] = [];
    const stream = new WritableStream<Uint8Array>({
        write(chunk) {
            chunks.push(chunk);
        },
    });

    Object.defineProperty(stream, "digest", { get: () => crypto.subtle.digest(algorithm, Buffer.concat(chunks)) });

    return stream;
};
