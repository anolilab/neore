import { afterEach, describe, expect, it, vi } from "vitest";

import { readCappedText } from "./read-body";

/** A body that sends `chunk` again and again, and says whether it was let go. */
const endless = (chunk: string): { cancelled: () => boolean; response: Response } => {
    let isCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
        cancel: () => {
            isCancelled = true;
        },
        pull: (controller) => controller.enqueue(new TextEncoder().encode(chunk)),
    });

    return { cancelled: () => isCancelled, response: new Response(stream) };
};

describe(readCappedText, () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("reads at most the cap, says that it cut, and cancels the rest", async () => {
        const { cancelled, response } = endless("a".repeat(1024));

        await expect(readCappedText(response, 4096, 1000)).resolves.toStrictEqual({ cut: "size", text: "a".repeat(4096) });
        expect(cancelled()).toBe(true);
    });

    it("does not call a body that ends at the cap cut", async () => {
        await expect(readCappedText(new Response("abcd"), 4, 1000)).resolves.toStrictEqual({ text: "abcd" });
    });

    it("leaves out a character the cut goes through", async () => {
        await expect(readCappedText(new Response("ab€"), 4, 1000)).resolves.toStrictEqual({ cut: "size", text: "ab" });
    });

    it("stops at the deadline with what it has, also when the source never settles its cancel", async () => {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
            cancel: async () => await new Promise(() => {}),
            pull: async (controller) => {
                if (sent) {
                    await new Promise(() => {});
                }

                sent = true;
                controller.enqueue(new TextEncoder().encode("start"));
            },
        });

        vi.useFakeTimers();

        const read = readCappedText(new Response(stream), 4096, 10_000);

        await vi.advanceTimersByTimeAsync(10_000);
        await expect(read).resolves.toStrictEqual({ cut: "time", text: "start" });
    });
});
