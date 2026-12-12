/**
 * The project column of `memories`: a row may name one project, and a row naming a bot and a project is refused, since
 * both the bot and the project would read it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { insertMemory } from "./functions";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const fact = { memory: "this repository deploys through CI only", type: "context" as const, userId: "user-1" };

describe("memories.projectId", () => {
    it("stores a row that names a project and no bot", async () => {
        const row = await harness.run(async (ctx: any) => {
            const id = await insertMemory(ctx, { ...fact, projectId: "project-1" as never }, Date.now());

            return await ctx.db.get("memories", id);
        });

        expect(row).toMatchObject({ memory: fact.memory, projectId: "project-1" });
        expect(row.botId).toBeUndefined();
    });

    it("refuses a row that names both a bot and a project, and writes nothing", async () => {
        await expect(
            harness.run(async (ctx: any) => await insertMemory(ctx, { ...fact, botId: "bot-a", projectId: "project-1" as never }, Date.now())),
        ).rejects.toThrow("never to both");

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("memories").collect());

        expect(rows).toEqual([]);
    });

    it("reads a project's rows through the scope-pair index, apart from the user's own", async () => {
        const texts = await harness.run(async (ctx: any) => {
            await insertMemory(ctx, { ...fact, memory: "likes tea" }, Date.now());
            await insertMemory(ctx, { ...fact, projectId: "project-1" as never }, Date.now());

            const read = async (projectId: string | null): Promise<string[]> => {
                const rows: { memory: string }[] = await ctx.db
                    .query("memories")
                    .withIndex("by_userId_scope_active", (q: any) =>
                        q.eq("userId", "user-1").eq("botId", null).eq("projectId", projectId).eq("supersededBy", null),
                    )
                    .collect();

                return rows.map((row) => row.memory);
            };

            return { own: await read(null), project: await read("project-1") };
        });

        expect(texts).toEqual({ own: ["likes tea"], project: [fact.memory] });
    });
});
