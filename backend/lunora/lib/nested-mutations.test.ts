/**
 * A `ctx.runMutation` from a mutation rides the caller's transaction (`runMutationTransaction` in the generated shard: SQLite in a
 * Durable Object has no savepoints). This pins what the rule `run-inside-transaction` and `docs/agents/backend-lunora.md` rely on, so
 * a Lunora change to it fails here:
 *
 * - a nested mutation is atomic with its caller: when the caller fails, the nested writes go too;
 * - when the nested mutation fails and the caller catches it, its shard writes STAY, an insert and a delete alike.
 *
 * Not proved here: the shard also drops the deferred deletes and scheduled jobs of the failed nested call (read in
 * `runMutationTransaction`; the harness keeps them), and a real D1 keeps a `.global()` write that a rollback takes from the shard (the
 * harness rolls both back).
 */
import { lunoraTest } from "@lunora/testing";
import { v } from "lunorash/server";
import { afterEach, beforeEach, expect, it } from "vitest";

import { internalMutation } from "../_generated/server";
import schema from "../schema";

const insertRow = (ctx: any, userId: string) => ctx.db.insert("userSettings", { userId });

const writes = internalMutation
    .input({ userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await insertRow(ctx, args.userId);

        return null;
    });

const writesThenThrows = internalMutation
    .input({ deleteId: v.string(), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await insertRow(ctx, args.userId);
        await ctx.db.delete("userSettings", args.deleteId as never);

        throw new Error("nested failed");
    });

const callerThatFails = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        await insertRow(ctx, "caller");
        await ctx.runMutation(writes as never, { userId: "nested" } as never);

        throw new Error("caller failed");
    });

const callerThatCatches = internalMutation
    .input({ deleteId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await insertRow(ctx, "caller");

        try {
            await ctx.runMutation(writesThenThrows as never, { deleteId: args.deleteId, userId: "nested" } as never);
        } catch {
            // The failure is swallowed, as the callers the rule reports do.
        }

        return null;
    });

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const rows = async (): Promise<string[]> => {
    const { page } = await harness.run(async (ctx: any) => await ctx.db.userSettings.findMany({}));

    return page.map((row: { userId: string }) => row.userId).toSorted((left: string, right: string) => left.localeCompare(right));
};

it("takes a nested mutation's writes back with its caller's", async () => {
    await expect(harness.run(async (ctx: any) => await ctx.runMutation(callerThatFails as never, {} as never))).rejects.toThrow("caller failed");

    expect(await rows()).toStrictEqual([]);
});

it("keeps a failed nested mutation's writes when the caller catches the failure", async () => {
    const keptId = (await harness.run(async (ctx: any) => await insertRow(ctx, "kept"))) as string;

    await harness.run(async (ctx: any) => await ctx.runMutation(callerThatCatches as never, { deleteId: keptId } as never));

    // The nested insert is still there although its mutation failed, and the row it deleted is still gone.
    expect(await rows()).toStrictEqual(["caller", "nested"]);
});
