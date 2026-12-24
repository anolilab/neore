import { afterEach, describe, expect, it, vi } from "vitest";

import { copyTextWhenReady } from "./clipboard";

describe("copyTextWhenReady", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("starts the write before the text is there, so it runs inside the click", async () => {
        const write = vi.fn(async (items: { data: Record<string, Promise<Blob>> }[]) => {
            await items[0]?.data["text/plain"];
        });

        vi.stubGlobal(
            "ClipboardItem",
            class {
                public constructor(public data: Record<string, Promise<Blob>>) {}
            },
        );
        vi.stubGlobal("navigator", { clipboard: { write } });

        let resolve: (value: string) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- not in this project's lib target
        const promise = new Promise<string>((_resolve) => {
            resolve = _resolve;
        });
        const copied = copyTextWhenReady(promise);

        expect(write).toHaveBeenCalledTimes(1);

        resolve("# Plan");
        await copied;

        const blob = await write.mock.calls[0]?.[0][0]?.data["text/plain"];

        await expect(blob?.text()).resolves.toBe("# Plan");
    });

    it("writes nothing when the text fails, and says why", async () => {
        const writeText = vi.fn(async () => {});

        vi.stubGlobal("ClipboardItem", undefined);
        vi.stubGlobal("navigator", { clipboard: { writeText } });

        const refused = Promise.reject(new Error("locked"));

        await expect(copyTextWhenReady(refused)).rejects.toThrow("locked");
        expect(writeText).not.toHaveBeenCalled();
    });
});
