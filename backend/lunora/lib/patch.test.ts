import { lunoraTest } from "@lunora/testing";
import { describe, expect, it } from "vitest";

import schema from "../schema";
import { patchRow } from "./patch";

/** A writer that records what reaches it, with the columns a patch of `null` removes. */
const recorder = (unset: Record<string, string[]>) => {
    const calls: unknown[][] = [];

    return {
        calls,
        db: {
            patch: async (...call: unknown[]) => {
                calls.push(["patch", ...call]);
            },
            replace: async (...call: unknown[]) => {
                calls.push(["replace", ...call]);
            },
            unsetOnNullFields: new Map(Object.entries(unset).map(([table, fields]) => [table, new Set(fields)])),
        } as unknown as Parameters<typeof patchRow>[0],
    };
};

const row = { _id: "p1", icon: "star", title: "Old" } as never;

describe(patchRow, () => {
    it("removes a field with a patch, so a value another write set since the read stays", async () => {
        const harness = lunoraTest(schema, {});

        const stored = await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("threadVariables", { threadId: "t1", updatedAt: 1, userId: "u1", variables: [], variablesByImpersonator: ["a"] });
            const read = await ctx.db.get("threadVariables", id);

            // Another write lands between the read and the removal.
            await ctx.db.patch("threadVariables", id, { updatedAt: 2 });
            await patchRow(ctx.db, "threadVariables", read, { variablesByImpersonator: undefined });

            return await ctx.db.get("threadVariables", id);
        });

        expect(stored).toMatchObject({ updatedAt: 2 });
        expect(stored).not.toHaveProperty("variablesByImpersonator");
    });

    it("writes one patch of the changed keys alone when `null` removes every cleared column", async () => {
        const { calls, db } = recorder({ projects: ["icon"] });

        await patchRow(db, "projects", row, { icon: undefined, title: "New" });

        expect(calls).toStrictEqual([["patch", "projects", "p1", { icon: null, title: "New" }, undefined]]);
    });

    it("replaces the row when a cleared column would keep the `null`", async () => {
        const { calls, db } = recorder({ projects: [] });

        await patchRow(db, "projects", row, { icon: undefined, title: "New" });

        expect(calls).toStrictEqual([["replace", "projects", "p1", { title: "New" }, undefined]]);
    });
});
