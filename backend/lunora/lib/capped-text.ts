/**
 * Reads at most `maxBytes` of a body as UTF-8 text within `timeoutMs`, then cancels the rest: for a page someone else names, which can be
 * endless or never finish. `truncated` says that the page went on, or that the read stopped before its end. Always leaves the body consumed
 * or cancelled. A reader that needs the whole body or nothing uses `sign-request.ts#readTextWithin`.
 */
export const readCappedText = async (response: Response, maxBytes: number, timeoutMs: number): Promise<{ text: string; truncated: boolean }> => {
    const { body } = response;

    if (!body) {
        return { text: "", truncated: false };
    }

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs), "timeout");
    });

    try {
        while (total <= maxBytes) {
            const next = await Promise.race([reader.read(), deadline]);

            if (next === "timeout") {
                break;
            }

            if (next.done) {
                truncated = false;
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

    return { text: new TextDecoder("utf-8").decode(bytes), truncated };
};
