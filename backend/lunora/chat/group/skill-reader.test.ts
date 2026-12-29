import { describe, expect, it, vi } from "vitest";

import type { Doc } from "../../_generated/dataModel";
import { readSkills } from "./skill-reader";

const skillOf = (id: string): Doc<"skills"> =>
    ({
        _id: id,
        description: id,
        instructions: id,
        name: id,
        slug: id,
        userId: "owner",
    }) as unknown as Doc<"skills">;

const fakeContext = (skills: Record<string, Doc<"skills">> = {}, failure?: string) => {
    const findMany = vi.fn(async ({ limit, where }: { limit: number; where: { _id: { in: string[] } } }) => {
        const ids = where._id.in;

        if (failure !== undefined && ids.includes(failure)) {
            throw new Error("malformed id");
        }

        // Deliberately out of input order: the reader maps rows back to the caller's order.
        return {
            page: ids
                .filter((id) => skills[id] !== undefined)
                .map((id) => skills[id])
                .toReversed()
                .slice(0, limit),
        };
    });
    const findFirst = vi.fn(async ({ where }: { where: { _id: string } }) => {
        if (where._id === failure) {
            throw new Error("malformed id");
        }

        return skills[where._id] ?? null;
    });

    return { context: { db: { skills: { findFirst, findMany } } } as never, findFirst, findMany };
};

describe("readSkills", () => {
    it("reads in one batched query from the default replica unless asked for the primary", async () => {
        const { context, findFirst, findMany } = fakeContext({ a: skillOf("a") });

        await expect(readSkills(context, ["a"])).resolves.toStrictEqual([skillOf("a")]);
        expect(findMany).toHaveBeenCalledWith({ limit: 1, where: { _id: { in: ["a"] } } });
        expect(findFirst).not.toHaveBeenCalled();
    });

    it("passes consistency primary through to the batched read", async () => {
        const { context, findMany } = fakeContext({ a: skillOf("a") });

        await readSkills(context, ["a"], { consistency: "primary" });

        expect(findMany).toHaveBeenCalledWith({ consistency: "primary", limit: 1, where: { _id: { in: ["a"] } } });
    });

    it("keeps input order, repeats duplicates and returns null for a missing id", async () => {
        const { context } = fakeContext({ a: skillOf("a"), b: skillOf("b") });

        await expect(readSkills(context, ["b", "missing", "a", "b"])).resolves.toStrictEqual([skillOf("b"), null, skillOf("a"), skillOf("b")]);
    });

    it("splits past 90 ids into batches", async () => {
        const ids = Array.from({ length: 91 }, (_, index) => `id-${String(index)}`);
        const { context, findMany } = fakeContext();

        await readSkills(context, ids);

        expect(findMany.mock.calls.map(([args]) => args.where._id.in.length)).toStrictEqual([90, 1]);
    });

    it("falls back to per-id reads for a batch with a malformed id, keeping valid siblings", async () => {
        const { context, findFirst, findMany } = fakeContext({ a: skillOf("a"), c: skillOf("c") }, "bad");

        await expect(readSkills(context, ["a", "bad", "missing", "c"], { consistency: "primary" })).resolves.toStrictEqual([
            skillOf("a"),
            null,
            null,
            skillOf("c"),
        ]);
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findFirst).toHaveBeenCalledTimes(4);
        expect(findFirst).toHaveBeenCalledWith({ consistency: "primary", where: { _id: "bad" } });
    });

    it("reads no row for no ids", async () => {
        const { context, findMany } = fakeContext();

        await expect(readSkills(context, [])).resolves.toStrictEqual([]);
        expect(findMany).not.toHaveBeenCalled();
    });
});
