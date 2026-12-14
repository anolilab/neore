/**
 * `insertBatch` and the memory scope key: a memory vector is stored only with its `memory_scope`, no other table's
 * vector carries one, and a refused batch writes nothing.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../../schema";
import { insertBatch } from "./index";

const NEEDS_SCOPE = /memory_scope/;
const BUCKET = /^(?:\d|1[0-5])$/;
const VECTOR = Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0));

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const insert = async (vectors: Record<string, unknown>[]) =>
    await harness.run(async (ctx: any) => await ctx.runMutation(insertBatch as never, { vectorDimension: 1024, vectors } as never));

const stored = async () => await harness.run(async (ctx: any) => await ctx.db.query("embeddings_1024").collect());

describe("insertBatch", () => {
    it("stores a memory vector with its scope key", async () => {
        const [id] = (await insert([{ memory_scope: "b:bot1", model: "m", table: "memories", userId: "u", vector: VECTOR }])) as string[];
        const rows = await stored();

        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ _id: id, memory_scope: "b:bot1", model_table_userId: "m|memories|u" });
    });

    it("gives a memory vector a probe bucket and no other table's vector one", async () => {
        await insert([
            { memory_scope: "u", model: "m", table: "memories", userId: "u", vector: VECTOR },
            { model: "m", table: "threadTitle", threadId: "t", userId: "u", vector: VECTOR },
        ]);

        const rows = await stored();
        const memory = rows.find((row: { table: string }) => row.table === "memories");
        const other = rows.find((row: { table: string }) => row.table === "threadTitle");

        expect(memory?.memory_bucket).toMatch(BUCKET);
        expect(other?.memory_bucket).toBeUndefined();
    });

    it("refuses a memory vector without a scope key, and stores none of its batch", async () => {
        await expect(
            insert([
                { memory_scope: "u", model: "m", table: "memories", userId: "u", vector: VECTOR },
                { model: "m", table: "memories", userId: "u", vector: VECTOR },
            ]),
        ).rejects.toThrow(NEEDS_SCOPE);
        expect(await stored()).toHaveLength(0);
    });

    it("refuses a scope key on any other table's vector", async () => {
        await expect(insert([{ memory_scope: "u", model: "m", table: "messages", userId: "u", vector: VECTOR }])).rejects.toThrow(NEEDS_SCOPE);
        expect(await stored()).toHaveLength(0);
    });

    it("stores another table's vector with no key", async () => {
        await insert([{ model: "m", table: "threadTitle", threadId: "t", userId: "u", vector: VECTOR }]);

        const [row] = await stored();

        expect(row?.memory_scope).toBeUndefined();
    });
});
