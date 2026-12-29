/**
 * The address a request came from, when one of our own Workers stands between the person and the backend.
 *
 * `<sent at, ms>,<address>,<hex HMAC-SHA256(key, "neore-client-address:v1\n" + sent at + "\n" + address + "\n" + method + "\n" + path)>`
 */

/** Set by our own Workers only. {@link withClientAddress} replaces what a caller sent under this name. */
export const CLIENT_ADDRESS_HEADER = "x-neore-client-address";

/** How far the time in the header may be from now. Both ends are ours, and the header is made for one request. */
export const CLIENT_ADDRESS_WINDOW_MS = 60_000;

/** What Cloudflare writes in `cf-connecting-ip` for a request any Worker of another zone makes, whoever's Worker it is. It names nobody. */
// eslint-disable-next-line sonarjs/no-hardcoded-ip -- the one address Cloudflare writes for a request between zones; it is compared with, never connected to
export const WORKERS_ADDRESS = "2a06:98c0:3600::103";

/** Where Cloudflare writes the address it was called from. */
const EDGE_ADDRESS_HEADER = "cf-connecting-ip";

/** A Worker that calls another one of its zone hands this on as that one's `cf-connecting-ip`: it must not be the caller's own word. */
const FORWARDED_ADDRESS_HEADER = "x-real-ip";

const DOMAIN = "neore-client-address:v1\n";
/** Letters, digits and the separators of either family: nothing a caller could break the header's own format with. */
const ADDRESS = /^[\d.:a-f]{2,45}$/iu;
const HEADER = /^(\d{13}),([\d.:a-f]{2,45}),([\da-f]{64})$/iu;

const encoder = new TextEncoder();

const toHex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const fromHex = (text: string): Uint8Array<ArrayBuffer> =>
    Uint8Array.from({ length: text.length / 2 }, (_, index) => Number.parseInt(text.slice(index * 2, index * 2 + 2), 16));

const importKey = async (secret: string, usage: "sign" | "verify"): Promise<CryptoKey> =>
    await crypto.subtle.importKey("raw", encoder.encode(secret), { hash: "SHA-256", name: "HMAC" }, false, [usage]);

const messageOf = (sentAt: string, address: string, method: string, url: string): Uint8Array<ArrayBuffer> =>
    encoder.encode(`${DOMAIN}${sentAt}\n${address}\n${method.toUpperCase()}\n${new URL(url).pathname}`);

/** The signing key, from the secret the backend and the gateway share: whoever holds the key alone can sign addresses and nothing else. */
export const clientAddressKey = async (secret: string): Promise<string> =>
    toHex(await crypto.subtle.sign("HMAC", await importKey(secret.trim(), "sign"), encoder.encode(`${DOMAIN}key`)));

/** The address Cloudflare saw this request come from, or `null`: there is none in development, and another Worker's says nothing. */
export const edgeAddressOf = (headers: Headers): string | null => {
    const address = headers.get(EDGE_ADDRESS_HEADER);

    return address !== null && ADDRESS.test(address) && address.toLowerCase() !== WORKERS_ADDRESS ? address : null;
};

/**
 * `headers` as our Worker sends them on in the person's place: with the address the Worker itself was called from, signed for this request.
 * Without a key or an address nothing is said of it, and what the caller claimed is dropped either way.
 */
export const withClientAddress = async (
    headers: ConstructorParameters<typeof Headers>[0],
    request: { address: string | null; key: string | undefined; method: string; now?: number; url: string },
): Promise<Headers> => {
    const { address, key, method, now = Date.now(), url } = request;
    const sent = new Headers(headers);

    sent.delete(CLIENT_ADDRESS_HEADER);
    sent.delete(FORWARDED_ADDRESS_HEADER);

    if (key && address !== null && ADDRESS.test(address)) {
        const signature = await crypto.subtle.sign("HMAC", await importKey(key, "sign"), messageOf(String(now), address, method, url));

        sent.set(CLIENT_ADDRESS_HEADER, `${now},${address},${toHex(signature)}`);
    }

    return sent;
};

/**
 * The address the person's request came from. A signed header decides alone: one that does not hold is not somebody's direct request, so it
 * names nobody rather than the Worker that sent it. `null`: it cannot be known.
 */
export const readClientAddress = async (
    request: Pick<Request, "headers" | "method" | "url">,
    key: string,
    now: number = Date.now(),
): Promise<string | null> => {
    const header = request.headers.get(CLIENT_ADDRESS_HEADER);

    if (header === null) {
        return edgeAddressOf(request.headers);
    }

    const [, sentAt, address, signature] = HEADER.exec(header) ?? [];

    // eslint-disable-next-line sonarjs/no-inverted-boolean-check, unicorn/no-negated-comparison -- written `!(a <= b)` so that a `sentAt` that is not a number (NaN) is refused, which `a > b` would let through
    if (sentAt === undefined || address === undefined || signature === undefined || !(Math.abs(now - Number(sentAt)) <= CLIENT_ADDRESS_WINDOW_MS)) {
        return null;
    }

    const isOurs = await crypto.subtle.verify(
        "HMAC",
        await importKey(key, "verify"),
        fromHex(signature),
        messageOf(sentAt, address, request.method, request.url),
    );

    return isOurs ? address : null;
};
