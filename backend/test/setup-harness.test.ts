import { lunoraTest } from "@lunora/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import schema from "../lunora/schema";

let harness: ReturnType<typeof lunoraTest>;

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

const writeRows = async (count: number): Promise<{ names: string[]; read: (order: "asc" | "desc") => Promise<string[]>; times: Set<number> }> => {
    harness = lunoraTest(schema as never);

    const names = Array.from({ length: count }, (_, index) => `row ${String(index)}`);

    await harness.run(async (ctx: any) => {
        for (const name of names) {
            await ctx.db.insert("files", { name, size: 1, type: "text/plain", userId: "user-1" });
        }
    });

    const rows = async (order: "asc" | "desc") =>
        (await harness.run(async (ctx: any) => await ctx.db.query("files").order(order).collect())) as { _creationTime: number; name: string }[];

    const written = await rows("asc");

    return {
        names,
        read: async (order) => {
            const found = await rows(order);

            return found.map(({ name }) => name);
        },
        times: new Set(written.map(({ _creationTime }) => _creationTime)),
    };
};

describe("rows a test writes without a pause", () => {
    it("come back in the order they were written, and newest first in the reverse", async () => {
        const { names, read, times } = await writeRows(50);

        expect(times.size).toBe(50);
        expect(await read("asc")).toEqual(names);
        expect(await read("desc")).toEqual(names.toReversed());
    });

    it("come back in the order they were written while the clock is held", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });

        const { names, read, times } = await writeRows(20);

        expect(times.size).toBe(1);
        expect(await read("asc")).toEqual(names);
    });
});
