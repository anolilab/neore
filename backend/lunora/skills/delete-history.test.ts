/**
 * Deleting a skill removes its revision history a page at a time: one mutation never reads a whole long history, and a follow-up
 * job removes the rest.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { deleteSkillRows, HISTORY_PAGE, purgeSkillHistory } from "./functions";

const OWNER = "owner-a";
const REVISIONS = HISTORY_PAGE * 2 + 5;

describe("deleting a skill with a long history", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const seed = async () =>
        await harness.run(async (context: any) => {
            const skillId = await context.db.insert("skills", { description: "d", instructions: "i", name: "Long", slug: "long", userId: OWNER });

            for (let version = 1; version <= REVISIONS; version += 1) {
                await context.db.insert("skillHistory", { changeType: "edit", createdAt: version, instructions: "i", skillId, userId: OWNER, version });
            }

            return skillId;
        });

    const historyOf = async (skillId: string) =>
        await harness.run(async (context: any) => {
            const { page } = await context.db.skillHistory.findMany({ where: { skillId } });

            return page.length;
        });

    it("deletes one page with the skill and leaves the rest to the follow-up job", async () => {
        const skillId = await seed();

        await harness.run(async (context: any) => await deleteSkillRows(context, skillId, OWNER));

        const skill = await harness.run(async (context: any) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        expect(skill).toBeNull();
        expect(await historyOf(skillId)).toBe(REVISIONS - HISTORY_PAGE);
    });

    it("ends with no history left once the follow-up job has run until it is done", async () => {
        const skillId = await seed();

        await harness.run(async (context: any) => await deleteSkillRows(context, skillId, OWNER));

        for (let run = 0; run < 5 && (await historyOf(skillId)) > 0; run += 1) {
            await harness.run(async (context: any) => await context.runMutation(purgeSkillHistory, { skillId }));
        }

        expect(await historyOf(skillId)).toBe(0);
    });

    it("deletes a short history entirely in the one call", async () => {
        const skillId = await harness.run(async (context: any) => {
            const id = await context.db.insert("skills", { description: "d", instructions: "i", name: "Short", slug: "short", userId: OWNER });

            await context.db.insert("skillHistory", { changeType: "create", createdAt: 1, instructions: "i", skillId: id, userId: OWNER, version: 1 });

            return id;
        });

        await harness.run(async (context: any) => await deleteSkillRows(context, skillId, OWNER));

        expect(await historyOf(skillId)).toBe(0);
    });
});
