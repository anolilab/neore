import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { createPluginSkill } from "../skills/create-skill";
import { createInstallRow } from "./install-steps";
import { markerFor } from "./logic";
import { recordMissingRevision } from "./pending-history";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../_generated/functions");

await loadAllFunctions();

const OWNER = "owner-a";

const RE_CHANGED = /changed while its revision was recorded/;

describe("recordMissingRevision", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const run = async <T>(function_: (context: any) => Promise<T>): Promise<T> => await harness.run(async (context: any) => await function_(context));

    const stale = async () =>
        await run(async (context) => {
            const { installId } = await context.runMutation(createInstallRow, {
                contentHash: "a".repeat(64),
                pluginSlug: "daily-brief",
                userId: OWNER,
                version: "1.0.0",
            });
            const skillId = await context.runMutation(createPluginSkill, {
                description: "Analyst",
                instructions: "Analyse.",
                isPremium: true,
                name: "Analyst",
                plan: "premium",
                pluginInstallId: installId,
                pluginMarker: markerFor(installId, "skill:analyst"),
                slug: "analyst",
                source: { type: "plugin" as const, version: "1.0.0" },
                userId: OWNER,
            });

            // The plugin's rewrite landed without its history row.
            await context.db.patch("skills", skillId, { instructions: "Plugin content." });

            return skillId;
        });

    it("refuses when the skill changed after the snapshot the caller matched, and records nothing", async () => {
        const skillId = await stale();
        const snapshot = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const { page: before } = await run(async (context) => await context.db.skillHistory.findMany({ where: { skillId } }));

        await run(async (context) => await context.db.patch("skills", skillId, { instructions: "Owner edit.", updatedAt: Date.now() + 5000 }));
        await expect(run(async (context) => await recordMissingRevision(context, snapshot))).rejects.toThrow(RE_CHANGED);

        const { page: after } = await run(async (context) => await context.db.skillHistory.findMany({ where: { skillId } }));

        // The owner's edit is not recorded as the plugin's revision.
        expect(after).toHaveLength(before.length);
    });

    it("refuses the version write when the skill changes after the read, and leaves no revision behind", async () => {
        const skillId = await stale();
        const snapshot = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));

        await expect(
            run(async (context) => {
                const { insert } = context.db;

                // An edit from another shard lands between the history insert and the version write.
                context.db.insert = async (...arguments_: unknown[]) => {
                    const result = await insert.apply(context.db, arguments_);

                    await context.db.patch("skills", skillId, { instructions: "Owner edit.", updatedAt: Date.now() + 5000 });

                    return result;
                };

                return await recordMissingRevision(context, snapshot);
            }),
        ).rejects.toMatchObject({ code: "FORBIDDEN", message: "update denied by policy" });

        // The harness rolls the failed run back whole: no revision and no moved version are left.
        const skill = await run(async (context) => await context.db.skills.findFirst({ where: { _id: skillId } }));
        const { page } = await run(async (context) => await context.db.skillHistory.findMany({ where: { skillId } }));

        expect(skill.currentVersion).toBe(snapshot.currentVersion);
        expect(page.map((row: { instructions: string }) => row.instructions)).not.toContain("Plugin content.");
    });
});
