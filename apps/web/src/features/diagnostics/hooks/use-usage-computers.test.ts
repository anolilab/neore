import { describe, expect, it, vi } from "vitest";

import { readerOf } from "./use-usage-computers";

describe(readerOf, () => {
    it("sends each question and each Stop now or never: none is kept for a later connection", async () => {
        const mutation = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => {
            return { callId: "c1" };
        });
        const query = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => {
            return { answer: JSON.stringify({ kind: "stop", outcome: "ended" }) };
        });

        await expect(readerOf({ mutation, query } as never, "d1").stop({ force: true })).resolves.toBe("ended");

        expect(mutation.mock.calls.map(([, args]) => args)).toStrictEqual([{ deviceId: "d1", force: true }, { callId: "c1" }]);
        expect(mutation.mock.calls.map((call) => call[2])).toStrictEqual([{ onlineOnly: true }, { onlineOnly: true }]);
    });
});
