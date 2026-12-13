/**
 * Downloads the `https:` images of a chat completion in the gateway, so a caller's address is fetched here, under limits the
 * gateway sets, and never handed to the AI SDK or a provider, which would follow redirects and read as much as the host sends.
 *
 * Each image: no redirect (a 3xx answer is refused, since the host it names was never checked), a deadline shared by the
 * whole request, a type of gif, jpeg, png or webp, and a byte limit counted as the bytes arrive, not read from a header. The
 * request has a total byte budget and a limit on how many images are fetched. A fetched image replaces its address with a
 * base64 `data:` URL, which is the one form the rest of the route accepts.
 */

/** The most one remote image may be, in bytes. */
export const MAX_REMOTE_IMAGE_BYTES = 10_000_000;
/** The most all remote images of one request may be, in bytes. */
export const MAX_REMOTE_IMAGES_TOTAL_BYTES = 20_000_000;
/** How many remote images one request may carry. */
export const MAX_REMOTE_IMAGES = 8;
/** How long all the downloads of one request may take together. */
export const REMOTE_IMAGE_DEADLINE_MS = 15_000;

const IMAGE_TYPE = /^image\/(?:gif|jpe?g|png|webp)$/u;
const BASE64_CHUNK = 0x80_00;

const toBase64 = (bytes: Uint8Array): string => {
    let binary = "";

    for (let index = 0; index < bytes.length; index += BASE64_CHUNK) {
        binary += String.fromCodePoint(...bytes.subarray(index, index + BASE64_CHUNK));
    }

    return btoa(binary);
};

/** `bytes` read from `response` up to `limit`, or `undefined` once the body is longer (the rest is not read). */
const readLimited = async (response: Response, limit: number): Promise<Uint8Array | undefined> => {
    const reader = response.body?.getReader();

    if (!reader) {
        return new Uint8Array();
    }

    const chunks: Uint8Array[] = [];
    let total = 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        total += value.length;

        if (total > limit) {
            await reader.cancel();

            return undefined;
        }

        chunks.push(value);
    }

    const bytes = new Uint8Array(total);
    let offset = 0;

    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }

    return bytes;
};

/** The image at `url` as a `data:` URL and its size, or the reason it cannot be sent. */
const download = async (url: string, signal: AbortSignal, budget: number): Promise<{ bytes: number; dataUrl: string } | { error: string }> => {
    let response: Response;

    try {
        response = await fetch(url, { headers: { accept: "image/*" }, redirect: "manual", signal });
    } catch {
        return { error: "image_url could not be fetched" };
    }

    if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();

        return { error: "image_url must not redirect" };
    }

    if (!response.ok) {
        await response.body?.cancel();

        return { error: `image_url could not be fetched (HTTP ${response.status})` };
    }

    const type = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();

    if (!IMAGE_TYPE.test(type)) {
        await response.body?.cancel();

        return { error: "image_url must be a gif, jpeg, png or webp image" };
    }

    try {
        const bytes = await readLimited(response, Math.min(MAX_REMOTE_IMAGE_BYTES, budget));

        if (bytes === undefined) {
            return { error: "image_url is too large" };
        }

        if (bytes.length === 0) {
            return { error: "image_url is empty" };
        }

        return { bytes: bytes.length, dataUrl: `data:${type === "image/jpg" ? "image/jpeg" : type};base64,${toBase64(bytes)}` };
    } catch {
        return { error: "image_url could not be fetched" };
    }
};

interface MessageLike {
    content?: unknown;
    role: string;
}

/**
 * `messages` with each remote `https:` image of a user message replaced by its fetched `data:` URL, or the first reason one
 * cannot be sent. Messages that are changed are copied; the rest are the ones passed in. The addresses are validated by the
 * caller first (`findImageError`).
 */
export const inlineRemoteImages = async <T extends MessageLike>(
    messages: T[],
    /** What is left of the request's image budget, in bytes, once its inline images are counted (`findImageError`). */
    byteBudget: number = MAX_REMOTE_IMAGES_TOTAL_BYTES,
): Promise<{ messages: T[] } | { error: string }> => {
    const signal = AbortSignal.timeout(REMOTE_IMAGE_DEADLINE_MS);
    let fetched = 0;
    let budget = byteBudget;
    const result: T[] = [];

    for (const message of messages) {
        if (message.role !== "user" || !Array.isArray(message.content)) {
            result.push(message);

            continue;
        }

        const parts: unknown[] = [];

        for (const part of message.content as Record<string, unknown>[]) {
            const raw = part.image_url;
            const url = typeof raw === "string" ? raw : (raw as { url?: unknown } | undefined)?.url;

            if (typeof url !== "string" || part.type !== "image_url" || url.startsWith("data:")) {
                parts.push(part);

                continue;
            }

            fetched += 1;

            if (fetched > MAX_REMOTE_IMAGES) {
                return { error: `A request may carry at most ${MAX_REMOTE_IMAGES} remote images` };
            }

            const image = await download(url, signal, budget);

            if ("error" in image) {
                return image;
            }

            budget -= image.bytes;
            const details = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : undefined;

            parts.push({ ...part, image_url: { ...details, url: image.dataUrl } });
        }

        result.push({ ...message, content: parts });
    }

    return { messages: result };
};
