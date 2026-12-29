/**
 * Reading a body to a limit. Whole or not at all: {@link readBodyWithin}, {@link readTextWithin}. The start, when the start is of use:
 * {@link readCappedText}.
 */

/**
 * The body's bytes, or `null` once it runs past `maxBytes`. Counts as it
 * streams, so a body that lies about (or omits) its Content-Length is cut off at
 * the cap instead of being buffered whole.
 */
export const readBodyWithin = async (body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> => {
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
export const readTextWithin = async (message: { body: ReadableStream<Uint8Array> | null }, maxBytes: number): Promise<string | null> => {
    const bytes = await readBodyWithin(message.body, maxBytes);

    return bytes === null ? null : new TextDecoder().decode(bytes);
};

/**
 * Reads at most `maxBytes` of a body as UTF-8 text within `timeoutMs`, then cancels the rest: for a page someone else names, which can be
 * endless or never finish. `cut` says why the end is missing: the page went on past the limit, or the time ran out. Always leaves the body
 * consumed or cancelled.
 */
export const readCappedText = async (response: Response, maxBytes: number, timeoutMs: number): Promise<{ cut?: "size" | "time"; text: string }> => {
    const { body } = response;

    if (!body) {
        return { text: "" };
    }

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let cut: "size" | "time" | undefined = "size";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs), "timeout");
    });

    try {
        while (total <= maxBytes) {
            const next = await Promise.race([reader.read(), deadline]);

            if (next === "timeout") {
                cut = "time";
                break;
            }

            if (next.done) {
                cut = undefined;
                break;
            }

            chunks.push(next.value);
            total += next.value.byteLength;
        }
    } finally {
        clearTimeout(timer);
        // Past the cap, on the deadline or at the end alike: nothing is left open. Not awaited: a stalled source may never settle the cancel.
        reader.cancel().catch(() => undefined);
    }

    const bytes = new Uint8Array(Math.min(total, maxBytes));
    let offset = 0;

    for (const chunk of chunks) {
        const room = bytes.length - offset;

        if (room <= 0) {
            break;
        }

        bytes.set(chunk.subarray(0, room), offset);
        offset += Math.min(room, chunk.byteLength);
    }

    // `stream` leaves out a character the cut went through.
    return { ...(cut && { cut }), text: new TextDecoder().decode(bytes, { stream: cut !== undefined }) };
};
