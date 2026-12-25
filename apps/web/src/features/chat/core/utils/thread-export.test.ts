import { describe, expect, it, vi } from "vitest";

import { collectThreadExport } from "./thread-export";

vi.mock("@neore/backend/api", () => {
    return { api: {} };
});

const page = (ids: string[], continueCursor: string | null, isDone: boolean) => {
    const messages = ids.map((id) => {
        return { _id: id };
    });

    return { continueCursor, isDone, messages, thread: { title: "Long" } } as never;
};

describe(collectThreadExport, () => {
    it("reads to the last page, an empty one in between included", async () => {
        const pages: Record<string, never> = { a: page([], "b", false), b: page(["m3"], "c", true), start: page(["m1", "m2"], "a", false) };
        const result = await collectThreadExport(async (cursor) => pages[cursor ?? "start"]!);

        expect(result.messages.map((message) => message._id)).toStrictEqual(["m1", "m2", "m3"]);
    });

    it("fails as a whole when a later page does", async () => {
        const readPage = async (cursor: string | undefined) => (cursor === undefined ? page(["m1"], "a", false) : await Promise.reject(new Error("gone")));

        await expect(collectThreadExport(readPage)).rejects.toThrow("gone");
    });
});
