/**
 * `readSkillsByIds` maps batched `.global()` reads back to the caller's ids, and
 * a 30-skill system-prompt read still costs one D1 statement.
 */
import { lunoraTest } from "@lunora/testing";
import { describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import type { Doc } from "../_generated/dataModel";
import schema from "../schema";
import { getEnabledSkillsForSystemPrompt } from "./executor";
import { readSkillsByIds } from "./read-by-ids";

const skillOf = (id: string): Doc<"skills"> =>
    ({
        _id: id,
        description: id,
        instructions: id,
        name: id,
        slug: id,
        userId: "owner",
    }) as unknown as Doc<"skills">;

const fakeContext = (skills: Record<string, Doc<"skills">>) => {
    const findMany = vi.fn(async ({ limit, where }: { limit: number; where: { _id: { in: string[] } } }) => {
        const ids = where._id.in;
        const page = ids
            .toReversed()
            .filter((id) => skills[id] !== undefined)
            .map((id) => skills[id])
            .slice(0, limit);

        return { page };
    });

    return { context: { db: { skills: { findMany } } } as never, findMany };
};

describe("readSkillsByIds", () => {
    it("reads nothing for no ids", async () => {
        const { context, findMany } = fakeContext({});

        await expect(readSkillsByIds(context, [])).resolves.toStrictEqual([]);
        expect(findMany).not.toHaveBeenCalled();
    });

    it("splits past 90 ids, preserves input order and duplicates, and returns null for missing ids", async () => {
        const ids = Array.from({ length: 91 }, (_, index) => `id-${String(index)}`);

        ids[0] = "dup";
        ids[1] = "dup";
        ids[2] = "missing";

        const skills = Object.fromEntries(ids.map((id) => [id, skillOf(id)]));

        delete skills.missing;

        const { context, findMany } = fakeContext(skills);

        const rows = await readSkillsByIds(context, ids);

        expect(findMany).toHaveBeenCalledTimes(2);
        expect(
            findMany.mock.calls.map(([args]) => {
                return { limit: args.limit, size: args.where._id.in.length };
            }),
        ).toStrictEqual([
            { limit: 90, size: 90 },
            { limit: 1, size: 1 },
        ]);
        expect(rows).toHaveLength(91);
        expect(rows.slice(0, 4)).toStrictEqual([skillOf("dup"), skillOf("dup"), null, skillOf("id-3")]);
        expect(rows.at(-1)).toStrictEqual(skillOf("id-90"));
    });

    it("passes consistency primary through to each batch", async () => {
        const { context, findMany } = fakeContext({ a: skillOf("a") });

        await readSkillsByIds(context, ["a"], { consistency: "primary" });

        expect(findMany).toHaveBeenCalledWith({ consistency: "primary", limit: 1, where: { _id: { in: ["a"] } } });
    });

    it("reads 30 enabled skills for the system prompt in one global statement", async () => {
        const harness = lunoraTest(schema as never);

        try {
            await harness.run(async (ctx: any) => {
                for (let index = 0; index < 30; index += 1) {
                    const skillId = await ctx.db.insert("skills", {
                        description: `d${String(index)}`,
                        instructions: `do ${String(index)}`,
                        name: `n${String(index)}`,
                        slug: `skill-${String(index)}`,
                        source: { type: "editor" },
                        userId: "owner-30",
                        visibility: "private",
                    });

                    await ctx.db.insert("userSkills", { addedAt: 0, enabled: true, skillId, userId: "owner-30" });
                }
            });

            await warmGlobalDb(harness);

            const { cost, result } = await measureDb(async () => await harness.run(async (ctx: any) => await getEnabledSkillsForSystemPrompt(ctx, "owner-30")));

            expect(result).toHaveLength(30);
            expect(cost.global).toBe(1);
        } finally {
            harness.close();
        }
    });
});
